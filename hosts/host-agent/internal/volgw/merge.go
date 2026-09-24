package volgw

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// MaxMergeJobs is the group-commit batch cap (contract 14).
const MaxMergeJobs = 64

// MergeJob is one side commit to fold into head (contract 8.3 payload).
type MergeJob struct {
	JobID string           `json:"jobId"`
	Side  volimg.CommitRef `json:"side"`
	// Base is what the side commit was computed against. For a sub_path
	// mount whose base is a full-volume commit, Base.SubPath must be set so
	// the derived (re-rooted) index is used; a base that is itself a side
	// commit of that mount is already re-rooted and has no SubPath.
	Base    volimg.CommitRef `json:"base"`
	SubPath string           `json:"subPath"`
	Author  json.RawMessage  `json:"author,omitempty"`
}

// MergeReq is the volume.gateway.merge payload.
type MergeReq struct {
	CommandID   string           `json:"commandId,omitempty"`
	VolumeID    string           `json:"volumeId"`
	OrgID       string           `json:"orgId"`
	Head        volimg.CommitRef `json:"head"`
	NewCommitID string           `json:"newCommitId"`
	Jobs        []MergeJob       `json:"jobs"`
}

// JobResult is one job's report.
type JobResult struct {
	JobID            string          `json:"jobId"`
	Overwritten      []volimg.Report `json:"overwritten"`
	Skipped          []volimg.Report `json:"skipped"`
	OverwrittenCount int             `json:"overwrittenCount"`
	SkippedCount     int             `json:"skippedCount"`
}

// MergeComplete is the /vol/merges/complete body and the command result.
type MergeComplete struct {
	CommandID    string         `json:"commandId"`
	VolumeID     string         `json:"volumeId"`
	HeadCommitID string         `json:"headCommitId"`
	CommitID     string         `json:"commitId"`
	ImageSha     string         `json:"imageSha"`
	IndexSha     string         `json:"indexSha"`
	SizeBytes    int64          `json:"sizeBytes"`
	LogicalBytes int64          `json:"logicalBytes"`
	FileCount    int64          `json:"fileCount"`
	Jobs         []JobResult    `json:"jobs"`
	Stats        map[string]any `json:"stats"`
}

// MergeCompleteResp is the CP's answer.
type MergeCompleteResp struct {
	HeadCommitID string `json:"headCommitId"`
	Seq          int64  `json:"seq"`
}

// Merge folds 1..64 side commits into head, in order, as one merged commit
// (contract 8.3), then reports it to the CP. It is idempotent on
// NewCommitID: a rerun redoes the same work into the same commit dir.
func (g *Gateway) Merge(ctx context.Context, r MergeReq) (*MergeComplete, error) {
	if len(r.Jobs) == 0 || len(r.Jobs) > MaxMergeJobs {
		return nil, badRequest("1 to 64 jobs")
	}
	if r.NewCommitID == "" {
		return nil, badRequest("newCommitId is required")
	}
	unlock := g.lock(r.VolumeID)
	defer unlock()
	start := time.Now()
	s, err := g.open(ctx, r.OrgID, r.VolumeID, r.Head, r.NewCommitID)
	if err != nil {
		return nil, err
	}
	defer s.abort()
	view := volimg.NewHeadView(s.baseIdx)
	out := &MergeComplete{CommandID: r.CommandID, VolumeID: r.VolumeID, HeadCommitID: r.Head.CommitID, CommitID: r.NewCommitID}
	subs := make([]string, len(r.Jobs))
	for i, job := range r.Jobs {
		sub, err := volimg.CleanPath(job.SubPath)
		if err != nil {
			return nil, badRequest("bad subPath")
		}
		subs[i] = sub
	}
	// Each job's inputs (B, M, the side image and Δ) depend on nothing but
	// the job, so they load for the whole batch at once; only the apply,
	// which reads the head as earlier jobs left it, runs in FIFO order.
	ins := g.loadJobs(ctx, s, r.Jobs, subs)
	s.steps.mark("load")
	for i, job := range r.Jobs {
		if ins[i].err != nil {
			return nil, fmt.Errorf("volgw: merge job %s: %w", job.JobID, ins[i].err)
		}
		res, err := g.mergeJob(ctx, s, view, job, subs[i], ins[i])
		if err != nil {
			return nil, fmt.Errorf("volgw: merge job %s: %w", job.JobID, err)
		}
		out.Jobs = append(out.Jobs, *res)
	}
	co, err := s.finish(volimg.CommitDir(r.OrgID, r.VolumeID, r.NewCommitID), true)
	if err != nil {
		return nil, err
	}
	out.ImageSha, out.IndexSha, out.SizeBytes = co.Commit.ImageSha, co.Commit.IndexSha, co.Commit.SizeBytes
	out.LogicalBytes, out.FileCount = co.LogicalBytes, co.FileCount
	out.Stats = co.Stats
	out.Stats["jobs"] = len(r.Jobs)
	out.Stats["duration_ms"] = time.Since(start).Milliseconds()
	if g.cfg.CP != nil {
		if _, err := g.cfg.CP.CompleteMerge(ctx, *out); err != nil {
			return nil, fmt.Errorf("volgw: merge complete: %w", err)
		}
	}
	return out, nil
}

// jobInput is what one merge job needs before it touches the head.
type jobInput struct {
	b, m    *volimg.Index
	sideMap *volimg.ImageMap
	changes []volimg.Change
	err     error
}

// loadJobs loads every job's inputs concurrently: its base and side indexes
// and side image in parallel, then the index pages the diff reads.
func (g *Gateway) loadJobs(ctx context.Context, s *session, jobs []MergeJob, subs []string) []jobInput {
	ins := make([]jobInput, len(jobs))
	sem := make(chan struct{}, 16)
	var wg sync.WaitGroup
	for i := range jobs {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer func() { <-sem; wg.Done() }()
			ins[i] = g.loadJob(ctx, s, jobs[i], subs[i])
		}()
	}
	wg.Wait()
	return ins
}

func (g *Gateway) loadJob(ctx context.Context, s *session, job MergeJob, sub string) jobInput {
	st := g.cfg.Store
	var in jobInput
	var bErr, mErr, iErr error
	var wg sync.WaitGroup
	wg.Add(3)
	go func() { defer wg.Done(); in.b, bErr = g.jobBaseIndex(ctx, s, job, sub) }()
	go func() { defer wg.Done(); in.m, mErr = volimg.LoadIndex(ctx, st, s.org, s.vol, job.Side) }()
	go func() { defer wg.Done(); in.sideMap, iErr = volimg.LoadImage(ctx, st, s.org, s.vol, job.Side) }()
	wg.Wait()
	switch {
	case bErr != nil:
		in.err = fmt.Errorf("base index: %w", bErr)
	case mErr != nil:
		in.err = fmt.Errorf("side index: %w", mErr)
	case iErr != nil:
		in.err = fmt.Errorf("side image: %w", iErr)
	}
	if in.err != nil {
		return in
	}
	if err := volimg.PrefetchDiff(ctx, in.b, in.m); err != nil {
		in.err = err
		return in
	}
	if in.changes, in.err = volimg.Diff(ctx, in.b, in.m); in.err == nil {
		g.prefetchSideBlocks(ctx, s.org, in)
	}
	return in
}

// maxPrefetchBlocks bounds the side blocks one job warms ahead of its apply.
const maxPrefetchBlocks = 64

// prefetchSideBlocks warms the side blocks the apply is going to read: the
// partial blocks at the edges of each written file's extents (a whole
// aligned block is shared by sha and never read). The apply otherwise reads
// them one file at a time. A failure here is left for the apply to report.
func (g *Gateway) prefetchSideBlocks(ctx context.Context, org string, in jobInput) {
	seen := map[volimg.SHA]bool{}
	var shas []volimg.SHA
	add := func(off uint64) {
		sha, _ := in.sideMap.BlockSHA(int64(off / volimg.BlockSize))
		if !sha.IsZero() && !seen[sha] && len(shas) < maxPrefetchBlocks {
			seen[sha] = true
			shas = append(shas, sha)
		}
	}
	for _, c := range in.changes {
		if c.M == nil || c.M.Type != volimg.TypeFile {
			continue
		}
		for _, x := range c.M.Extents {
			if x.Len == 0 {
				continue
			}
			if x.ImageOff%volimg.BlockSize != 0 || x.Len < volimg.BlockSize {
				add(x.ImageOff)
			}
			if end := x.ImageOff + x.Len; end%volimg.BlockSize != 0 && end/volimg.BlockSize != x.ImageOff/volimg.BlockSize {
				add(end - 1)
			}
		}
	}
	var wg sync.WaitGroup
	for _, sha := range shas {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = g.cfg.Store.Get(ctx, org, sha.String())
		}()
	}
	wg.Wait()
}

func (g *Gateway) mergeJob(ctx context.Context, s *session, view *volimg.HeadView, job MergeJob, sub string, in jobInput) (*JobResult, error) {
	st := g.cfg.Store
	b, m, sideMap := in.b, in.m, in.sideMap
	plan, err := volimg.PlanJob(ctx, view, b, m, in.changes, sub)
	if err != nil {
		return nil, err
	}
	side := volimg.NewLayered(ctx, st, s.org, sideMap, 1)
	blockSHA := func(i int64) (volimg.SHA, bool) {
		sha, _ := sideMap.BlockSHA(i)
		return sha, true // a hole shares as a hole
	}
	for _, a := range plan.Actions {
		switch a.Kind {
		case volimg.ActRemove:
			if err := s.fs.Remove(a.Path, true); err != nil && !errors.Is(err, syscall.ENOENT) {
				return nil, fmt.Errorf("remove %s: %w", a.Path, err)
			}
			s.removed[a.Path] = true
			s.touch(a.Path, s.vid())
			s.keepParent(a.Path)
		case volimg.ActPut:
			if err := s.putFromSide(a.Path, a.Entry, side, blockSHA); err != nil {
				return nil, fmt.Errorf("put %s: %w", a.Path, err)
			}
			s.touch(a.Path, a.Entry.Vid)
			delete(s.keepVids, a.Path)
			s.keepParent(a.Path)
		}
	}
	return &JobResult{JobID: job.JobID, Overwritten: nonNil(plan.Overwritten), Skipped: nonNil(plan.Skipped),
		OverwrittenCount: plan.OverwrittenCount, SkippedCount: plan.SkippedCount}, nil
}

// jobBaseIndex is B of contract 8.1. For a sub_path job B must be re-rooted.
// A base named with its SubPath loads the derived index. A base without one
// is either the full-volume commit the mount started from (whose derived
// image exists, since the mount served it) or a previous side commit of the
// same mount (already re-rooted, with no derived image of its own).
func (g *Gateway) jobBaseIndex(ctx context.Context, s *session, job MergeJob, sub string) (*volimg.Index, error) {
	st := g.cfg.Store
	if sub != "" && job.Base.SubPath == "" {
		dir := volimg.SubDir(s.org, s.vol, job.Base.CommitID, sub)
		if x, err := volimg.LoadIndexAt(ctx, st, s.org, dir, ""); err == nil {
			return x, nil
		} else if !errors.Is(err, volimg.ErrNotFound) {
			return nil, err
		}
	}
	return volimg.LoadIndex(ctx, st, s.org, s.vol, job.Base)
}

func nonNil(r []volimg.Report) []volimg.Report {
	if r == nil {
		return []volimg.Report{}
	}
	return r
}

// keepParent re-reads p's parent at finish (its size may change) without
// giving it a new vid: a merge never changes a dir's own metadata unless the
// plan says so.
func (s *session) keepParent(p string) {
	if p == "" {
		return
	}
	parent := volimg.ParentOf(p)
	if _, ok := s.vids[parent]; ok {
		return
	}
	s.vids[parent] = [16]byte{}
	s.keepVids[parent] = true
}

// putFromSide writes one entry of the side commit into the scratch head.
func (s *session) putFromSide(p string, e *volimg.Entry, side *volimg.Layered, blockSHA func(int64) (volimg.SHA, bool)) error {
	cur, err := s.fs.Stat(p)
	if err != nil && !errors.Is(err, syscall.ENOENT) {
		return err
	}
	exists := err == nil
	if e.Type == volimg.TypeDir {
		if exists && cur.Type != volimg.TypeDir {
			if err := s.fs.Remove(p, true); err != nil {
				return err
			}
		}
		_, err := volimg.PutEntry(s.fs, p, e)
		return err
	}
	if exists {
		if err := s.fs.Remove(p, true); err != nil {
			return err
		}
		if cur.Type == volimg.TypeDir {
			s.removed[p] = true
		}
	}
	if e.Type != volimg.TypeFile {
		_, err := volimg.PutEntry(s.fs, p, e)
		return err
	}
	src := &volimg.ImageFile{Img: side, Entry: e, BlockSHA: blockSHA}
	if _, err := volimg.WriteFile(s.fs, s.img, p, volimg.AttrsOf(e), src, &s.ws); err != nil {
		return err
	}
	if len(e.Xattrs) > 0 {
		if _, err := s.fs.SetAttr(p, volimg.AttrsOf(e), true, e.Xattrs); err != nil {
			return err
		}
	}
	return nil
}
