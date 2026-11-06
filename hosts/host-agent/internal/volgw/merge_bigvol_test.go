package volgw

import (
	"fmt"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A drive volume of many small files whose mount commits a backup or a log
// line every few seconds: each side commit changes two or three tiny files.
// Merging a chain of them costs what they change, sampled for an index check
// or not. Checked inside the merge (the gate), every side and the result
// were walked whole while the merge held the volume, so one sampled merge
// took minutes on a 70k-file volume and every side commit waited behind it.
//
// PT_MERGE_BIG_FILES sets the head's file count (default 4000; 70000 is the
// volume this was seen on) and PT_MERGE_BENCH_LAT a store's first-read
// latency.
func TestMergeOfTinyChangesCostsWhatTheyChangeOnABigVolume(t *testing.T) {
	files := 4000
	if v := os.Getenv("PT_MERGE_BIG_FILES"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			t.Fatal(err)
		}
		files = n
	}
	lat := time.Duration(0)
	if v := os.Getenv("PT_MERGE_BENCH_LAT"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			t.Fatal(err)
		}
		lat = d
	}
	r := newMergeRig(t, 0)
	// About 24 KiB a file keeps the default inode ratio clear of the count.
	size := max(int64(256<<20), (int64(files)*24<<10+(1<<20)-1)/(1<<20)*(1<<20))
	t0 := time.Now()
	head := r.genesis(size, func(fs *volimg.Volfs, img *volimg.Layered) {
		for _, d := range []string{".claude", ".claude/backups", ".npm", ".npm/_logs"} {
			_, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755})
			r.must(err)
		}
		for i := 0; i < files; i++ {
			d := fmt.Sprintf("p%03d", i/500)
			if i%500 == 0 {
				_, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755})
				r.must(err)
			}
			writeBench(r, fs, img, fmt.Sprintf("%s/f%03d", d, i%500), benchBytes(i, 300+i%1200))
		}
		writeBench(r, fs, img, ".claude/backups/b000.json", benchBytes(1, 900))
	})
	t.Logf("head: %d files in a %d MiB image, built in %s", files, size>>20, time.Since(t0).Round(time.Millisecond))
	// One mount's chain: each commit rotates a backup and writes a log.
	const sides = 8
	var jobs []MergeJob
	base, baseSide := head, false
	for k := 1; k <= sides; k++ {
		side := r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
			writeBench(r, fs, img, fmt.Sprintf(".claude/backups/b%03d.json", k), benchBytes(100+k, 900+k))
			r.must(fs.Remove(fmt.Sprintf(".claude/backups/b%03d.json", k-1), false))
			writeBench(r, fs, img, fmt.Sprintf(".npm/_logs/%03d-debug-0.log", k), benchBytes(200+k, 400))
		})
		jobs = append(jobs, driveJob(fmt.Sprintf("j%d", k), "mA", side, base, baseSide))
		base, baseSide = side, true
	}
	merge := func(name string, every int, enforce bool) (time.Duration, *Gateway) {
		var mu sync.Mutex
		g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), IndexCheckEvery: every, IndexCheckEnforce: enforce,
			Logf: func(f string, a ...any) {
				mu.Lock()
				defer mu.Unlock()
				t.Logf(f, a...)
			}})
		r.must(err)
		r.st.forget()
		r.st.lat.Store(int64(lat))
		defer r.st.lat.Store(0)
		start := time.Now()
		out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: jobs})
		r.must(err)
		d := time.Since(start)
		t.Logf("%s: merge of %d side commits took %s (stats %v)", name, len(jobs), d.Round(time.Millisecond), out.Stats)
		if tree := headTree(r, out); !hasLine(tree, fmt.Sprintf(".claude/backups/b%03d.json", sides)) || hasLine(tree, ".claude/backups/b000.json") ||
			!hasLine(tree, ".npm/_logs/001-debug-0.log") {
			t.Fatalf("%s: unexpected head", name)
		}
		return d, g
	}
	unchecked, _ := merge("unchecked", -1, false)
	gated, _ := merge("checked in the merge (gate)", 1, true)
	sampled, g := merge("sampled, audited after", 1, false)
	g.WaitAudits() // its own [perf] line says how long it took
	t.Logf("unchecked %s, gate %s, sampled %s", unchecked.Round(time.Millisecond), gated.Round(time.Millisecond), sampled.Round(time.Millisecond))
	if sampled > 2*unchecked+2*time.Second {
		t.Fatalf("a sampled merge took %s, an unchecked one %s: it still walks the volume", sampled, unchecked)
	}
}
