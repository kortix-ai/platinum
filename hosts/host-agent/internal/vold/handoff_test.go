//go:build linux

package vold

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The checkpoint handoff: a commit names the blocks it wrote, and a fresh
// mount of it, on a host that has never read the volume, fetches them in
// parallel as it opens, so the guest's first read of the just-written data
// is served from L1 instead of block by block from the store.
func TestFreshMountPrefetchesTheBlocksItsCommitWrote(t *testing.T) {
	const n, wrote = 64, 40
	ctx := context.Background()
	w, _, objs := newFastMount(t, n*BlockSize, true)
	data := map[int64][]byte{}
	for i := range wrote {
		blk := int64(10 + i)
		b := bytes.Repeat([]byte{byte(i), 0xC3, byte(i >> 3)}, BlockSize/3+1)[:BlockSize]
		data[blk] = b
		if err := w.writeAt(ctx, b, blk*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	res, err := w.commitEpoch(ctx, takeEpoch(t, w))
	if err != nil {
		t.Fatal(err)
	}
	w.trace.wg.Wait()
	ref := *res.Ref

	// Another host: its own L1 and data dir, the same store and objects.
	const lat = 20 * time.Millisecond
	st := newLatStore(lat, 64)
	st.m = w.d.cfg.Store.(*memStore).m
	r := newTestMount(t, n*BlockSize)
	r.d.cfg.Store, r.d.cfg.Objects, r.d.cfg.Lane = st, objs, volimg.WithLane
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(r.d.cfg.DataDir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
		ents, _ := os.ReadDir(filepath.Join(w.d.cfg.DataDir, sub))
		for _, de := range ents {
			b, _ := os.ReadFile(filepath.Join(w.d.cfg.DataDir, sub, de.Name()))
			_ = os.WriteFile(filepath.Join(r.d.cfg.DataDir, sub, de.Name()), b, 0o600)
		}
	}
	r.st.VolumeID, r.st.MountedCommit, r.st.BaseRef, r.st.BaseCommitID = w.st.VolumeID, ref, ref, ref.CommitID
	base := w.ls.Load().base.Clone()
	r.ls.Store(&layerSet{active: r.ls.Load().active, base: base})
	t.Cleanup(func() {
		r.closeTrace()
		r.trace.wg.Wait()
	})
	t0 := time.Now()
	r.startBootTrace()
	waitTrace(t, "the written blocks in L1", func() bool {
		for blk := range data {
			if !r.d.l1.Has("org", base.Blocks[blk].String()) {
				return false
			}
		}
		return true
	})
	// One at a time they would take wrote x lat.
	if el := time.Since(t0); el > wrote*lat/4 {
		t.Fatalf("prefetch took %s: not parallel", el)
	}
	for blk, want := range data {
		if got := readBlockOf(t, r, blk); !bytes.Equal(got, want[8192:8192+4096]) {
			t.Fatalf("block %d reads wrong bytes", blk)
		}
	}
	if c := r.coldReads.Load(); c != 0 {
		t.Fatalf("%d cold reads of the written blocks, want 0", c)
	}
	if g := st.gets.Load(); g != wrote {
		t.Fatalf("%d store reads, want %d (one per written block)", g, wrote)
	}
}

// A mount's commits name what the mount wrote, newest commit first; one
// that writes nothing carries the list it opened with.
func TestCommitRecentBlocksFollowTheLineage(t *testing.T) {
	ctx := context.Background()
	m, _, objs := newFastMount(t, 16*BlockSize, true)
	m.trace.inheritedRecent = []int64{9, 2}
	commit := func(blks ...int64) []int64 {
		t.Helper()
		for _, b := range blks {
			if err := m.writeAt(ctx, bytes.Repeat([]byte{byte(b) + 1}, 4096), b*BlockSize); err != nil {
				t.Fatal(err)
			}
		}
		res, err := m.commitEpoch(ctx, takeEpoch(t, m))
		if err != nil {
			t.Fatal(err)
		}
		m.trace.wg.Wait()
		raw, err := objs.get(res.CommitID + "/" + traceFile)
		if err != nil {
			t.Fatalf("commit %s has no trace: %v", res.CommitID, err)
		}
		doc, err := decodeTrace(raw)
		if err != nil {
			t.Fatal(err)
		}
		return doc.Recent
	}
	if got := commit(5, 3); !slices.Equal(got, []int64{3, 5}) {
		t.Fatalf("first commit's recent %v", got)
	}
	if got := commit(7, 5); !slices.Equal(got, []int64{5, 7, 3}) {
		t.Fatalf("second commit's recent %v", got)
	}
}

// A commit's first block PUT does not wait for its last block to be
// composed: the upload of a large commit overlaps its compose.
func TestCommitUploadStartsBeforeComposeEnds(t *testing.T) {
	const n = 256
	ctx := context.Background()
	m, _, _ := newFastMount(t, n*BlockSize, true)
	m.d.cfg.Parallelism = 1
	st := &firstPutStore{memStore: memStore{m: map[string][]byte{}}, l1: m.d.l1}
	m.d.cfg.Store = st
	for i := range n {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{byte(i), byte(i >> 8), 7}, BlockSize/3+1)[:BlockSize], int64(i)*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if st.atFirst >= n*BlockSize {
		t.Fatalf("the first PUT came after all %d blocks were composed", n)
	}
}

type firstPutStore struct {
	memStore
	l1      *L1
	once    sync.Once
	atFirst int64
}

func (s *firstPutStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	s.once.Do(func() { s.atFirst = s.l1.Bytes() })
	return s.memStore.Put(ctx, org, raw)
}
