//go:build linux

package client2

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Read-your-own-write while other mounts list the dir: two mounts each
// write files (ffmpeg-like: sequential writes, then the header rewritten at
// offset 0) into one dir, while every mount (the writers too) keeps listing
// it and stat'ing the other writer's files. Right after close the writer
// must see its own size and bytes. A listing's LOOKUP that read the file's
// record before the close's publish committed must not hand the kernel the
// pre-publish size once that publish has finished.
//
// SFS_RYW_N sets the iterations per writer (default 25).
func TestFUSEReadOwnWriteWhileListed(t *testing.T) {
	ms := fuseMounts(t, 3)
	n := 25
	if v, err := strconv.Atoi(os.Getenv("SFS_RYW_N")); err == nil && v > 0 {
		n = v
	}
	if err := os.Mkdir(filepath.Join(ms[0], "d"), 0o755); err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	var lw sync.WaitGroup
	for i, m := range ms {
		lw.Add(1)
		go func(i int, d string) { // the watcher: list, stat the other writer's files
			defer lw.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				es, _ := os.ReadDir(d)
				for _, e := range es {
					if !strings.HasPrefix(e.Name(), fmt.Sprintf("w%d-", i)) {
						os.Stat(filepath.Join(d, e.Name()))
					}
				}
			}
		}(i, filepath.Join(m, "d"))
	}
	var bad, total atomic.Int64
	type want struct {
		size int64
		sha  [32]byte
	}
	var wmu sync.Mutex
	wrote := map[string]want{}
	var ww sync.WaitGroup
	for w := 0; w < 2; w++ {
		ww.Add(1)
		go func(w int) {
			defer ww.Done()
			rng := rand.New(rand.NewSource(int64(w + 1)))
			d := filepath.Join(ms[w], "d")
			for k := 0; k < n; k++ {
				p := filepath.Join(d, fmt.Sprintf("w%d-%d.mp4", w, k))
				body := make([]byte, 1<<20+rng.Intn(3<<20))
				rng.Read(body)
				f, err := os.Create(p)
				if err != nil {
					t.Errorf("create %s: %v", p, err)
					return
				}
				for off := 0; off < len(body); off += 128 << 10 {
					end := min(off+128<<10, len(body))
					if _, err := f.Write(body[off:end]); err != nil {
						t.Errorf("write %s: %v", p, err)
						return
					}
				}
				if _, err := f.WriteAt(body[:32], 0); err != nil { // the muxer's header rewrite
					t.Errorf("rewrite %s: %v", p, err)
					return
				}
				if err := f.Close(); err != nil {
					t.Errorf("close %s: %v", p, err)
					return
				}
				total.Add(1)
				wmu.Lock()
				wrote[filepath.Base(p)] = want{int64(len(body)), sha256.Sum256(body)}
				wmu.Unlock()
				st, err := os.Stat(p)
				got, rerr := os.ReadFile(p)
				if err != nil || rerr != nil || st.Size() != int64(len(body)) || !bytes.Equal(got, body) {
					sz := int64(-1)
					if st != nil {
						sz = st.Size()
					}
					if bad.Add(1) <= 10 {
						t.Logf("%s: stat size %d (err %v), read %d bytes sha %x (err %v), wrote %d bytes",
							filepath.Base(p), sz, err, len(got), sha256.Sum256(got), rerr, len(body))
					}
				}
			}
		}(w)
	}
	ww.Wait()
	close(stop)
	lw.Wait()
	t.Logf("read-own-write mismatches: %d of %d", bad.Load(), total.Load())
	if bad.Load() > 0 {
		t.Fatalf("%d of %d files read back wrong on the mount that wrote them", bad.Load(), total.Load())
	}
	// every mount converges to every file's final bytes
	for _, m := range ms {
		for name, w := range wrote {
			p := filepath.Join(m, "d", name)
			eventually(t, 10*time.Second, func() string {
				st, err := os.Stat(p)
				if err != nil {
					return fmt.Sprintf("%s: %v", p, err)
				}
				b, err := os.ReadFile(p)
				if err != nil || st.Size() != w.size || sha256.Sum256(b) != w.sha {
					return fmt.Sprintf("%s: stat size %d, read %d bytes (err %v), want %d", p, st.Size(), len(b), err, w.size)
				}
				return ""
			})
		}
	}
}
