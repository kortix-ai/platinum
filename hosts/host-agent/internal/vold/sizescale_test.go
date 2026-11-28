//go:build linux

package vold

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestSizeScale measures what a mount costs the host at one image size
// (VOLD_SIZESCALE_GIB): time and memory to open it, bitmap disk per epoch
// after 0, 1, 1000 and 100000 scattered 4 KiB writes, an epoch switch, the
// dirty scan of a small commit, and the commit's copy of the image map.
// Run one size per process so the RSS figures are the size's own.
func TestSizeScale(t *testing.T) {
	gib, _ := strconv.ParseInt(os.Getenv("VOLD_SIZESCALE_GIB"), 10, 64)
	if gib <= 0 {
		t.Skip("set VOLD_SIZESCALE_GIB")
	}
	size := gib << 30
	ctx := context.Background()
	rss := func() int64 {
		runtime.GC()
		f, _ := os.Open("/proc/self/status")
		defer f.Close()
		s := bufio.NewScanner(f)
		for s.Scan() {
			if strings.HasPrefix(s.Text(), "VmRSS:") {
				v, _ := strconv.ParseInt(strings.Fields(s.Text())[1], 10, 64)
				return v << 10
			}
		}
		return 0
	}
	bmDisk := func(dir string) (n int64) {
		ms, _ := filepath.Glob(filepath.Join(dir, "*.bitmap"))
		for _, p := range ms {
			var st unix.Stat_t
			if unix.Stat(p, &st) == nil {
				n += st.Blocks * 512
			}
		}
		return n
	}
	out := []string{fmt.Sprintf("gib=%d", gib)}
	add := func(k string, v any) { out = append(out, fmt.Sprintf("%s=%v", k, v)) }
	mib := func(n int64) string { return fmt.Sprintf("%.2fMiB", float64(n)/(1<<20)) }

	r0 := rss()
	t0 := time.Now()
	m := newTestMount(t, size)
	add("open", time.Since(t0).Round(time.Microsecond))
	add("open_rss", mib(rss()-r0))
	add("bm_open", mib(bmDisk(m.dir)))

	rnd := rand.New(rand.NewSource(7))
	nUnits := size / UnitSize
	p := bytes.Repeat([]byte{0xa5}, UnitSize)
	written := 0
	var wdur time.Duration
	for _, upto := range []int{1, 1000, 100000} {
		w0 := time.Now()
		for ; written < upto; written++ {
			if err := m.writeAt(ctx, p, rnd.Int63n(nUnits)*UnitSize); err != nil {
				t.Fatal(err)
			}
		}
		wdur += time.Since(w0)
		add(fmt.Sprintf("bm_w%d", upto), mib(bmDisk(m.dir)))
	}
	add("write_avg", (wdur / time.Duration(written)).Round(time.Nanosecond))
	add("rss_100k", mib(rss()-r0))

	t0 = time.Now()
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	add("switch", time.Since(t0).Round(time.Microsecond))
	big := m.ls.Load().frozen[0]
	t0 = time.Now()
	nd := len(big.bm.dirtyBlocks())
	add("scan_100k", time.Since(t0).Round(time.Microsecond))
	add("dirty_100k", nd)

	// A small commit: one write in the next epoch.
	if err := m.writeAt(ctx, p, (nUnits/2)*UnitSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	small := m.ls.Load().frozen[0]
	t0 = time.Now()
	for i := 0; i < 10; i++ {
		small.bm.dirtyBlocks()
	}
	add("scan_small", (time.Since(t0) / 10).Round(time.Microsecond))
	add("bm_all3", mib(bmDisk(m.dir)))

	r1 := rss()
	t0 = time.Now()
	c := m.ls.Load().base.Clone()
	add("map_clone", time.Since(t0).Round(time.Microsecond))
	add("map_clone_rss", mib(rss()-r1))
	runtime.KeepAlive(c)
	t.Log("SIZESCALE " + strings.Join(out, " "))
	fmt.Println("SIZESCALE " + strings.Join(out, " "))
}

func benchBitmap(b *testing.B, nBlocks int64, next func(i int, n int64) int64) {
	bm, err := openBitmap(filepath.Join(b.TempDir(), "bm"), nBlocks)
	if err != nil {
		b.Fatal(err)
	}
	defer bm.close()
	n := bm.nUnits
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		u := next(i, n)
		bm.setWritten(u, u+1)
		bm.state(u)
	}
}

// The write path's bitmap update (setWritten and the state check) on a 1 TiB
// image: sequential units, random units, and random units on an epoch
// already holding them (no first touch).
func BenchmarkBitmapSetSeq(b *testing.B) {
	benchBitmap(b, (1<<40)/BlockSize, func(i int, n int64) int64 { return int64(i) % n })
}

func BenchmarkBitmapSetRand(b *testing.B) {
	r := rand.New(rand.NewSource(1))
	benchBitmap(b, (1<<40)/BlockSize, func(i int, n int64) int64 { return r.Int63n(n) })
}

func BenchmarkBitmapState(b *testing.B) {
	bm, err := openBitmap(filepath.Join(b.TempDir(), "bm"), (1<<40)/BlockSize)
	if err != nil {
		b.Fatal(err)
	}
	defer bm.close()
	r := rand.New(rand.NewSource(1))
	us := make([]int64, 1<<16)
	for i := range us {
		us[i] = r.Int63n(bm.nUnits)
		bm.setWritten(us[i], us[i]+1)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		bm.state(us[i&(len(us)-1)])
	}
}

// A first write into a new 64 MiB region of a 64 TiB image each time (the
// leaf layout allocates a page there).
func BenchmarkBitmapFirstTouch(b *testing.B) {
	nBlocks := int64(64<<40) / BlockSize
	benchBitmap(b, nBlocks, func(i int, n int64) int64 { return (int64(i) * 64 * unitsPerBlock) % n })
}

// The whole write path of a 4 KiB write on a 1 TiB mount.
func BenchmarkMountWrite4K(b *testing.B) {
	for _, mode := range []string{"seq", "rand"} {
		b.Run(mode, func(b *testing.B) {
			m := newTestMount(b, 1<<40)
			p := bytes.Repeat([]byte{1}, UnitSize)
			r := rand.New(rand.NewSource(1))
			n := int64(1<<40) / UnitSize
			ctx := context.Background()
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				u := int64(i) % n
				if mode == "rand" {
					u = r.Int63n(n)
				}
				if err := m.writeAt(ctx, p, u*UnitSize); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
