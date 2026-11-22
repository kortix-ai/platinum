package client2

import (
	"fmt"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A reader that reads a file right after the rename event that made it the
// final name must see the bytes the writer published before the rename
// (swarm x1k: one read of a just-renamed final file returned 0 bytes, the
// inode's empty first version).
func TestReadAfterRenameEventNotEmpty(t *testing.T) {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	defer s.Close()
	type ev struct {
		p    uint64
		name string
	}
	evq := make(chan ev, 1<<16)
	mk := func(id string, hook func([]wire2.Event, int64)) *Client {
		c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "rr", Cache: t.TempDir(), ID: id,
			Mountpoint: "/x", NoLeases: true, OnEvents: hook})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		return c
	}
	w := mk("writer", nil)
	r := mk("reader", func(es []wire2.Event, _ int64) {
		for _, e := range es {
			if e.Kind == wire2.EvRename && e.By == "writer" {
				select {
				case evq <- ev{e.Parent2, e.Name2}:
				default:
				}
			}
		}
	})
	r.testApplyDelay.Store(int64(300 * time.Microsecond)) // the reader's applier lags its stream (as at 100 hosts)
	d, e := w.Mkdir(wire2.RootIno, "d", 0o755)
	if e != 0 {
		t.Fatal(e)
	}
	const writers, edits, files = 8, 300, 4
	var bad, reads atomic.Int64
	var wg sync.WaitGroup
	stop := make(chan struct{})
	for i := 0; i < 8; i++ { // readers: read as soon as the rename event arrives
		go func() {
			for {
				select {
				case <-stop:
					return
				case x := <-evq:
					in, e := r.Lookup(x.p, x.name)
					if e != 0 {
						continue
					}
					f, e := r.OpenIno(in.Ino, false)
					if e != 0 {
						continue
					}
					b, _, e := f.ReadAll()
					f.Close()
					reads.Add(1)
					if e == 0 && len(b) != 4096 {
						if bad.Add(1) <= 5 {
							t.Errorf("read of %s after its rename event: %d bytes (ino %d ver %d)", x.name, len(b), in.Ino, in.Ver)
						}
					}
				}
			}
		}()
	}
	for g := 0; g < writers; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			data := make([]byte, 4096)
			for i := 0; i < edits; i++ {
				k := i % files
				tmp := fmt.Sprintf(".w%d-f%d.%d.tmp", g, k, i)
				f, _, e := w.Create(d.Ino, tmp, 0o644, true, false)
				if e != 0 {
					t.Errorf("create: %v", e)
					return
				}
				data[0] = byte(i)
				f.WriteAt(data, 0)
				f.Fsync()
				f.Close()
				if e := w.Rename(d.Ino, tmp, d.Ino, fmt.Sprintf("w%d-f%d", g, k), 0); e != 0 {
					t.Errorf("rename: %v", e)
				}
			}
		}(g)
	}
	wg.Wait()
	time.Sleep(500 * time.Millisecond)
	close(stop)
	t.Logf("%d reads after rename events, %d short", reads.Load(), bad.Load())
}
