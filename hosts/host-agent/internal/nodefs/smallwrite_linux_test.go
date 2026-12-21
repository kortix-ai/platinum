package nodefs

import (
	"fmt"
	"os"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestSmallWriteThroughput measures a file written in small pieces, the way
// head, shell redirects and most programs' buffered output do, then read
// back. Run it with NODEFS_BENCH=1; with NODEFS_SHAREDFS_BIN it runs on a
// shared volume too.
func TestSmallWriteThroughput(t *testing.T) {
	if os.Getenv("NODEFS_BENCH") == "" {
		t.Skip("set NODEFS_BENCH=1")
	}
	run := func(t *testing.T, root string) {
		g := mountGuest(t, newTestHub(), Options{Root: root})
		if err := os.Mkdir(g.path("d"), 0o755); err != nil {
			t.Fatal(err)
		}
		const size = 64 << 20
		for _, bs := range []int{4 << 10, 8 << 10, 32 << 10, 128 << 10, 1 << 20} {
			p := g.path(fmt.Sprintf("d/w%d", bs))
			w0 := g.sess.Requests(16)
			t0 := time.Now()
			streamFile(t, p, size, bs)
			w := time.Since(t0)
			rate := func(d time.Duration) float64 { return size / d.Seconds() / 1e6 }
			var rd [2]time.Duration
			for i := range rd {
				t0 = time.Now()
				if b, err := readFile(p); err != nil || len(b) != size {
					t.Fatalf("read back %d bytes: %v", len(b), err)
				}
				rd[i] = time.Since(t0)
			}
			t.Logf("write %4d KiB pieces: %6.0f MB/s (%d WRITEs to the host)  read: %6.0f MB/s, again %6.0f MB/s",
				bs>>10, rate(w), g.sess.Requests(16)-w0, rate(rd[0]), rate(rd[1]))
		}
		t0 := time.Now()
		const n = 500
		for i := 0; i < n; i++ {
			streamFile(t, g.path(fmt.Sprintf("d/s%d", i)), 64<<10, 4<<10)
		}
		t.Logf("64 KiB files in 4 KiB pieces: %.0f files/s", n/time.Since(t0).Seconds())
	}
	t.Run("local", func(t *testing.T) { needFuse(t); run(t, t.TempDir()) })
	t.Run("sharedfs", func(t *testing.T) { run(t, sharedfsRig(t)("a").mnt) })
}

func streamFile(t testing.TB, p string, size, bs int) {
	t.Helper()
	fd, err := openFd(p, unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, bs)
	for i := range buf {
		buf[i] = byte(i * 31)
	}
	for n := 0; n < size; n += bs {
		if err := writeAllFd(fd, buf); err != nil {
			t.Fatal(err)
		}
	}
	if err := unix.Close(fd); err != nil {
		t.Fatal(err)
	}
}
