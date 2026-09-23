package volgw

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	for _, job := range r.Jobs {
		sub, err := volimg.CleanPath(job.SubPath)
		if err != nil {
			return nil, badRequest("bad subPath")
		}
		res, err := g.mergeJob(ctx, s, view, job, sub)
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

func (g *Gateway) mergeJob(ctx context.Context, s *session, view *volimg.HeadView, job MergeJob, sub string) (*JobResult, error) {
	st := g.cfg.Store
	b, err := g.jobBaseIndex(ctx, s, job, sub)
	if err != nil {
		return nil, fmt.Errorf("base index: %w", err)
	}
	m, err := volimg.LoadIndex(ctx, st, s.org, s.vol, job.Side)
	if err != nil {
		return nil, fmt.Errorf("side index: %w", err)
	}
	sideMap, err := volimg.LoadImage(ctx, st, s.org, s.vol, job.Side)
	if err != nil {
		return nil, fmt.Errorf("side image: %w", err)
	}
	changes, err := volimg.Diff(ctx, b, m)
	if err != nil {
		return nil, err
	}
	plan, err := volimg.PlanJob(ctx, view, b, m, changes, sub)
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
