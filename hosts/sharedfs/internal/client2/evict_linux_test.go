//go:build linux

package client2

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

// Through a real kernel: a mount with a tiny inode budget walks 4,000
// files twice while 3 files are open with unflushed writes. Every stat is
// right, the open files' data reaches the other mount intact, and the
// kernel is asked to drop evicted dentries and FORGETs them.
// SFS_FUSE_TEST=1 sudo -E ./client2.test -test.run FUSEEvict
func TestFUSEEvictDropsDentriesKeepsDirty(t *testing.T) {
	if os.Getenv("SFS_FUSE_TEST") == "" || os.Geteuid() != 0 {
		t.Skip("set SFS_FUSE_TEST=1 and run as root")
	}
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "fusetest", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	dl, _ := net.Listen("tcp", "127.0.0.1:0")
	dbg := dl.Addr().String()
	dl.Close()
	var mnts []string
	for i, budget := range []int{200, 0} {
		m := filepath.Join(t.TempDir(), "m")
		os.MkdirAll(m, 0o755)
		c := Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "ev", Cache: t.TempDir(),
			ID: fmt.Sprintf("ev%d", i), Mountpoint: m, ReqTimeout: 5 * time.Second, NoLeases: true,
			MaxInodes: budget, MaxDirents: budget * 2, MaxListEnts: budget}
		if i == 0 {
			c.Debug = dbg
		}
		go Mount(c)
		for k := 0; k < 100; k++ {
			var st syscall.Statfs_t
			if syscall.Statfs(m, &st) == nil && st.Type == 0x65735546 {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		mnts = append(mnts, m)
	}
	t.Cleanup(func() {
		for _, m := range mnts {
			syscall.Unmount(m, 2)
		}
		s.Close()
	})
	a, b := mnts[0], mnts[1]
	for d := 0; d < 4; d++ {
		os.MkdirAll(filepath.Join(a, fmt.Sprintf("d%d", d)), 0o755)
		for f := 0; f < 1000; f++ {
			if err := os.WriteFile(filepath.Join(a, fmt.Sprintf("d%d/f%04d", d, f)), bytes.Repeat([]byte{'x'}, f%7), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	var open []*os.File
	for i := 0; i < 3; i++ {
		f, err := os.OpenFile(filepath.Join(a, fmt.Sprintf("d%d/f0001", i)), os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteAt([]byte(fmt.Sprintf("dirty-%d", i)), 0); err != nil {
			t.Fatal(err)
		}
		open = append(open, f)
	}
	for pass := 0; pass < 2; pass++ {
		for d := 0; d < 4; d++ {
			for f := 0; f < 1000; f++ {
				var st syscall.Stat_t
				p := filepath.Join(a, fmt.Sprintf("d%d/f%04d", d, f))
				if err := syscall.Lstat(p, &st); err != nil {
					t.Fatalf("pass %d lstat %s: %v", pass, p, err)
				}
				want := int64(f % 7)
				if f == 1 && d < 3 {
					want = int64(len(fmt.Sprintf("dirty-%d", d)))
				}
				if st.Size != want {
					t.Fatalf("pass %d %s: size %d want %d", pass, p, st.Size, want)
				}
			}
		}
		time.Sleep(1500 * time.Millisecond) // the evictor's tick
	}
	for _, f := range open {
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 3; i++ {
		var got []byte
		for k := 0; k < 50; k++ {
			got, _ = os.ReadFile(filepath.Join(b, fmt.Sprintf("d%d/f0001", i)))
			if string(got) == fmt.Sprintf("dirty-%d", i) {
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		if string(got) != fmt.Sprintf("dirty-%d", i) {
			t.Fatalf("d%d/f0001 on the other mount: %q", i, got)
		}
	}
	r, err := http.Get("http://" + dbg + "/stats")
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	var st map[string]any
	json.NewDecoder(r.Body).Decode(&st)
	t.Logf("cached_inodes=%v kern_drops=%v forgets=%v evict=%v", st["cached_inodes"], st["kern_drops"], st["forgets"], st["evict"])
	if st["kern_drops"].(float64) == 0 || st["forgets"].(float64) == 0 {
		t.Fatal("no dentry was dropped or forgotten")
	}
	if st["cached_inodes"].(float64) > 400 {
		t.Fatalf("inode cache %v over budget", st["cached_inodes"])
	}
}
