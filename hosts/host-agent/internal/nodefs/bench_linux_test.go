package nodefs

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestNodefsLatency measures the P0 gate numbers between two guests on one
// root, with the host file system directly as the baseline. It is a test,
// not a Benchmark, because each number is a latency distribution of a
// fixed loop, not ns/op. Run it with:
//
//	NODEFS_BENCH=1 go test ./internal/nodefs/ -run TestNodefsLatency -v
func TestNodefsLatency(t *testing.T) {
	if os.Getenv("NODEFS_BENCH") == "" {
		t.Skip("set NODEFS_BENCH=1")
	}
	root, a, b := pair(t, Options{})
	const n = 2000

	// A writes and closes a 200-byte file; B opens and reads it. One read
	// must do: anything else is a coherence bug, counted, not hidden.
	var vis, wr, rd []time.Duration
	retries := 0
	for i := 0; i < n; i++ {
		want := []byte(fmt.Sprintf("%0200d", i))
		t0 := time.Now()
		if err := writeFile(a.path("hot.txt"), want, 0o644); err != nil {
			t.Fatal(err)
		}
		t1 := time.Now()
		for {
			got, err := readFile(b.path("hot.txt"))
			if err == nil && bytes.Equal(got, want) {
				break
			}
			retries++
		}
		t2 := time.Now()
		vis, wr, rd = append(vis, t2.Sub(t0)), append(wr, t1.Sub(t0)), append(rd, t2.Sub(t1))
	}
	report(t, "A write+close 200B -> B open+read sees it", vis)
	report(t, "  of which A write+close", wr)
	report(t, "  of which B open+read", rd)
	t.Logf("  B reads that were stale: %d of %d", retries, n)

	report(t, "B stat (file attrs never cached)", loop(n, func(int) error {
		_, err := os.Stat(b.path("hot.txt"))
		return err
	}))
	report(t, "host stat (baseline)", loop(n, func(int) error {
		_, err := os.Stat(filepath.Join(root, "hot.txt"))
		return err
	}))

	os.Mkdir(a.path("many"), 0o755)
	os.Mkdir(filepath.Join(root, "many-host"), 0o755)
	small := bytes.Repeat([]byte("x"), 200)
	report(t, "A create+write 200B+close new file", loop(n, func(i int) error {
		return writeFile(a.path(fmt.Sprintf("many/f%05d", i)), small, 0o644)
	}))
	report(t, "host create+write 200B+close (baseline)", loop(n, func(i int) error {
		return os.WriteFile(filepath.Join(root, fmt.Sprintf("many-host/f%05d", i)), small, 0o644)
	}))

	mib := bytes.Repeat([]byte("0123456789abcdef"), 1<<16)
	os.WriteFile(filepath.Join(root, "1mib"), mib, 0o644)
	readAll := func(p string) func(int) error {
		return func(int) error {
			got, err := readFile(p)
			if err == nil && len(got) != len(mib) {
				err = fmt.Errorf("read %d bytes", len(got))
			}
			return err
		}
	}
	d := loop(200, readAll(b.path("1mib")))
	report(t, "B open+read 1 MiB+close", d)
	t.Logf("  = %.0f MiB/s at p50", 1/percentile(d, 50).Seconds())
	d = loop(200, readAll(filepath.Join(root, "1mib")))
	t.Logf("  host baseline: %.0f MiB/s at p50", 1/percentile(d, 50).Seconds())

	// Streaming throughput, page cache dropped on every open.
	big := filepath.Join(root, "64mib")
	f, _ := os.Create(big)
	for i := 0; i < 64; i++ {
		f.Write(mib)
	}
	f.Close()
	start := time.Now()
	buf := make([]byte, 1<<20)
	for i := 0; i < 3; i++ {
		rf, _ := openFd(b.path("64mib"), unix.O_RDONLY, 0)
		for {
			n, err := unix.Read(rf, buf)
			if n <= 0 || err != nil {
				break
			}
		}
		unix.Close(rf)
	}
	t.Logf("B sequential read 64 MiB x3: %.0f MiB/s", 192/time.Since(start).Seconds())
	start = time.Now()
	wf, _ := openFd(a.path("64mib-w"), unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC, 0o644)
	for i := 0; i < 64; i++ {
		writeAllFd(wf, mib)
	}
	unix.Close(wf)
	t.Logf("A sequential write 64 MiB: %.0f MiB/s", 64/time.Since(start).Seconds())
	t.Logf("invalidations dropped: A %d, B %d", a.sess.Dropped(), b.sess.Dropped())
}

func loop(n int, fn func(i int) error) []time.Duration {
	out := make([]time.Duration, 0, n)
	for i := 0; i < n; i++ {
		t0 := time.Now()
		if err := fn(i); err != nil {
			panic(err)
		}
		out = append(out, time.Since(t0))
	}
	return out
}

func percentile(d []time.Duration, p float64) time.Duration {
	s := append([]time.Duration(nil), d...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	i := int(float64(len(s)-1) * p / 100)
	return s[i]
}

func report(t *testing.T, what string, d []time.Duration) {
	t.Helper()
	t.Logf("%-46s p50 %8v  p99 %8v  max %8v  (n=%d)", what,
		percentile(d, 50).Round(time.Microsecond), percentile(d, 99).Round(time.Microsecond),
		percentile(d, 100).Round(time.Microsecond), len(d))
}
