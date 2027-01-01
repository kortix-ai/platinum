package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The full index of a commit with no base is the same whether it is held
// whole or built as the image is walked (buildStreamed): the same index.bin
// (so the same pages, which it names by sha), file count, changed paths and
// files to chunk. PT_STREAM_INDEX_IMAGE names an existing ext4 image to
// compare on (the 1M and 10M-file images of the scale runs); without it a
// small image is made here.
func TestStreamedFullIndexMatchesTheHeldOne(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	img := os.Getenv("PT_STREAM_INDEX_IMAGE")
	if img == "" {
		img = filepath.Join(t.TempDir(), "img")
		if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(int64(4<<30)), "--out", img).CombinedOutput(); err != nil {
			t.Fatalf("mkfs: %v %s", err, out)
		}
		f, err := os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		cmPopulate(t, helper, f, "s", 30_000, 3)
		f.Close()
	}
	f, err := os.Open(img)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	ctx := context.Background()
	const org, vol, c1 = "org_si", "vol_si", "vc_01J00000000000000000000021"
	build := func(streamFrom int64) (vold.IndexResult, *cmStore, time.Duration, uint64) {
		defer func(old int64) { volStreamFullFiles = old }(volStreamFullFiles)
		volStreamFullFiles = streamFrom
		st := &cmStore{MemStore: volimg.NewMemStore()}
		runtime.GC()
		stop := cmPeak()
		t0 := time.Now()
		r, err := volIndexer{st: st}.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c1, Image: cmView{f}, Helper: helper, Files: true, NoUpload: true})
		d := time.Since(t0)
		peak := stop()
		if err != nil {
			t.Fatal(err)
		}
		return r, st, d, peak
	}
	held, hst, hd, hp := build(1 << 62)
	// The held build hands its pages back; the streamed one stored them.
	for _, p := range held.Pages {
		if _, _, err := hst.PutMeta(ctx, volimg.KindIdx, org, p); err != nil {
			t.Fatal(err)
		}
	}
	streamed, sst, sd, sp := build(0)
	t.Logf("held: %s, heap grew %d MiB, %d pages; streamed: %s, heap grew %d MiB (its stored pages in memory here); %d paths, %d files to chunk",
		hd.Round(time.Millisecond), hp>>20, len(held.Pages), sd.Round(time.Millisecond), sp>>20, held.ChangedPaths, len(held.Files))
	if !bytes.Equal(held.Root, streamed.Root) {
		t.Fatalf("index.bin differs: held %d bytes, streamed %d", len(held.Root), len(streamed.Root))
	}
	if len(streamed.Pages) != 0 {
		t.Fatalf("the streamed build handed back %d pages", len(streamed.Pages))
	}
	if held.FileCount != streamed.FileCount || held.ChangedPaths != streamed.ChangedPaths || held.LogicalBytes != streamed.LogicalBytes {
		t.Fatalf("held %d files, %d paths, %d bytes; streamed %d, %d, %d", held.FileCount, held.ChangedPaths, held.LogicalBytes,
			streamed.FileCount, streamed.ChangedPaths, streamed.LogicalBytes)
	}
	// The planner takes the files by inode, each inode once.
	byIno := func(fs []vold.FileExtents) []string {
		sort.SliceStable(fs, func(i, j int) bool { return fs[i].Ino < fs[j].Ino })
		var out []string
		for i, f := range fs {
			if i == 0 || f.Ino != fs[i-1].Ino {
				out = append(out, fmt.Sprint(f))
			}
		}
		return out
	}
	hf, sf := byIno(held.Files), byIno(streamed.Files)
	if len(hf) != len(sf) {
		t.Fatalf("held %d files to chunk, streamed %d", len(hf), len(sf))
	}
	for i := range hf {
		if hf[i] != sf[i] {
			t.Fatalf("file %d: held %v, streamed %v", i, hf[i], sf[i])
		}
	}
	// Every page the root names was stored by the streamed build, and is the held build's page.
	root, err := volimg.DecodeRoot(streamed.Root)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range append(pageShas(root.Pages), inoShas(root.InoPages)...) {
		a, err1 := hst.GetMeta(ctx, volimg.KindIdx, org, p)
		b, err2 := sst.GetMeta(ctx, volimg.KindIdx, org, p)
		if err1 != nil || err2 != nil || !bytes.Equal(a, b) {
			t.Fatalf("page %s: held %v, streamed %v", p, err1, err2)
		}
	}
}

// cmPeak samples the live heap until the returned func is called, which
// returns its peak over where it started (what the earlier build keeps for
// the comparison is not counted again).
func cmPeak() func() uint64 {
	var peak uint64
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		start := ms.HeapAlloc
		defer func() {
			if peak > start {
				peak -= start
			} else {
				peak = 0
			}
		}()
		for {
			runtime.ReadMemStats(&ms)
			if ms.HeapAlloc > peak {
				peak = ms.HeapAlloc
			}
			select {
			case <-stop:
				return
			case <-time.After(50 * time.Millisecond):
			}
		}
	}()
	return func() uint64 { close(stop); <-done; return peak }
}

func pageShas(ps []volimg.PageRef) []string {
	out := make([]string, len(ps))
	for i, p := range ps {
		out[i] = p.Sha.String()
	}
	return out
}

func inoShas(ps []volimg.InoPageRef) []string {
	out := make([]string, len(ps))
	for i, p := range ps {
		out[i] = p.Sha.String()
	}
	return out
}
