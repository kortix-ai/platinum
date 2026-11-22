package volimg

import (
	"context"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"sync"
	"testing"
	"time"
)

// A full index whose ino rows spill to sorted runs on disk is the same index
// as one that holds them, and as BuildIndex's: same pages, same ino pages,
// same index.bin. The inos are shuffled against the path order and some are
// hard links (one ino, several paths), so the merge interleaves every run and
// keeps an ino's rows together.
func TestSortedIndexSpillsTheSameIndex(t *testing.T) {
	ctx := context.Background()
	rng := rand.New(rand.NewPCG(5, 6))
	const n = 30000
	paths := make([]string, n)
	for i := range paths {
		paths[i] = fmt.Sprintf("d%03d/sub%02d/file-%06d-%x.txt", rng.IntN(200), rng.IntN(30), i, rng.Uint32())
	}
	sort.Strings(paths)
	inos := rng.Perm(n)
	ents := make([]Entry, n)
	for i, p := range paths {
		ino := uint64(inos[i]) + 12
		if i > 0 && rng.IntN(20) == 0 {
			ino = ents[rng.IntN(i)].Ino // a hard link
		}
		ents[i] = Entry{Path: p, Type: TypeFile, Mode: 0o100644, Size: 4096, MtimeNs: 7, CtimeNs: 7, Ino: ino, Igen: uint32(ino % 3), Nlink: 1,
			Extents: []Extent{{FileOff: 0, ImageOff: uint64(i) * 4096, Len: 4096}}}
	}
	build := func(spill int64) (*Index, int) {
		old := inoSpillBytes
		inoSpillBytes = spill
		defer func() { inoSpillBytes = old }()
		dir := t.TempDir()
		SetSpillDir(dir)
		defer SetSpillDir("")
		w := NewSortedIndexWriter(ctx, NewMemStore(), "org")
		for i := range ents {
			e := ents[i]
			if err := w.Add(&e); err != nil {
				t.Fatal(err)
			}
		}
		runs := len(w.ino.runs)
		x, err := w.Finish(NewMemStore())
		if err != nil {
			t.Fatal(err)
		}
		if left, _ := os.ReadDir(dir); len(left) != 0 {
			t.Fatalf("%d spill files left in %s", len(left), filepath.Base(dir))
		}
		return x, runs
	}
	held, r0 := build(1 << 40)
	spilled, r1 := build(64 << 10)
	if r0 != 0 || r1 < 20 {
		t.Fatalf("runs: %d held, %d spilled; the test should spill many", r0, r1)
	}
	ops := make([]EntryOp, n)
	for i := range ents {
		e := ents[i]
		ops[i] = EntryOp{Entry: &e}
	}
	want, err := WriteIndex(ctx, NewMemStore(), "org", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	for name, x := range map[string]*Index{"held": held, "spilled": spilled} {
		if x.Sha != want.Sha || len(x.Root.InoPages) != len(want.Root.InoPages) {
			t.Fatalf("%s: index %s (%d ino pages), BuildIndex %s (%d)", name, x.Sha, len(x.Root.InoPages), want.Sha, len(want.Root.InoPages))
		}
	}
	t.Logf("%d paths, %d spilled runs, %d pages, %d ino pages: one index", n, r1, len(want.Root.Pages), len(want.Root.InoPages))
}

// dropStore keeps no index page: what a full index holds is then the walk's
// own, as against an object store.
type dropStore struct {
	*MemStore
	pages, bytes int64
	mu           sync.Mutex
}

func (d *dropStore) PutMeta(_ context.Context, kind Kind, org string, raw []byte) (string, bool, error) {
	d.mu.Lock()
	d.pages++
	d.bytes += int64(len(raw))
	d.mu.Unlock()
	return Sum(raw).String(), true, nil
}

// The memory of a first full index of a real ext4 image, with the ino rows
// held (as before) and spilled, and that both are the same index.
//
//	PT_BIGVOL=1 PT_VOLFS_TEST_HELPER=pt-volfs PT_BIGVOL_BEFORE=a.img go test -run '^TestBigVolFullIndexMemory$' -v ./internal/volimg
func TestBigVolFullIndexMemory(t *testing.T) {
	img, helper := os.Getenv("PT_BIGVOL_BEFORE"), os.Getenv("PT_VOLFS_TEST_HELPER")
	if os.Getenv("PT_BIGVOL") != "1" || img == "" || helper == "" {
		t.Skip("PT_BIGVOL, PT_BIGVOL_BEFORE or PT_VOLFS_TEST_HELPER is not set")
	}
	ctx := context.Background()
	vid := VidOf("vc_01J00000000000000000000001")
	shas := map[string]string{}
	for _, mode := range []string{"spilled", "held"} {
		old := inoSpillBytes
		if mode == "held" {
			inoSpillBytes = 1 << 50
		}
		SetSpillDir(t.TempDir())
		f, err := os.Open(img)
		if err != nil {
			t.Fatal(err)
		}
		fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper}, fileIO{f})
		if err != nil {
			t.Fatal(err)
		}
		st := &dropStore{MemStore: NewMemStore()}
		peakReset()
		t0 := time.Now()
		x, err := WriteSortedIndex(ctx, st, "org", fs, vid)
		took := time.Since(t0)
		peak := vmHWM()
		fs.Kill()
		f.Close()
		inoSpillBytes = old
		if err != nil {
			t.Fatal(err)
		}
		shas[mode] = x.Sha
		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		t.Logf("%s: %d paths in %v, %d pages (%d MiB) stored, index.bin %.12s, peak rss %d MiB", mode, x.Root.EntryCount, took.Round(time.Second), st.pages, st.bytes>>20, x.Sha, peak)
		runtime.GC()
	}
	if shas["spilled"] != shas["held"] {
		t.Fatalf("spilled index %s, held %s", shas["spilled"], shas["held"])
	}
}
