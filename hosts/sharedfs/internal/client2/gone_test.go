package client2

import (
	"net"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A volume deleted under a live mount: the client learns it from metad,
// stops reconnecting, and every call fails at once with ENODEV (none waits
// out its deadline); it closes promptly, and a new client of the volume is
// refused at start.
func TestVolumeDeletedUnderMount(t *testing.T) {
	for _, leases := range []bool{false, true} {
		name := map[bool]string{false: "shared", true: "leases"}[leases]
		t.Run(name, func(t *testing.T) {
			metad.SetDropTimingForTest(300*time.Millisecond, 50*time.Millisecond)
			t.Cleanup(func() { metad.SetDropTimingForTest(5*time.Second, time.Second) })
			cfg := metad.DefaultConfig()
			cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
			s, err := metad.New(cfg, metad.NewMemKV())
			if err != nil {
				t.Fatal(err)
			}
			ol, _ := net.Listen("tcp", "127.0.0.1:0")
			hl, _ := net.Listen("tcp", "127.0.0.1:0")
			s.Serve(ol, hl)
			t.Cleanup(s.Close)
			mk := func(id string) (*Client, error) {
				c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "doomed", Cache: t.TempDir(),
					ID: id, Mountpoint: "/x", NoLeases: !leases, ReqTimeout: 10 * time.Second})
				if err != nil {
					t.Fatal(err)
				}
				return c, c.Start()
			}
			c, err := mk("m")
			if err != nil {
				t.Fatal(err)
			}
			d, e := c.Mkdir(wire2.RootIno, "d", 0o755)
			if e != 0 {
				t.Fatalf("mkdir: %v", e)
			}
			for _, n := range []string{"a", "b"} {
				f, _, e := c.Create(d.Ino, n, 0o644, true, false)
				if e != 0 {
					t.Fatalf("create: %v", e)
				}
				f.WriteAt([]byte("bytes of "+n), 0)
				f.Close()
			}

			res, err := s.Drop("doomed", 0)
			if err != nil || res.State != metad.DropDropped {
				t.Fatalf("drop: %+v %v", res, err)
			}
			waitFor(t, func() bool { g, _ := c.Gone(); return g })
			t0 := time.Now()
			if _, _, e := c.Create(d.Ino, "late", 0o644, true, false); e != syscall.ENODEV {
				t.Fatalf("create after the drop: %v, want ENODEV", e)
			}
			if _, e := c.Mkdir(wire2.RootIno, "late-dir", 0o755); e != syscall.ENODEV {
				t.Fatalf("mkdir after the drop: %v, want ENODEV", e)
			}
			if _, e := c.Lookup(wire2.RootIno, "never-seen"); e != syscall.ENODEV {
				t.Fatalf("lookup after the drop: %v, want ENODEV", e)
			}
			if _, e := c.Statfs(); e != syscall.ENODEV && e != 0 {
				t.Fatalf("statfs after the drop: %v", e)
			}
			if el := time.Since(t0); el > 2*time.Second {
				t.Fatalf("calls on a deleted volume took %v (they waited instead of failing)", el)
			}
			// no reconnect loop
			r0 := c.stats.reconnects.Load()
			time.Sleep(500 * time.Millisecond)
			if r := c.stats.reconnects.Load(); r != r0 {
				t.Fatalf("still reconnecting: %d -> %d", r0, r)
			}
			done := make(chan struct{})
			go func() { c.Close(); close(done) }()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("Close hung on a deleted volume")
			}
			// a new mount of it is refused at once, and makes nothing
			t1 := time.Now()
			c2, err := mk("m2")
			if err == nil || !strings.Contains(err.Error(), "deleted") {
				t.Fatalf("start after the drop: %v", err)
			}
			if g, _ := c2.Gone(); !g || time.Since(t1) > 2*time.Second {
				t.Fatalf("start: gone %v after %v", g, time.Since(t1))
			}
			c2.Close()
		})
	}
}

// A lease with nothing queued is not lost when the volume is deleted (no
// batch of it fails), but nothing more is acknowledged from it either: a
// create in the leased dir after the drop fails with ENODEV like every
// other call, instead of being applied locally and never committed.
func TestVolumeDeletedIdleLeaseRefusesOps(t *testing.T) {
	metad.SetDropTimingForTest(300*time.Millisecond, 50*time.Millisecond)
	t.Cleanup(func() { metad.SetDropTimingForTest(5*time.Second, time.Second) })
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "doomed", Cache: t.TempDir(),
		ID: "m", Mountpoint: "/x", ReqTimeout: 10 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	d, e := c.Mkdir(wire2.RootIno, "d", 0o755)
	if e != 0 {
		t.Fatalf("mkdir: %v", e)
	}
	waitLease(t, c, d.Ino)
	if res, err := s.Drop("doomed", 0); err != nil || res.State != metad.DropDropped {
		t.Fatalf("drop: %+v %v", res, err)
	}
	waitFor(t, func() bool { g, _ := c.Gone(); return g })
	if _, _, e := c.Create(d.Ino, "late", 0o644, true, false); e != syscall.ENODEV {
		t.Fatalf("create in the leased dir after the drop: %v, want ENODEV", e)
	}
	if _, e := c.Mkdir(d.Ino, "late-dir", 0o755); e != syscall.ENODEV {
		t.Fatalf("mkdir in the leased dir after the drop: %v, want ENODEV", e)
	}
}
