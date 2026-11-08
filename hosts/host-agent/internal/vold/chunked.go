//go:build linux

package vold

import (
	"context"
	"fmt"
	"log"
)

// FormatChunked is the volume format of chunked block storage
// (volimg.FormatChunked, Policy.Format).
const FormatChunked = 2

// SetFormat moves a live format 1 mount to format 2 once the control plane
// has flipped its volume (vol/convert.ts): the next commit writes its changed
// blocks as recipes. It waits for the commit in flight, if any, so no try
// changes format half way; the guest is never paused for it. What a format 2
// mount is told besides its format comes with it: denseRecipes, and no
// write-behind (whole blocks stored ahead of the commit). Persisted in
// state.json, so a daemon restart keeps it. Idempotent; it never lowers a
// format, and format 3 (packed) needs an open of its own.
func (m *Mount) SetFormat(ctx context.Context, format int, denseRecipes bool) (int, error) {
	if format != FormatChunked {
		return 0, fmt.Errorf("vold: format %d cannot be set on a live mount", format)
	}
	if m.st.ReadOnly {
		return 0, ErrReadOnly
	}
	if m.d.cfg.Chunks == nil {
		return 0, fmt.Errorf("vold: this host has no chunk store")
	}
	release := m.yieldRetries()
	err := m.lockCommit(ctx)
	release()
	if err != nil {
		return 0, err
	}
	defer m.commitMu.Unlock()
	if m.closed.Load() || m.reopened.Load() {
		return 0, ErrClosed
	}
	m.stMu.Lock()
	defer m.stMu.Unlock()
	was := m.st.Policy
	if was.Format >= format {
		return was.Format, nil
	}
	m.st.Policy.Format, m.st.Policy.DenseRecipes, m.st.Policy.WriteBehind = format, denseRecipes, false
	if err := m.saveStateLocked(); err != nil {
		m.st.Policy = was
		return 0, err
	}
	log.Printf("[vold] %s format %d -> %d (live)", m.key(), was.Format, format)
	return format, nil
}

// writeChunked stores a format 2 commit's changed blocks through the chunk
// writer. A changed block that composed back to its base's sha is already
// stored (its base reaches it, recipe or whole), and a hole needs nothing.
// A retry reuses the chunks earlier tries stored, which the epoch's chunk
// journal keeps (chunkjournal.go), and the writer claims each one's pack
// again before it reuses it: after a restart, the journal's packs are
// claimed ahead of the plan, in parallel.
func (m *Mount) writeChunked(ctx context.Context, e *epoch, base, next *ImageMap, dirty []int64, files []FileExtents, whole bool, reported func(wait func() int)) (ChunkedResult, error) {
	blocks := map[int64]Sha{}
	bases := map[int64]Sha{}
	for _, blk := range dirty {
		sha := next.Blocks[blk]
		if sha.IsZero() || sha == base.Blocks[blk] {
			continue
		}
		blocks[blk] = sha
		bases[blk] = base.Blocks[blk]
	}
	if len(blocks) == 0 {
		return ChunkedResult{}, nil
	}
	j := m.journal(e)
	j.begin()
	defer j.end()
	prefetch, err := j.prefetch()
	if err != nil {
		return ChunkedResult{}, err
	}
	pin := &layerSet{frozen: []*epoch{e}, base: base, commit: true}
	format := FormatChunked
	if whole {
		format = FormatPacked
	}
	res, err := m.d.cfg.Chunks.WriteChunked(m.d.format(ctx, format), ChunkedReq{
		Whole: whole, DenseRecipes: m.st.Policy.DenseRecipes,
		Org: m.org(), VolumeID: m.st.VolumeID, CommitID: e.commitID,
		Image:  view{ls: pin, br: commitReader{m}},
		Dirty:  func(u int64) bool { return e.bm.state(u) != unitNone || e.rp().Has(u) },
		Blocks: blocks, Base: bases, Files: files,
		Known: j.known, OnStored: j.add, Prefetch: prefetch, Reported: reported,
	})
	// The planner reads the epoch's files from its own goroutines, whose
	// recover hands back the fault as an error: it fences the mount here.
	m.notePanicErr("chunk plan", err)
	if err == nil && !whole && res.Recipes > 0 {
		// The recipes are stored: bundle them for the readers of next.
		changed := make([]int64, 0, len(blocks))
		for blk := range blocks {
			changed = append(changed, blk)
		}
		m.d.bundleCommit(m.org(), m.key(), next, changed)
	}
	return res, err
}
