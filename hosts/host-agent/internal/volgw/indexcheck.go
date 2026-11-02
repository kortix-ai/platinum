package volgw

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Index checks. A drive merge trusts each side commit's index for what the
// mount changed, and the head's index for what the next sync sends: a path
// missing from either is a file the merge drops or a sync deletes. One drive
// merge in IndexCheckEvery (chosen by its new commit id) compares each side
// index and the merged index with a full walk of its image.
//
// The check samples and, by default, only reports: a difference is logged
// ("index_diverged") and counted in the merge's stats (index_diverged), and
// the merge publishes exactly as it would have unchecked. A walk that cannot
// run is logged and skipped. It is not a gate because it cannot be one: the
// CP mints a new commit id for every dispatch, so the retry of a refused
// merge is sampled afresh and most likely publishes anyway, and the cost of
// a refusal would be a parked drive, not a saved path. IndexCheckEnforce
// (PT_VOL_INDEX_CHECK_ENFORCE=1) restores the refusal (index_diverged, the
// job blamed) for a host where the signal should park the job.
//
// An index whose own base already differed from its image inherited the
// difference from a commit made before the delta was exact. Failing every
// later merge would stop the volume without repairing it, so that case is
// logged ("inherited") and the merge goes on.

const (
	defaultIndexCheckEvery      = 32
	defaultIndexCheckMaxEntries = 200_000
)

// indexed is what an index holds of a full walk: vold never indexes the
// guest agent's temporary files.
func indexed(p string) bool { return !volimg.IsTransient(p) }

// sampleIndexCheck decides whether this merge checks its indexes.
func (g *Gateway) sampleIndexCheck(r MergeReq, head *volimg.Index) bool {
	every := g.cfg.IndexCheckEvery
	if every < 0 {
		return false
	}
	if every == 0 {
		every = defaultIndexCheckEvery
	}
	max := g.cfg.IndexCheckMaxEntries
	if max <= 0 {
		max = defaultIndexCheckMaxEntries
	}
	drive := false
	for _, j := range r.Jobs {
		drive = drive || j.KeepBoth
	}
	if !drive || head.Root.EntryCount > uint64(max) {
		return false
	}
	h := fnv.New32a()
	h.Write([]byte(r.NewCommitID))
	return h.Sum32()%uint32(every) == 0
}

// diffImage compares idx with a full walk of the image m.
func (g *Gateway) diffImage(ctx context.Context, org string, m *volimg.ImageMap, idx *volimg.Index) error {
	img := volimg.NewLayered(ctx, g.cfg.Store, org, m, 1)
	fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: g.cfg.Helper}, img)
	if err != nil {
		return err
	}
	defer fs.Kill()
	full, err := volimg.FullIndex(ctx, fs, [16]byte{})
	if err != nil {
		return err
	}
	return volimg.DiffFullIndex(ctx, idx, full, indexed)
}

// inherited reports whether the commit at ref, an index was built on,
// already had an index that differs from its image.
func (g *Gateway) inherited(ctx context.Context, org, vol string, ref volimg.CommitRef) (bool, error) {
	m, err := volimg.LoadImage(ctx, g.cfg.Store, org, vol, ref)
	if err != nil {
		return false, err
	}
	idx, err := volimg.LoadIndex(ctx, g.cfg.Store, org, vol, ref)
	if err != nil {
		return false, err
	}
	err = g.diffImage(ctx, org, m, idx)
	if errors.Is(err, volimg.ErrIndexDiverged) {
		return true, nil
	}
	return false, err
}

// indexDiverged is the merge's failure for an index that lost a path,
// under IndexCheckEnforce.
func indexDiverged(what string, err error, jobID string) error {
	extra := map[string]any{"retryable": false}
	if jobID != "" {
		extra["failedJobId"] = jobID
	}
	return apiErr(500, "index_diverged", fmt.Sprintf("%s: %v", what, err), extra)
}

// checkSides compares the index of each drive job's side commit with its
// image. It returns the merge's error, or nil to go on.
func (g *Gateway) checkSides(ctx context.Context, s *session, jobs []MergeJob, subs []string, ins []jobInput) error {
	for i, job := range jobs {
		in := ins[i]
		if !job.KeepBoth || subs[i] != "" || in.err != nil {
			continue
		}
		err := g.diffImage(ctx, s.org, in.sideMap, in.m)
		if err == nil {
			continue
		}
		if !errors.Is(err, volimg.ErrIndexDiverged) {
			if g.cfg.IndexCheckEnforce && transientErr(err) {
				return batchFailed(err)
			}
			// The check could not run (a side image pt-volfs refuses is the
			// apply's to report): it never fails a merge by itself.
			g.cfg.Logf("[volgw] %s index check of job %s skipped: %v", s.vol, job.JobID, err)
			continue
		}
		inh, ierr := g.inherited(ctx, s.org, s.vol, job.Base)
		if ierr != nil && g.cfg.IndexCheckEnforce && transientErr(ierr) {
			return batchFailed(ierr)
		}
		if inh {
			g.cfg.Logf("[volgw] %s index_diverged inherited: job %s side %s: %v", s.vol, job.JobID, job.Side.CommitID, err)
			continue
		}
		g.cfg.Logf("[volgw] %s index_diverged: job %s side %s: %v", s.vol, job.JobID, job.Side.CommitID, err)
		s.diverged++
		if g.cfg.IndexCheckEnforce {
			return indexDiverged("side index of "+job.Side.CommitID, err, job.JobID)
		}
	}
	return nil
}

// checkResult compares the merged index with the full walk taken of its
// image before the helper closed.
func (s *session) checkResult(idx *volimg.Index, full []volimg.EntryOp) error {
	enforce := s.g.cfg.IndexCheckEnforce
	err := volimg.DiffFullIndex(s.ctx, idx, full, indexed)
	if err == nil {
		return nil
	}
	if !errors.Is(err, volimg.ErrIndexDiverged) {
		if enforce {
			return err
		}
		s.g.cfg.Logf("[volgw] %s index check of merge %s skipped: %v", s.vol, s.commitID, err)
		return nil
	}
	inh, ierr := s.g.inherited(s.ctx, s.org, s.vol, s.base)
	if ierr != nil {
		if enforce {
			return ierr
		}
		s.g.cfg.Logf("[volgw] %s index check of merge %s: inherited check skipped: %v", s.vol, s.commitID, ierr)
	}
	if inh {
		s.g.cfg.Logf("[volgw] %s index_diverged inherited: merge %s on head %s: %v", s.vol, s.commitID, s.base.CommitID, err)
		return nil
	}
	s.g.cfg.Logf("[volgw] %s index_diverged: merge %s: %v", s.vol, s.commitID, err)
	s.diverged++
	if enforce {
		return indexDiverged("merged index of "+s.commitID, err, "")
	}
	return nil
}
