//go:build linux

package vold

import (
	"context"
	"log"
	"time"
)

// FormatChunked is the volume format of chunked block storage
// (volimg.FormatChunked, Policy.Format).
const FormatChunked = 2

// ErrFormatBusy: SetFormat found no commit boundary in its wait.
var ErrFormatBusy = &CodedError{Code: "format_busy", Msg: "the mount had a commit in flight or an epoch waiting to commit", Retryable: true}

// setFormatWait bounds how long SetFormat waits for a commit boundary.
var setFormatWait = 30 * time.Second

// SetFormat moves an open read/write mount of a format 1 volume to format 2
// after the control plane flipped the volume (vol/convert.ts): its next
// commit stores the changed blocks as recipes, as a mount opened on the
// flipped volume would. What it committed before stays whole, which a
// format 2 volume reads (its recipe lookup misses, the whole block is found).
//
// Only between commits: with no commit in flight (commitMu) and no frozen
// epoch waiting for one, so every commit is wholly one format. The format is
// in state.json before it returns, so a daemon restart keeps it. Asking
// again is a no-op. A read-only mount (it commits nothing), a root disk
// (whose format 2 policy differs in more than the format: it changes with
// its next mount) and a host that cannot write chunks are left as they are.
func (m *Mount) SetFormat(ctx context.Context, format int) (int, error) {
	if format != FormatChunked {
		return 0, &CodedError{Code: "bad_format", Msg: "a mount can only be moved to format 2"}
	}
	st := m.snapshotState()
	switch {
	case st.Policy.Format >= format || st.ReadOnly:
		return st.Policy.Format, nil
	case st.MountPath == "/":
		return st.Policy.Format, &CodedError{Code: "root_disk", Msg: "a root disk changes format with its next mount"}
	case m.d.cfg.Chunks == nil:
		return st.Policy.Format, &CodedError{Code: "no_chunk_writer", Msg: "this host cannot write format 2 commits"}
	}
	deadline := time.Now().Add(setFormatWait)
	for {
		if m.closed.Load() {
			return 0, ErrClosed
		}
		if m.commitMu.TryLock() {
			ls := m.acquire()
			idle := len(ls.frozen) == 0
			m.release(ls)
			if idle {
				break
			}
			m.commitMu.Unlock()
		}
		if time.Now().After(deadline) {
			return st.Policy.Format, ErrFormatBusy
		}
		select {
		case <-ctx.Done():
			return st.Policy.Format, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
	defer m.commitMu.Unlock()
	m.stMu.Lock()
	defer m.stMu.Unlock()
	was := m.st.Policy
	// What the control plane sends a format 2 data mount besides its format
	// (mounts.ts mountPolicy): no write-behind, which stores whole blocks
	// ahead of the commit.
	m.st.Policy.Format, m.st.Policy.WriteBehind = format, false
	if err := m.saveStateLocked(); err != nil {
		m.st.Policy = was
		return was.Format, err
	}
	if act := m.ls.Load().active; act != nil {
		act.unsure.Store(true) // write-behind may have stored its blocks whole
	}
	log.Printf("[vold] %s format %d -> %d (from its next commit)", m.key(), max(was.Format, 1), format)
	return format, nil
}

// writeChunked stores a format 2 commit's changed blocks through the chunk
// writer. A changed block that composed back to its base's sha is already
// stored (its base reaches it, recipe or whole), and a hole needs nothing.
// A retry reuses the chunks earlier tries stored, which the epoch's chunk
// journal keeps (chunkjournal.go), and the writer claims each one's pack
// again before it reuses it: after a restart, the journal's packs are
// claimed ahead of the plan, in parallel.
func (m *Mount) writeChunked(ctx context.Context, e *epoch, base, next *ImageMap, dirty []int64, files []FileExtents, reported func(wait func() int)) (ChunkedResult, error) {
	blocks := map[int64]Sha{}
	bases := map[int64]Sha{}
	for _, blk := range dirty {
		sha := next.At(blk)
		if sha.IsZero() || sha == base.At(blk) {
			continue
		}
		blocks[blk] = sha
		bases[blk] = base.At(blk)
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
	res, err := m.d.cfg.Chunks.WriteChunked(m.d.format(ctx, FormatChunked), ChunkedReq{
		DenseRecipes: m.st.Policy.DenseRecipes,
		Org:          m.org(), VolumeID: m.st.VolumeID, CommitID: e.commitID,
		Image:  view{ls: pin, br: commitReader{m}},
		Dirty:  func(u int64) bool { return e.bm.state(u) != unitNone || e.rp().Has(u) },
		Blocks: blocks, Base: bases, Files: files,
		Known: j.known, OnStored: j.add, Prefetch: prefetch, Reported: reported,
	})
	// The planner reads the epoch's files from its own goroutines, whose
	// recover hands back the fault as an error: it fences the mount here.
	m.notePanicErr("chunk plan", err)
	if err == nil && res.Recipes > 0 {
		// The recipes are stored: bundle them for the readers of next.
		changed := make([]int64, 0, len(blocks))
		for blk := range blocks {
			changed = append(changed, blk)
		}
		m.d.bundleCommit(m.org(), m.key(), next, changed)
	}
	return res, err
}
