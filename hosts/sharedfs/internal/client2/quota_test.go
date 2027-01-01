package client2

import (
	"bytes"
	mrand "math/rand"
	"net"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// quotaRig: n metads over one store (as hosts reach different metads of
// one region) and a client factory per metad.
func quotaRig(t *testing.T, n int) (metad.KV, []*metad.Server, func(srv int, id string, leases bool) *Client) {
	kv := metad.NewMemKV()
	var srvs []*metad.Server
	var addrs [][2]string
	for i := 0; i < n; i++ {
		cfg := metad.DefaultConfig()
		cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
		s, err := metad.New(cfg, kv)
		if err != nil {
			t.Fatal(err)
		}
		ol, _ := net.Listen("tcp", "127.0.0.1:0")
		hl, _ := net.Listen("tcp", "127.0.0.1:0")
		s.Serve(ol, hl)
		t.Cleanup(s.Close)
		srvs = append(srvs, s)
		addrs = append(addrs, [2]string{ol.Addr().String(), hl.Addr().String()})
	}
	mk := func(srv int, id string, leases bool) *Client {
		c, err := New(Config{Metad: addrs[srv][0], HTTP: addrs[srv][1], Vol: "qv", Cache: t.TempDir(), ID: id, Mountpoint: "/x", NoLeases: !leases})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		return c
	}
	return kv, srvs, mk
}

func writeFile(t *testing.T, c *Client, parent uint64, name string, data []byte) uint64 {
	t.Helper()
	f, _, e := c.Create(parent, name, 0o644, false, true)
	if e != 0 {
		t.Fatalf("create %s: %v", name, e)
	}
	if len(data) > 0 {
		if e := f.WriteAt(data, 0); e != 0 {
			t.Fatalf("write %s: %v", name, e)
		}
	}
	if e := f.Close(); e != 0 {
		t.Fatalf("close %s: %v", name, e)
	}
	return f.Ino
}

// waitUsage polls metad's counters until they match (a leased client's ops
// reach metad in its next batch).
func waitUsage(t *testing.T, s *metad.Server, c *Client, bytesN, files int64) {
	t.Helper()
	c.ReleaseAll()
	var u *metad.Usage
	for i := 0; i < 200; i++ {
		var err error
		if u, err = s.Usage("qv", false); err != nil {
			t.Fatal(err)
		}
		if u.Bytes == bytesN && u.Files == files {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("usage bytes=%d files=%d, want %d %d", u.Bytes, u.Files, bytesN, files)
}

// The counters stay exact through create, overwrite, truncate, rename and
// unlink, with and without delegations, and the stored bytes count each
// distinct chunk once.
func TestQuotaUsageExact(t *testing.T) {
	metad.SetStoredEveryForTest(0)
	defer metad.SetStoredEveryForTest(10 * time.Minute)
	for _, leases := range []bool{false, true} {
		t.Run(map[bool]string{false: "shared", true: "leases"}[leases], func(t *testing.T) {
			_, srvs, mk := quotaRig(t, 1)
			s, c := srvs[0], mk(0, "u", leases)
			root := uint64(wire2.RootIno)
			big := bytes.Repeat([]byte("x"), 5<<20+7)
			a := writeFile(t, c, root, "a", big)
			writeFile(t, c, root, "b", []byte(string(bytes.Repeat([]byte("y"), 100))))
			d, e := c.Mkdir(root, "d", 0o755)
			if e != 0 {
				t.Fatal(e)
			}
			waitUsage(t, s, c, 5<<20+107, 3)
			// overwrite smaller
			writeFile(t, c, root, "a", bytes.Repeat([]byte("z"), 1<<20))
			waitUsage(t, s, c, 1<<20+100, 3)
			// truncate down and up
			fb, e := c.OpenName(root, "b", true)
			if e != 0 {
				t.Fatal(e)
			}
			fb.Truncate(10)
			fb.Close()
			fa, e := c.OpenIno(a, true)
			if e != 0 {
				t.Fatal(e)
			}
			fa.Truncate(3 << 20)
			fa.Close()
			waitUsage(t, s, c, 3<<20+10, 3)
			if e := c.Rename(root, "b", d.Ino, "b2", 0); e != 0 {
				t.Fatal(e)
			}
			waitUsage(t, s, c, 3<<20+10, 3)
			if e := c.Unlink(root, "a"); e != 0 {
				t.Fatal(e)
			}
			waitUsage(t, s, c, 10, 2)
			// two files with the same 2 MiB: stored once (+ b2's 10 bytes)
			same := make([]byte, 2<<20)
			mrand.New(mrand.NewSource(1)).Read(same)
			writeFile(t, c, root, "s1", same)
			writeFile(t, c, root, "s2", same)
			waitUsage(t, s, c, 4<<20+10, 4)
			u, err := s.Usage("qv", true)
			if err != nil {
				t.Fatal(err)
			}
			if !u.StoredExact || u.Stored != 2<<20+10 {
				t.Fatalf("stored %d exact=%v, want %d", u.Stored, u.StoredExact, 2<<20+10)
			}
		})
	}
}

// A write past the quota fails ENOSPC; statfs reports the quota as the
// size; removing files makes room again.
func TestQuotaENOSPC(t *testing.T) {
	kv, _, mk := quotaRig(t, 1)
	if err := metad.SetQuota(kv, "sfstest", "qv", 8<<20); err != nil {
		t.Fatal(err)
	}
	c := mk(0, "q", false)
	root := uint64(wire2.RootIno)
	writeFile(t, c, root, "a", bytes.Repeat([]byte("a"), 6<<20))
	f, _, e := c.Create(root, "b", 0o644, true, false)
	if e != 0 {
		t.Fatal(e)
	}
	var off int64
	chunk := bytes.Repeat([]byte("b"), 256<<10)
	for ; off < 4<<20; off += int64(len(chunk)) {
		if e = f.WriteAt(chunk, off); e != 0 {
			break
		}
	}
	if e != syscall.ENOSPC {
		t.Fatalf("write at %d: %v, want ENOSPC", off, e)
	}
	if off > 2<<20 {
		t.Fatalf("wrote %d bytes past a 2 MiB room", off)
	}
	if e := f.Truncate(10 << 20); e != syscall.ENOSPC {
		t.Fatalf("truncate past the quota: %v, want ENOSPC", e)
	}
	f.Close()
	sf, e := c.Statfs()
	if e != 0 || sf.Max != 8<<20 || sf.Bytes != 6<<20+off {
		t.Fatalf("statfs %+v %v, want max 8 MiB bytes %d", sf, e, 6<<20+off)
	}
	if e := c.Unlink(root, "a"); e != 0 {
		t.Fatal(e)
	}
	writeFile(t, c, root, "c", bytes.Repeat([]byte("c"), 5<<20))
}

// Two clients on two metads write at once until the volume is full: the
// volume never exceeds its quota, and stops within the grant slack of it.
func TestQuotaCrossHost(t *testing.T) {
	oldMin, oldMax := minGrant, maxGrant
	minGrant, maxGrant = 1<<20, 4<<20
	defer func() { minGrant, maxGrant = oldMin, oldMax }()
	kv, srvs, mk := quotaRig(t, 2)
	const q = 64 << 20
	if err := metad.SetQuota(kv, "sfstest", "qv", q); err != nil {
		t.Fatal(err)
	}
	cs := []*Client{mk(0, "h1", false), mk(1, "h2", true)}
	root := uint64(wire2.RootIno)
	var wg sync.WaitGroup
	for i, c := range cs {
		wg.Add(1)
		go func(i int, c *Client) {
			defer wg.Done()
			buf := bytes.Repeat([]byte{byte('a' + i)}, 128<<10)
			for n := 0; ; n++ {
				f, _, e := c.Create(root, string(rune('a'+i))+"-"+itoa(n), 0o644, true, false)
				if e != 0 {
					return
				}
				for off := int64(0); off < 1<<20; off += int64(len(buf)) {
					if e = f.WriteAt(buf, off); e != 0 {
						break
					}
				}
				f.Close()
				if e == syscall.ENOSPC {
					return
				}
				if e != 0 {
					t.Errorf("client %d: %v", i, e)
					return
				}
			}
		}(i, c)
	}
	wg.Wait()
	for _, c := range cs {
		c.ReleaseAll()
	}
	time.Sleep(200 * time.Millisecond)
	u, err := srvs[0].Usage("qv", false)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("used %d of %d (%.1f%%)", u.Bytes, int64(q), 100*float64(u.Bytes)/q)
	if u.Bytes > q {
		t.Fatalf("used %d > quota %d", u.Bytes, q)
	}
	if u.Bytes < q-2*maxGrant-(1<<20) {
		t.Fatalf("used %d: stopped more than the grant slack below %d", u.Bytes, q)
	}
}

// No quota: nothing is counted after the first answer.
func TestQuotaUnlimited(t *testing.T) {
	_, _, mk := quotaRig(t, 1)
	c := mk(0, "n", false)
	writeFile(t, c, wire2.RootIno, "a", bytes.Repeat([]byte("a"), 3<<20))
	if !c.q.off.Load() {
		t.Fatal("quota counting on for a volume without a quota")
	}
}

func itoa(n int) string {
	b := []byte{}
	for {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
		if n == 0 {
			return string(b)
		}
	}
}
