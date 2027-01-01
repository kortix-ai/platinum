package volimg

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// BenchmarkIndexBuild measures what a small commit pays for its file index,
// split into the helper spawn (fork, exec, ext2fs open over the image
// socket), the delta (changed inodes to EntryOps) and the page rewrite. Each
// iteration first creates one small file in a populated filesystem (not
// timed). Needs a built pt-volfs and mke2fs: PT_VOLFS_TEST_HELPER=<path>.
func BenchmarkIndexBuild(b *testing.B) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		b.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		b.Skip("mke2fs is not installed")
	}
	ctx := context.Background()
	img := filepath.Join(b.TempDir(), "img")
	if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(256<<20), "--out", img).CombinedOutput(); err != nil {
		b.Fatalf("mkfs: %v %s", err, out)
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		b.Fatal(err)
	}
	defer f.Close()
	// 2,000 files in 20 directories: a small working tree.
	fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper, RW: true}, fileIO{f})
	if err != nil {
		b.Fatal(err)
	}
	for d := 0; d < 20; d++ {
		if _, err := fs.Mkdir(fmt.Sprintf("d%02d", d), Attrs{Mode: 0o755}); err != nil {
			b.Fatal(err)
		}
		for i := 0; i < 100; i++ {
			if _, err := fs.Create(fmt.Sprintf("d%02d/f%03d", d, i), Attrs{Mode: 0o644}, 0, nil); err != nil {
				b.Fatal(err)
			}
		}
	}
	if err := fs.Close(); err != nil {
		b.Fatal(err)
	}
	st := NewMemStore()
	const org = "org_bench"
	fs, err = StartVolfs(ctx, VolfsOptions{Helper: helper}, fileIO{f})
	if err != nil {
		b.Fatal(err)
	}
	ops, err := FullIndex(context.Background(), fs, VidOf("vc_01J00000000000000000000000"))
	fs.Kill()
	if err != nil {
		b.Fatal(err)
	}
	base, err := WriteIndex(ctx, st, org, nil, ops)
	if err != nil {
		b.Fatal(err)
	}
	prev, err := os.ReadFile(img)
	if err != nil {
		b.Fatal(err)
	}
	var spawn, delta, build time.Duration
	var nops, ndirty int
	b.ResetTimer()
	for n := 0; n < b.N; n++ {
		b.StopTimer()
		fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper, RW: true}, fileIO{f})
		if err != nil {
			b.Fatal(err)
		}
		// As the guest kernel does: a new dirent moves its directory's times.
		ts := time.Now().UnixNano()
		if _, err := fs.Create(fmt.Sprintf("d%02d/new%d", n%20, n), Attrs{Mode: 0o644, MtimeNs: ts, CtimeNs: ts}, 0, nil); err != nil {
			b.Fatal(err)
		}
		if _, err := fs.SetAttr(fmt.Sprintf("d%02d", n%20), Attrs{Mode: 0o755, MtimeNs: ts, CtimeNs: ts}, false, nil); err != nil {
			b.Fatal(err)
		}
		if err := fs.Close(); err != nil {
			b.Fatal(err)
		}
		now, err := os.ReadFile(img)
		if err != nil {
			b.Fatal(err)
		}
		var dirty []uint64
		for off := 0; off < len(now); off += 4096 {
			if !bytes.Equal(now[off:off+4096], prev[off:off+4096]) {
				dirty = append(dirty, uint64(off/4096))
			}
		}
		prev = now
		commitID := fmt.Sprintf("vc_01J%023d", n+1)
		b.StartTimer()

		t0 := time.Now()
		fs, err = StartVolfs(ctx, VolfsOptions{Helper: helper}, fileIO{f})
		if err != nil {
			b.Fatal(err)
		}
		t1 := time.Now()
		ops, _, err := BuildDelta(ctx, fs, base, dirty, commitID)
		if err != nil {
			b.Fatal(err)
		}
		if len(ops) == 0 {
			b.Fatalf("no index change from %d dirty blocks", len(dirty))
		}
		nops += len(ops)
		ndirty += len(dirty)
		if _, err := fs.StatFS(); err != nil {
			b.Fatal(err)
		}
		t2 := time.Now()
		x, _, err := BuildIndex(ctx, st, org, base, ops)
		if err != nil {
			b.Fatal(err)
		}
		t3 := time.Now()
		_ = fs.Close()
		spawn += t1.Sub(t0)
		delta += t2.Sub(t1)
		build += t3.Sub(t2)
		base = x
	}
	b.StopTimer()
	ms := func(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 / float64(b.N) }
	b.ReportMetric(ms(spawn), "spawn-ms/op")
	b.ReportMetric(ms(delta), "delta-ms/op")
	b.ReportMetric(ms(build), "pages-ms/op")
	b.ReportMetric(float64(nops)/float64(b.N), "ops/op")
	b.ReportMetric(float64(ndirty)/float64(b.N), "dirty4k/op")
}
