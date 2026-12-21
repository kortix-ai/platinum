package nodefs

import (
	"fmt"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestOtherFileLatency measures stat, open and fsync of one file while
// programs of the same guest write other files in 4 KiB pieces. Run it with
// NODEFS_BENCH=1; with NODEFS_SHAREDFS_BIN it runs on a shared volume too.
func TestOtherFileLatency(t *testing.T) {
	if os.Getenv("NODEFS_BENCH") == "" {
		t.Skip("set NODEFS_BENCH=1")
	}
	run := func(t *testing.T, root string, writers int) {
		g := mountGuest(t, newTestHub(), Options{Root: root})
		p := g.path("quiet")
		if err := writeFile(p, []byte("quiet"), 0o644); err != nil {
			t.Fatal(err)
		}
		fd, err := openFd(p, unix.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer unix.Close(fd)
		var stop, pause atomic.Bool
		var wrote atomic.Int64
		var wg sync.WaitGroup
		for i := range writers {
			w, err := openFd(g.path(fmt.Sprintf("busy%d", i)), unix.O_WRONLY|unix.O_CREAT, 0o644)
			if err != nil {
				t.Fatal(err)
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer unix.Close(w)
				buf := make([]byte, 4<<10)
				for off := int64(0); !stop.Load(); off += int64(len(buf)) {
					for pause.Load() && !stop.Load() {
						time.Sleep(time.Millisecond)
					}
					if off == 64<<20 {
						off = 0
					}
					if _, err := unix.Pwrite(w, buf, off); err != nil {
						t.Error(err)
						return
					}
					wrote.Add(int64(len(buf)))
				}
			}()
		}
		defer wg.Wait()
		defer stop.Store(true)
		time.Sleep(200 * time.Millisecond)
		for _, op := range []struct {
			name string
			do   func() error
		}{
			// Past the attribute cache, so every one is a GETATTR.
			{"stat", func() error {
				var st unix.Statx_t
				return unix.Statx(fd, "", unix.AT_EMPTY_PATH|unix.AT_STATX_FORCE_SYNC, unix.STATX_BASIC_STATS, &st)
			}},
			{"open", func() error {
				f, err := openFd(p, unix.O_RDONLY, 0)
				if err == nil {
					unix.Close(f)
				}
				return err
			}},
			{"fsync", func() error { return unix.Fsync(fd) }},
		} {
			// At most 2000 of each in 5 s. One that never gets its turn ends
			// when the writers pause, at 10 s.
			var took []time.Duration
			w0, t0 := wrote.Load(), time.Now()
			w := time.AfterFunc(10*time.Second, func() { pause.Store(true) })
			for len(took) < 2000 && time.Since(t0) < 5*time.Second {
				s := time.Now()
				if err := op.do(); err != nil {
					t.Fatal(op.name, err)
				}
				took = append(took, time.Since(s))
			}
			w.Stop()
			n := len(took)
			rate := float64(wrote.Load()-w0) / time.Since(t0).Seconds() / (1 << 20)
			slices.Sort(took)
			us := func(q int) float64 { return float64(took[n*q/100].Nanoseconds()) / 1e3 }
			t.Logf("RESULT %s writers=%d %s n=%d p50=%.0f p95=%.0f p99=%.0f max=%.0f us, paused=%v, others write %.0f MiB/s",
				t.Name(), writers, op.name, n, us(50), us(95), us(99), float64(took[n-1].Nanoseconds())/1e3, pause.Load(), rate)
			pause.Store(false)
			time.Sleep(50 * time.Millisecond)
		}
	}
	for _, writers := range []int{0, 1, 4} {
		t.Run(fmt.Sprintf("local/%d", writers), func(t *testing.T) { needFuse(t); run(t, t.TempDir(), writers) })
		t.Run(fmt.Sprintf("sharedfs/%d", writers), func(t *testing.T) { run(t, sharedfsRig(t)("a").mnt, writers) })
	}
}
