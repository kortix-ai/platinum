package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/metrics"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// commitPeakBytesPerFile bounds the live heap one format 2 commit of many
// new small files may reach, per file, over the heap it started from: its
// index build and its chunk write as commitEpoch runs them. At 700 thousand
// files it was 1.75 KB a file before the commit kept less (a 30 GiB host's
// daemon was OOM-killed at 15 GiB of RSS, 2026-10-29), and 1.2 KB since.
const commitPeakBytesPerFile = 1300

// commitPeakSlack is the part of the peak that does not grow with the files:
// the packs in flight, the pt-volfs buffers and the zstd encoders.
const commitPeakSlack = 128 << 20

// A commit of 700 thousand new small files under pnpm-style paths
// stays under commitPeakBytesPerFile of heap a file. The study
// (TestCommitMemoryStudy) runs the same commit at millions of files.
func TestCommitPeakHeapIsBounded(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if raceEnabled {
		t.Skip("the race detector's allocations are not the daemon's")
	}
	if testing.Short() {
		t.Skip("builds an image of 700 thousand files")
	}
	n := cmEnvInt("PT_COMMIT_PEAK_FILES", 700_000)
	ctx := context.Background()
	const org, vol = "org_pk", "vol_pk"
	c1, c2, c3, c4 := "vc_01J00000000000000000000011", "vc_01J00000000000000000000012", "vc_01J00000000000000000000013", "vc_01J00000000000000000000014"
	dir := t.TempDir()
	img, baseImg := filepath.Join(dir, "img"), filepath.Join(dir, "img.base")
	// Room for the files (1..8 KiB each) and their inodes (one per 16 KiB).
	size := max(int64(4<<30), (int64(n)*20<<10+1<<30-1)>>30<<30)
	if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(size), "--out", img).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	cmPopulate(t, helper, f, "base", 2000, 1)
	f.Close()
	if out, err := exec.Command("cp", "--sparse=always", img, baseImg).CombinedOutput(); err != nil {
		t.Fatalf("cp: %v %s", err, out)
	}
	if f, err = os.OpenFile(img, os.O_RDWR, 0); err != nil {
		t.Fatal(err)
	}
	cmPopulate(t, helper, f, "new", n, 2)
	f.Close()

	st := &cmStore{MemStore: volimg.NewMemStore()}
	x, ch := volIndexer{st: st}, volChunker{st: st}
	fb, err := os.Open(baseImg)
	if err != nil {
		t.Fatal(err)
	}
	defer fb.Close()
	var all []int64
	for b := int64(0); b < size>>20; b++ {
		all = append(all, b)
	}
	baseShas := cmBlockShas(t, baseImg, all)
	r1, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c1, Image: cmView{fb}, Helper: helper, Files: true})
	if err != nil {
		t.Fatal(err)
	}
	ref1 := vold.CommitRef{CommitID: c1, IndexSha: fmt.Sprintf("%x", sha256.Sum256(r1.Root)), SizeBytes: size}
	st.keepRecipes.Store(true)
	if _, err := ch.WriteChunked(ctx, vold.ChunkedReq{Org: org, VolumeID: vol, CommitID: c1, Image: cmView{fb}, Dirty: func(int64) bool { return true },
		Blocks: baseShas, Base: map[int64]vold.Sha{}, Files: r1.Files}); err != nil {
		t.Fatal(err)
	}
	st.keepRecipes.Store(false)

	dirtyU, ext := cmDiff(t, baseImg, img, size/4096)
	blkSet := map[int64]bool{}
	for _, e := range ext {
		for b := e.Off >> 20; b <= (e.Off+e.Len-1)>>20; b++ {
			blkSet[b] = true
		}
	}
	dirtyBlocks := make([]int64, 0, len(blkSet))
	for b := range blkSet {
		dirtyBlocks = append(dirtyBlocks, b)
	}
	sort.Slice(dirtyBlocks, func(i, j int) bool { return dirtyBlocks[i] < dirtyBlocks[j] })
	newShas := cmBlockShas(t, img, dirtyBlocks)
	blocks, bases := map[int64]vold.Sha{}, map[int64]vold.Sha{}
	for _, b := range dirtyBlocks {
		if sha, ok := newShas[b]; ok && sha != baseShas[b] {
			blocks[b], bases[b] = sha, baseShas[b]
		}
	}
	fi, err := os.Open(img)
	if err != nil {
		t.Fatal(err)
	}
	defer fi.Close()

	// The live heap (as of each collection) is what the commits keep: the
	// heap in use runs up to twice it between collections, as GOGC lets it.
	live := func() uint64 {
		m := []metrics.Sample{{Name: "/gc/heap/live:bytes"}}
		metrics.Read(m)
		return m[0].Value.Uint64()
	}
	// measure runs fn and returns the peak of the live heap over where it
	// started, and of what the host's pool held.
	measure := func(fn func()) (grew, held int64) {
		runtime.GC()
		start := live()
		var peak, peakHeld atomic.Int64
		stop, done := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			tk := time.NewTicker(5 * time.Millisecond)
			defer tk.Stop()
			for {
				if n := int64(live()) - int64(start); n > peak.Load() {
					peak.Store(n)
				}
				if n := volimg.HeldNow(); n > peakHeld.Load() {
					peakHeld.Store(n)
				}
				select {
				case <-stop:
					return
				case <-tk.C:
				}
			}
		}()
		fn()
		close(stop)
		<-done
		return peak.Load(), peakHeld.Load()
	}
	// try is one commit try as commitEpoch runs it: one hold for the try,
	// as old as the commit's first try and asking what its last try held,
	// the pages go to their upload and the files to the chunk writer.
	var holdMu sync.Mutex
	since, need := map[string]time.Time{}, map[string]int64{}
	try := func(id string) (changed, chunks int, err error) {
		holdMu.Lock()
		if since[id].IsZero() {
			since[id] = time.Now()
		}
		s, nd := since[id], need[id]
		holdMu.Unlock()
		hctx, release, err := volimg.WithCommitHold(ctx, s, nd, len(blocks), false)
		if err != nil {
			return 0, 0, err
		}
		defer func() {
			peak := release()
			holdMu.Lock()
			need[id] = max(need[id], peak)
			holdMu.Unlock()
		}()
		idx, err := x.Build(hctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: id, Base: ref1, Image: cmView{fi}, Dirty: ext, Helper: helper,
			NoUpload: true, DriveLog: true, Files: true})
		if err != nil {
			return 0, 0, err
		}
		files := idx.Files
		idx.Pages, idx.Files = nil, nil
		res, err := ch.WriteChunked(hctx, vold.ChunkedReq{Org: org, VolumeID: vol, CommitID: id, Image: cmView{fi},
			Dirty:  func(u int64) bool { return u < int64(len(dirtyU)) && dirtyU[u] },
			Blocks: blocks, Base: bases, Files: files})
		runtime.KeepAlive(idx)
		return idx.ChangedPaths, res.NewChunks, err
	}

	var changed, chunks int
	grew, held := measure(func() {
		var err error
		if changed, chunks, err = try(c2); err != nil {
			t.Fatal(err)
		}
	})
	bound := int64(n)*commitPeakBytesPerFile + commitPeakSlack
	t.Logf("files=%d changed=%d chunks=%d: live heap peaked %d MiB (%d B a file), the pool %d MiB; bound %d MiB",
		n, changed, chunks, grew>>20, grew/int64(n), held>>20, bound>>20)
	if grew > bound {
		t.Fatalf("a commit of %d new files grew the live heap by %d MiB, over its bound of %d MiB", n, grew>>20, bound>>20)
	}
	if held := volimg.HeldNow(); held != 0 {
		t.Fatalf("the commit's hold is still charged %d bytes after its release", held)
	}

	// Two such commits at once, as recovery resumes the frozen commits of
	// two mounts, under a pool that holds one: they take it in turn
	// (ErrWalkBusy, retried as commitEpoch's caller does), so together they
	// peak about as one does. Each held only its walk, and the second's
	// walk ran beside the first's chunk write. A retry that cannot fit is
	// refused as its try starts.
	volimg.SetMaxWalkBytes(held + held/10)
	t.Cleanup(func() { volimg.SetMaxWalkBytes(0) })
	var busy atomic.Int32
	grew2, _ := measure(func() {
		var wg sync.WaitGroup
		for _, id := range []string{c3, c4} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					_, _, err := try(id)
					if !errors.Is(err, volimg.ErrWalkBusy) {
						if err != nil {
							t.Error(err)
						}
						return
					}
					busy.Add(1)
					time.Sleep(100 * time.Millisecond)
				}
			}()
		}
		wg.Wait()
	})
	t.Logf("two commits at once: live heap peaked %d MiB (one: %d MiB), %d tries waited for the pool", grew2>>20, grew>>20, busy.Load())
	if grew2 > grew+grew/4 {
		t.Fatalf("two commits at once grew the live heap by %d MiB, one by %d MiB", grew2>>20, grew>>20)
	}
}
