package volgw

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/minio/minio-go/v7"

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
	// BaseSide, when the CP sends it, says whether Base is a side commit of
	// the same sub_path mount (already re-rooted) or a full-volume commit.
	BaseSide *bool           `json:"baseSide,omitempty"`
	Author   json.RawMessage `json:"author,omitempty"`
	// KeepBoth is the volume's drive mode: a file this job and a newer
	// commit both changed is kept twice instead of overwritten.
	KeepBoth bool `json:"keepBoth,omitempty"`
	// Given (drive mode) is the head the job's mount last synced to: the
	// versions the sync gave it, which its next commit's base does not hold
	// yet. A SQLite database a reader checkpointed is compared with it too.
	Given *volimg.CommitRef `json:"given,omitempty"`
	// Removed (drive mode) are the copies the side commit says its mount
	// removed before indexing them (vold RemovedCopy, from the commit's
	// stats): see volimg.PlanOpts.Removed.
	Removed []RemovedCopyJSON `json:"removed,omitempty"`
	// ForeignRemoved (drive mode) are the removals in the side commit that
	// are not its mount's own (from the commit's stats): see
	// volimg.ForeignRemoved.
	ForeignRemoved []string `json:"foreignRemoved,omitempty"`
	// OwnCommits are the side's mount's other commits whose versions the
	// side holds as its own: a commit the mount resubmitted after its merge
	// job failed is a copy of an earlier commit's image under a new id, and
	// its entries keep the vids of the commits that wrote them.
	OwnCommits []string `json:"ownCommits,omitempty"`
	// ResubmitOf is the side commit a resubmitted side carries (its
	// stats.resubmit_of), sent when it is unmerged: the job fails unless it
	// is one of OwnCommits, so a resubmission is never judged without it.
	ResubmitOf string `json:"resubmitOf,omitempty"`
}

// ownVids are the vids of a job's OwnCommits.
func ownVids(job MergeJob) [][16]byte {
	var out [][16]byte
	for _, id := range job.OwnCommits {
		if v := volimg.VidOf(id); v != ([16]byte{}) {
			out = append(out, v)
		}
	}
	return out
}

// errNoOwnVersions: a side commit none of whose changes carries a version
// of its own (its vid, or one of its OwnCommits'), while it writes versions
// it would drop as copies. That is a mount's commit under another id (a
// resubmission the control plane named no original for), not a commit of
// copies: merged, every file of it was dropped and the job still reported
// done, so it fails instead and its side commit stays whole in history.
var errNoOwnVersions = errors.New("volgw: the side commit carries none of its own versions")

// RemovedCopyJSON is a MergeJob.Removed entry on the wire.
type RemovedCopyJSON struct {
	Path string `json:"path"`
	Vid  string `json:"vid"`
}

// removedCopies parses a job's Removed, dropping any entry that does not
// parse (the list is guest-influenced: paths come from the guest's tree).
func removedCopies(in []RemovedCopyJSON) []volimg.RemovedCopy {
	var out []volimg.RemovedCopy
	for _, r := range in {
		vid, err := volimg.ParseULID(r.Vid)
		if err != nil {
			continue
		}
		p, err := volimg.CleanPath(r.Path)
		if err != nil || p != r.Path {
			continue
		}
		out = append(out, volimg.RemovedCopy{Path: p, Vid: vid})
	}
	return out
}

func foreignRemoved(job MergeJob) volimg.ForeignRemoved {
	f := make(volimg.ForeignRemoved, len(job.ForeignRemoved))
	for _, p := range job.ForeignRemoved {
		f[p] = true
	}
	return f
}

// MergeReq is the volume.gateway.merge payload.
type MergeReq struct {
	CommandID   string           `json:"commandId,omitempty"`
	VolumeID    string           `json:"volumeId"`
	OrgID       string           `json:"orgId"`
	Head        volimg.CommitRef `json:"head"`
	NewCommitID string           `json:"newCommitId"`
	Jobs        []MergeJob       `json:"jobs"`
	// AllowUnchanged: the CP takes a batch that changes nothing as
	// Unchanged (head stays), so the gateway writes no commit for it.
	AllowUnchanged bool `json:"allowUnchanged,omitempty"`
	// AllowPartial: the CP takes a hand-off naming only the batch's first
	// jobs and puts the rest back in the FIFO. A batch that would run past
	// its deadline then lands what it applied instead of losing all of it.
	AllowPartial bool `json:"allowPartial,omitempty"`
	// Lease, when set, is the run's deadline, renewed while the merge makes
	// progress (lease.go); ctx then carries no deadline of its own.
	Lease *MergeLease `json:"-"`
}

// mergeApplyShare is the share of a merge's deadline its applies may use
// when the CP takes a partial hand-off: past it no further job is started,
// and the rest is left for publishing what was applied.
var mergeApplyShare = 0.5

// JobResult is one job's report.
type JobResult struct {
	JobID            string          `json:"jobId"`
	Overwritten      []volimg.Report `json:"overwritten"`
	Skipped          []volimg.Report `json:"skipped"`
	OverwrittenCount int             `json:"overwrittenCount"`
	SkippedCount     int             `json:"skippedCount"`
	// ForeignSkipped is how many of the side's writes were not applied as
	// copies of another commit's version (a drive sync's, or what a base the
	// control plane clamped holds from head).
	ForeignSkipped int `json:"foreignSkipped,omitempty"`
	// actions is how many steps the job's plan took on head.
	actions int
	// overKeys and skipKeys: volimg.Plan's OverwrittenKeys and SkippedKeys.
	overKeys, skipKeys []string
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
	// Unchanged: no job changed head (a drive mount's side commit that held
	// only what its sync gave it). The refs are head's, no commit was
	// written, and head stays where it is.
	Unchanged bool `json:"unchanged,omitempty"`
}

// MergeCompleteResp is the CP's answer.
type MergeCompleteResp struct {
	HeadCommitID string `json:"headCommitId"`
	Seq          int64  `json:"seq"`
}

// Merge folds 1..64 side commits into head, in order, as one merged commit
// (contract 8.3), then reports it to the CP. It is idempotent on
// NewCommitID: a rerun redoes the same work into the same commit dir.
func (g *Gateway) Merge(ctx context.Context, r MergeReq) (_ *MergeComplete, err error) {
	if len(r.Jobs) == 0 || len(r.Jobs) > MaxMergeJobs {
		return nil, badRequest("1 to 64 jobs")
	}
	if r.NewCommitID == "" {
		return nil, badRequest("newCommitId is required")
	}
	// The deadline the batch's partial hand-off is cut against: the one the
	// control plane sent, whether or not the run is renewed past it.
	cutBy, _ := ctx.Deadline()
	if r.Lease != nil {
		var stop func()
		ctx, _, stop = runLease(ctx, r.Lease, g.cfg.Logf, "merge "+r.VolumeID+" "+r.NewCommitID)
		defer stop()
		cutBy = r.Lease.Until
		lctx := ctx
		defer func() { err = leaseErr(lctx, err) }()
	}
	// The deadline runs while the merge waits for the volume: one that ends
	// there is retried, never started with no time left.
	unlock, err := g.lockCtx(ctx, r.VolumeID, "merge", 0)
	if err != nil {
		return nil, err
	}
	defer unlock()
	start := time.Now()
	s, err := g.open(ctx, r.OrgID, r.VolumeID, r.Head, r.NewCommitID)
	if err != nil {
		// The head is no job's bytes: a store or DNS outage here must come
		// back as one (retryable), or the CP charges a lone job for it and
		// parks it after a few minutes of outage.
		return nil, batchFailed(err)
	}
	defer s.abort()
	defer func() {
		if err != nil {
			// What the run got through before it failed: the [perf] line is
			// otherwise written only by a merge that publishes.
			g.cfg.Logf("[perf] volgw %s %s failed%s applied=%d/%d total=%dms: %v", r.VolumeID, r.NewCommitID, s.steps.b,
				s.applied, s.planned, time.Since(s.started).Milliseconds(), err)
		}
	}()
	// A side commit's apply copies up as many blocks as it writes into, and
	// its inputs never change: over the scratch budget, it failed the same
	// way on every retry. Past the budget the copied-up blocks are stored
	// early instead (they are uploaded at publish anyway).
	s.img.SpillToStore()
	// The apply reads head blocks one at a time, each a store round trip
	// when cold: the directories and inode tables it walks, the blocks its
	// small files land in. A volume's merges keep touching the same ones,
	// so the blocks the last merge read are read ahead, all at once, while
	// the jobs load.
	if v, ok := g.mergeReads.Load(r.VolumeID); ok {
		s.img.Warm(v.([]int64), 32)
	}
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
	// A sampled check walks whole images (indexcheck.go): under
	// IndexCheckEnforce it gates the merge, so it runs here; otherwise it is
	// an audit of what the merge published, run after it and off its path.
	sampled := g.sampleIndexCheck(r, s.baseIdx)
	if s.checkIndex = sampled && g.cfg.IndexCheckEnforce; s.checkIndex {
		if err := g.checkSides(ctx, s, r.Jobs, subs, ins); err != nil {
			return nil, err
		}
	}
	// A drive mount's consecutive jobs apply once, folded (fold.go).
	units := g.foldJobs(ctx, s.baseIdx, r.Jobs, subs, ins)
	s.steps.mark("load")
	given := map[string]*givenCommit{}
	results := make([]JobResult, len(r.Jobs))
	applied := make([]bool, len(r.Jobs))
	folded, deferred, applies := 0, 0, 0
	var cutAt time.Time
	if !cutBy.IsZero() && r.AllowPartial {
		cutAt = start.Add(time.Duration(float64(cutBy.Sub(start)) * mergeApplyShare))
	}
	for u := range units {
		un := &units[u]
		// Past its share of the deadline the batch stops at a job boundary
		// and publishes what it has: the rest go back to the FIFO. Run to
		// the deadline, every try redid the whole batch and failed again.
		if u > 0 && !cutAt.IsZero() && time.Now().After(cutAt) {
			for _, rest := range units[u:] {
				deferred += len(rest.jobs)
			}
			g.cfg.Logf("[volgw] merge %s %s: past %.0f%% of its deadline after %d of %d applies; landing them, %d job(s) back to the queue",
				r.VolumeID, r.NewCommitID, mergeApplyShare*100, u, len(units), deferred)
			break
		}
		// A folded apply's failure is blamed on its first job: the CP's
		// retries split the batch until that job merges alone, unfolded.
		if un.in.err != nil {
			return nil, jobFailed(un.job.JobID, un.in.err)
		}
		// The side blocks this apply and the next one read are read ahead
		// while this one applies; an apply's are dropped once it is done.
		for k := u; k <= u+1 && k < len(units); k++ {
			if units[k].in.err == nil {
				units[k].in.side.Warm(units[k].in.sideReads, 32)
			}
		}
		res, err := g.mergeJobSafe(ctx, s, view, un.job, un.sub, un.in, given)
		if err != nil {
			return nil, jobFailed(un.job.JobID, err)
		}
		applies++
		for _, j := range un.jobs {
			applied[j] = true
		}
		if un.in.fold == nil {
			results[un.jobs[0]] = *res
		} else {
			folded += len(un.jobs)
			for k, jr := range un.split(res, r.Jobs) {
				results[un.jobs[k]] = jr
			}
		}
		un.in = jobInput{}
	}
	out.Jobs = results[:0:0]
	for i, ok := range applied {
		if ok {
			out.Jobs = append(out.Jobs, results[i])
		}
	}
	g.mergeReads.Store(r.VolumeID, s.img.Reads())
	if r.AllowUnchanged && noActions(out.Jobs) {
		// Moving head for nothing would send every other drive mount a sync,
		// each of which commits and merges again.
		out.Unchanged = true
		out.ImageSha, out.IndexSha, out.SizeBytes = r.Head.ImageSha, r.Head.IndexSha, r.Head.SizeBytes
		out.Stats = map[string]any{"jobs": len(out.Jobs), "applies": applies, "folded": folded, "duration_ms": time.Since(start).Milliseconds(), "unchanged": true}
		if deferred > 0 {
			out.Stats["deferred_jobs"] = deferred
		}
		if g.cfg.CP != nil {
			if _, err := g.cfg.CP.CompleteMerge(ctx, *out); err != nil {
				return nil, batchFailed(fmt.Errorf("volgw: merge complete: %w", err))
			}
		}
		return out, nil
	}
	co, err := s.finish(volimg.CommitDir(r.OrgID, r.VolumeID, r.NewCommitID), true)
	if err != nil {
		return nil, batchFailed(err)
	}
	out.ImageSha, out.IndexSha, out.SizeBytes = co.Commit.ImageSha, co.Commit.IndexSha, co.Commit.SizeBytes
	out.LogicalBytes, out.FileCount = co.LogicalBytes, co.FileCount
	out.Stats = co.Stats
	out.Stats["jobs"] = len(out.Jobs)
	if deferred > 0 {
		out.Stats["deferred_jobs"] = deferred
	}
	out.Stats["applies"], out.Stats["folded"] = applies, folded
	if s.checkIndex {
		out.Stats["index_checked"] = true
		if s.diverged > 0 {
			out.Stats["index_diverged"] = s.diverged
		}
	}
	if n := s.img.Spilled.Load(); n > 0 {
		out.Stats["spilled_blocks"] = n
	}
	if n := foreignSkipped(out.Jobs); n > 0 {
		out.Stats["foreign_skipped"] = n
	}
	out.Stats["duration_ms"] = time.Since(start).Milliseconds()
	if g.cfg.CP != nil {
		if _, err := g.cfg.CP.CompleteMerge(ctx, *out); err != nil {
			return nil, batchFailed(fmt.Errorf("volgw: merge complete: %w", err))
		}
	}
	if sampled && !s.checkIndex {
		g.auditMerge(r, subs, applied, out)
	}
	return out, nil
}

func foreignSkipped(jobs []JobResult) int {
	n := 0
	for _, j := range jobs {
		n += j.ForeignSkipped
	}
	return n
}

// leaseErr is a leased run's failure as its lease's end made it: a run the
// lease ended fails with that cause (a deadline the control plane retries
// with more time), whatever call noticed it first. A context cancelled with
// a cause reports context.Canceled, and that alone did not say "deadline".
func leaseErr(ctx context.Context, err error) error {
	if err == nil || ctx.Err() == nil {
		return err
	}
	cause := context.Cause(ctx)
	if cause == nil || errors.Is(err, cause) || errors.Is(err, context.DeadlineExceeded) || !errors.Is(cause, context.DeadlineExceeded) {
		return err
	}
	msg := err.Error()
	var ae *Error
	if errors.As(err, &ae) {
		msg = ae.Msg
	}
	if !strings.Contains(msg, cause.Error()) {
		msg += ": " + cause.Error()
	}
	return batchFailed(&causedErr{msg: msg, cause: cause})
}

// causedErr reads as msg and unwraps to cause.
type causedErr struct {
	msg   string
	cause error
}

func (e *causedErr) Error() string { return e.msg }
func (e *causedErr) Unwrap() error { return e.cause }

// jobFailed blames one job of a batch, so the CP retries (and, if it keeps
// failing, parks) that job alone instead of the whole batch. An error that
// says nothing about the job's own bytes (the store or the network) blames
// no one and is marked retryable.
func jobFailed(jobID string, err error) error {
	if transientErr(err) {
		return batchFailed(fmt.Errorf("volgw: merge job %s: %w", jobID, err))
	}
	extra := map[string]any{"failedJobId": jobID, "retryable": false}
	if volimg.Refused(err) {
		// The side carries what the merge cannot read right: charged to
		// its job (parked after its failures), never retried as an outage.
		return ext4Refused(fmt.Errorf("merge job %s: %w", jobID, err), extra)
	}
	if errors.Is(err, syscall.ENOSPC) || errors.Is(err, volimg.ErrScratchFull) {
		extra["reason"] = "no_space"
	}
	if errors.Is(err, errNoOwnVersions) {
		extra["reason"] = "no_own_versions"
	}
	return apiErr(500, "merge_job_failed", fmt.Sprintf("merge job %s: %v", jobID, err), extra)
}

// batchFailed is a failure of the batch as a whole.
func batchFailed(err error) error {
	var ae *Error
	if errors.As(err, &ae) {
		return err
	}
	if transientErr(err) {
		extra := map[string]any{"retryable": true}
		// The control plane grows the next try's deadline, and parks a lone
		// job that runs past the largest one.
		if errors.Is(err, context.DeadlineExceeded) {
			extra["reason"] = "deadline"
		}
		return apiErr(503, "unavailable", err.Error(), extra)
	}
	return err
}

// transientErr reports an infrastructure failure: a cancelled or timed-out
// call, the network, or the object store refusing or failing a request.
func transientErr(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return true
	}
	// An error from the image itself (pt-volfs: a name taken, a checksum)
	// is the job's, however it is wrapped. A bare errno satisfies net.Error,
	// so without this every one of them read as an outage: never charged,
	// the job at fault held the volume's FIFO forever.
	var ve *volimg.VolfsError
	if errors.As(err, &ve) {
		return false
	}
	var ne net.Error
	if errors.As(err, &ne) {
		if errno, ok := ne.(syscall.Errno); ok {
			return networkErrno(errno)
		}
		return true
	}
	var me minio.ErrorResponse
	if errors.As(err, &me) {
		switch me.Code {
		case "SlowDown", "RequestTimeout", "InternalError", "ServiceUnavailable", "RequestTimeTooSkewed":
			return true
		}
		return me.StatusCode >= 500 || me.StatusCode == 429
	}
	return false
}

// networkErrno reports an errno that means the network or a peer went away.
func networkErrno(e syscall.Errno) bool {
	switch e {
	case syscall.ECONNREFUSED, syscall.ECONNRESET, syscall.ECONNABORTED, syscall.ETIMEDOUT,
		syscall.EHOSTUNREACH, syscall.ENETUNREACH, syscall.ENETDOWN, syscall.EPIPE:
		return true
	}
	return false
}

// logPanic records a panic caught in gateway work, with its stack.
func logPanic(where string, err error) {
	var pe *volimg.PanicError
	if errors.As(err, &pe) {
		log.Printf("[volgw] %s: %v\n%s", where, pe.Value, pe.Stack)
	}
}

// jobInput is what one merge job needs before it touches the head.
type jobInput struct {
	b, m    *volimg.Index
	bImg    imageAt // where the content b's entries describe lives
	sideMap *volimg.ImageMap
	side    *volimg.Layered
	// guard is the side image's ext4 guard: its puts are checked per inode.
	guard *volimg.Ext4Guard
	// sideReads are the side blocks the apply is going to read.
	sideReads []int64
	changes   []volimg.Change
	// foreign are the paths of the removals that are not the mount's own;
	// changes is without them.
	foreign map[string]bool
	err     error
	// fold, when set, makes this the folded input of a chain of jobs.
	fold *foldInput
}

// imageAt names an image by its directory and, when known, its sha.
type imageAt struct{ dir, sha string }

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
			// The inputs are parsed from guest-derived images and indexes,
			// on a goroutine outside every recover: a bug they trip fails
			// this job (blamed, not retried as an outage), never the agent.
			var err error
			defer func() {
				if err != nil {
					logPanic("merge load "+jobs[i].JobID, err)
					ins[i] = jobInput{err: err}
				}
			}()
			defer volimg.Catch(&err)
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
	go func() {
		defer wg.Done()
		defer volimg.Catch(&bErr)
		in.b, in.bImg, bErr = g.jobBaseIndex(ctx, s, job, sub)
	}()
	go func() {
		defer wg.Done()
		defer volimg.Catch(&mErr)
		in.m, mErr = volimg.LoadIndex(ctx, st, s.org, s.vol, job.Side)
	}()
	go func() {
		defer wg.Done()
		defer volimg.Catch(&iErr)
		in.sideMap, iErr = volimg.LoadImage(ctx, st, s.org, s.vol, job.Side)
	}()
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
	// The head is checked when the merge opens it read-write (StartVolfs);
	// the side is only read, and a side the files path cannot read right
	// (a small file kept in its inode reads as zeros, a renamed case as a
	// delete) must not be merged into it.
	guard, err := volimg.ImageGuard(ctx, st, s.org, in.sideMap)
	if err != nil {
		in.err = fmt.Errorf("side image: %w", err)
		return in
	}
	if err := volimg.FilesRefusal(guard.Features()); err != nil {
		in.err = fmt.Errorf("side image: %w", err)
		return in
	}
	in.guard = guard
	if err := volimg.PrefetchDiff(ctx, in.b, in.m); err != nil {
		in.err = err
		return in
	}
	if in.changes, in.err = volimg.Diff(ctx, in.b, in.m); in.err == nil {
		in.changes, in.foreign = foreignRemoved(job).Split(in.changes)
		in.side = volimg.NewLayered(ctx, st, s.org, in.sideMap, 1)
		in.sideReads = sideReads(in)
	}
	return in
}

// sideReads lists the side blocks the apply is going to read: the partial
// blocks at the edges of each written file's extents (a whole aligned block
// is shared by sha and never read). The apply otherwise reads them one file
// at a time. Read ahead (Layered.Warm), they cost one wave per job; a
// failure there is left for the apply to report.
func sideReads(in jobInput) []int64 {
	r := newEdgeReads(in.sideMap)
	for _, c := range in.changes {
		r.add(c.M)
	}
	return r.out
}

// edgeReads collects, in order and once each, the stored blocks of an image
// that writing files out of it reads: the partial blocks at the edges of
// each file's extents. A whole aligned block is shared by sha, never read.
type edgeReads struct {
	m    *volimg.ImageMap
	seen map[int64]bool
	out  []int64
}

func newEdgeReads(m *volimg.ImageMap) *edgeReads {
	return &edgeReads{m: m, seen: map[int64]bool{}}
}

func (r *edgeReads) block(off uint64) {
	i := int64(off / volimg.BlockSize)
	if sha, _ := r.m.BlockSHA(i); !sha.IsZero() && !r.seen[i] {
		r.seen[i] = true
		r.out = append(r.out, i)
	}
}

// add lists the blocks writing e reads (none unless e is a file).
func (r *edgeReads) add(e *volimg.Entry) {
	if e == nil || e.Type != volimg.TypeFile {
		return
	}
	for _, x := range e.Extents {
		if x.Len == 0 {
			continue
		}
		if x.ImageOff%volimg.BlockSize != 0 || x.Len < volimg.BlockSize {
			r.block(x.ImageOff)
		}
		if end := x.ImageOff + x.Len; end%volimg.BlockSize != 0 && end/volimg.BlockSize != x.ImageOff/volimg.BlockSize {
			r.block(end - 1)
		}
	}
}

// entryReads is edgeReads over a list of entries written in that order.
func entryReads(entries []volimg.Entry, m *volimg.ImageMap) []int64 {
	r := newEdgeReads(m)
	for i := range entries {
		r.add(&entries[i])
	}
	return r.out
}

// applyReadPar and applyReadWindow bound an apply's side read-ahead: reads
// in flight, and blocks read ahead and not read yet (1 MiB each).
const (
	applyReadPar    = 32
	applyReadWindow = 256
)

// applyReads lists the side blocks a plan's puts read, in apply order: the
// partial blocks at the edges of each written file's extents (sideReads).
func applyReads(plan *volimg.Plan, sideMap *volimg.ImageMap) []int64 {
	r := newEdgeReads(sideMap)
	for _, a := range plan.Actions {
		if a.Kind == volimg.ActPut {
			r.add(a.Entry)
		}
	}
	return r.out
}

// mergeJobSafe is mergeJob with a bug it trips (the side image is guest
// written) turned into that job's failure, never the host-agent's crash.
func (g *Gateway) mergeJobSafe(ctx context.Context, s *session, view *volimg.HeadView, job MergeJob, sub string, in jobInput, given map[string]*givenCommit) (res *JobResult, err error) {
	defer func() {
		if p := recover(); p != nil {
			res, err = nil, fmt.Errorf("volgw: panic: %v", p)
			logPanic("merge apply "+job.JobID, &volimg.PanicError{Value: p, Stack: debug.Stack()})
		}
	}()
	return g.mergeJob(ctx, s, view, job, sub, in, given)
}

// givenCommit is a job's Given head, loaded once per batch (img on demand).
type givenCommit struct {
	idx *volimg.Index
	img *volimg.Layered
}

// lazyTree is a volimg.Tree loaded on its first lookup.
type lazyTree func() (volimg.Tree, error)

func (t lazyTree) Lookup(ctx context.Context, p string) (*volimg.Entry, bool, error) {
	tr, err := t()
	if err != nil {
		return nil, false, err
	}
	return tr.Lookup(ctx, p)
}

func (t lazyTree) Children(ctx context.Context, dir, after string, limit int) ([]volimg.Entry, error) {
	tr, err := t()
	if err != nil {
		return nil, err
	}
	return tr.Children(ctx, dir, after, limit)
}

func (g *Gateway) mergeJob(ctx context.Context, s *session, view *volimg.HeadView, job MergeJob, sub string, in jobInput, given map[string]*givenCommit) (*JobResult, error) {
	st := g.cfg.Store
	var b volimg.Tree = in.b
	if in.fold != nil {
		b = foldBase{in.fold}
	}
	b = volimg.Without(b, in.foreign)
	m, sideMap, side, guard := in.m, in.sideMap, in.side, in.guard
	// The images B's entries live in, loaded on first use (one, unless the
	// job is folded: then a copy's base is a later job's).
	bases := map[string]*volimg.Layered{}
	baseOf := func(e *volimg.Entry) (*volimg.Layered, error) {
		at := in.imageOf(e)
		if l := bases[at.dir]; l != nil {
			return l, nil
		}
		bm, err := volimg.LoadImageAt(volimg.WithVolume(ctx, s.vol), st, s.org, at.dir, at.sha)
		if err != nil {
			return nil, fmt.Errorf("base image: %w", err)
		}
		l := volimg.NewLayered(ctx, st, s.org, bm, 1)
		bases[at.dir] = l
		return l, nil
	}
	if job.Given != nil && ownCommit(job, in, job.Given.CommitID) {
		// The mount's "last synced" commit is one of the side commits this
		// apply merges: what it holds is the mount's own writes, not a
		// sync's copies of head. Compared with it, every link, directory and
		// SQLite database the mount made there read as a copy and was
		// dropped.
		job.Given = nil
	}
	// The head the mount last synced to, loaded once per batch: its index
	// on first use, its image only for a SQLite comparison.
	loadGiven := func() (*givenCommit, error) {
		if gc := given[job.Given.CommitID]; gc != nil {
			return gc, nil
		}
		idx, err := volimg.LoadIndex(ctx, st, s.org, s.vol, *job.Given)
		if err != nil {
			return nil, fmt.Errorf("given index: %w", err)
		}
		gc := &givenCommit{idx: idx}
		given[job.Given.CommitID] = gc
		return gc, nil
	}
	var givenTree volimg.Tree
	if job.KeepBoth && job.Given != nil {
		givenTree = lazyTree(func() (volimg.Tree, error) {
			gc, err := loadGiven()
			if err != nil {
				return nil, err
			}
			return gc.idx, nil
		})
	}
	// The images B's members of a database live in.
	baseImgs := func(be volimg.SQLiteEntries) (func(*volimg.Entry) *volimg.Layered, error) {
		imgs := map[*volimg.Entry]*volimg.Layered{}
		for _, e := range []*volimg.Entry{be.DB, be.WAL, be.Journal} {
			if e != nil && e.Type == volimg.TypeFile {
				l, err := baseOf(e)
				if err != nil {
					return nil, err
				}
				imgs[e] = l
			}
		}
		return func(e *volimg.Entry) *volimg.Layered { return imgs[e] }, nil
	}
	// The version of a database the mount's last sync gave it, from that head.
	givenSQLite := func(ctx context.Context, path string) (volimg.SQLiteEntries, *givenCommit, error) {
		ge := volimg.SQLiteEntries{Path: path}
		gc, err := loadGiven()
		if err != nil {
			return ge, nil, err
		}
		if gc.img == nil {
			gm, err := volimg.LoadImage(ctx, st, s.org, s.vol, *job.Given)
			if err != nil {
				return ge, nil, fmt.Errorf("given image: %w", err)
			}
			gc.img = volimg.NewLayered(ctx, st, s.org, gm, 1)
		}
		mem := volimg.SQLiteMembers(volimg.Join(sub, path))
		for i, dst := range []**volimg.Entry{&ge.DB, &ge.WAL, &ge.Journal} {
			e, ok, err := gc.idx.Lookup(ctx, mem[i])
			if err != nil {
				return ge, nil, err
			}
			if ok {
				*dst = e
			}
		}
		return ge, gc, nil
	}
	sameSQLite := func(ctx context.Context, be, me volimg.SQLiteEntries) (bool, error) {
		bImg, err := baseImgs(be)
		if err != nil {
			return false, err
		}
		if same, err := sqliteSame(bImg, oneImage(side), be, me); err != nil || same || job.Given == nil {
			return same, err
		}
		ge, gc, err := givenSQLite(ctx, me.Path)
		if err != nil {
			return false, err
		}
		return sqliteSame(oneImage(gc.img), oneImage(side), ge, me)
	}
	// A size, or a file that is no database or is not read by its extents,
	// keeps it from being known. A read that fails says nothing about the
	// files: the job fails with it, as in the other comparisons. Taken for "no
	// commit" it would lose the transaction.
	sqliteCommit := func(ctx context.Context, be, me volimg.SQLiteEntries) (bool, error) {
		shown, err := func() (bool, error) {
			bImg, err := baseImgs(be)
			if err != nil {
				return false, err
			}
			if undoes, err := sqliteUndoes(bImg, be); err != nil || !undoes || job.Given == nil {
				return undoes, err
			}
			ge, gc, err := givenSQLite(ctx, me.Path)
			if err != nil {
				return false, err
			}
			return sqliteDiffers(oneImage(gc.img), oneImage(side), ge, me)
		}()
		if errors.Is(err, errSQLiteTooLarge) || errors.Is(err, volimg.ErrNotSQLite) || volimg.Refused(err) {
			g.cfg.Logf("[volgw] merge job %s: the journal of %s is gone, and it is not known whether that was a commit: %v", job.JobID, me.Path, err)
			return false, volimg.ErrSQLiteUnknown
		}
		return shown, err
	}
	// Head's version is read where the batch has it now (as sameBytes does);
	// a member that is not there as a file of that size reads as changed.
	sameSQLiteHead := func(ctx context.Context, be, he volimg.SQLiteEntries) (bool, error) {
		bImg, err := baseImgs(be)
		if err != nil {
			return false, err
		}
		live := volimg.SQLiteEntries{Path: he.Path}
		for _, x := range []struct {
			e   *volimg.Entry
			dst **volimg.Entry
		}{{he.DB, &live.DB}, {he.WAL, &live.WAL}, {he.Journal, &live.Journal}} {
			if x.e == nil {
				continue
			}
			e, err := s.fs.Stat(x.e.Path)
			if err != nil || e.Type != volimg.TypeFile || e.Size != x.e.Size {
				return false, nil
			}
			*x.dst = e
		}
		return sqliteSame(bImg, oneImage(s.img), be, live)
	}
	// Head's version is read where the batch has it now: an earlier job
	// of the batch may have written it, in the session's own image. Its
	// clean blocks carry their shas, so a version an earlier job shared
	// in compares with this job's by sha, not by a read.
	// A version the guard refuses (kept inside its inode, encrypted) is
	// never taken as the same: it is not read by its extents here, and
	// its put is refused (putFromSide).
	file := func(r volimg.FileRef) (*volimg.ImageFile, error) {
		if r.Side {
			if err := guard.Content(r.E); err != nil {
				return nil, err
			}
			return &volimg.ImageFile{Img: side, BlockSHA: sideMap.BlockSHA, Entry: r.E}, nil
		}
		e, err := s.fs.Stat(r.E.Path)
		if err != nil || e.Type != volimg.TypeFile || e.Size != r.E.Size {
			return nil, err
		}
		if err := volimg.LayeredGuard(s.img).Content(e); err != nil {
			return nil, err
		}
		return s.imageSource(e), nil
	}
	sameBytes := func(ctx context.Context, a, b volimg.FileRef) (bool, error) {
		fa, err := file(a)
		if err != nil || fa == nil {
			return false, nil
		}
		fb, err := file(b)
		if err != nil || fb == nil {
			return false, nil
		}
		return volimg.SameFileBytes(fa, fb, maxSameBytesRead)
	}
	isLog := func(ctx context.Context, r volimg.FileRef) (bool, error) {
		f, err := file(r)
		if err != nil || f == nil {
			return true, nil // it goes by its name
		}
		return volimg.IsSQLiteLog(f)
	}
	var sameBytesOpt func(context.Context, volimg.FileRef, volimg.FileRef) (bool, error)
	var removed []volimg.RemovedCopy
	if job.KeepBoth {
		sameBytesOpt = sameBytes
		removed = removedCopies(job.Removed)
	}
	opts := volimg.PlanOpts{
		SideVid: volimg.VidOf(job.Side.CommitID), BaseVid: volimg.VidOf(job.Base.CommitID), OwnVids: ownVids(job),
		KeepBoth: job.KeepBoth, SameSQLite: sameSQLite, SameSQLiteHead: sameSQLiteHead, SameBytes: sameBytesOpt, IsLog: isLog, Given: givenTree, Removed: removed}
	if in.fold != nil {
		opts.SideVids, opts.Removed = in.fold.vids, in.fold.removed
	}
	opts.SQLiteCommit = sqliteCommit
	plan, err := volimg.PlanJobOpts(ctx, view, b, m, in.changes, sub, opts)
	if err != nil {
		return nil, err
	}
	if err := checkOwnVersions(job, sub, in, plan); err != nil {
		return nil, err
	}
	blockSHA := func(i int64) (volimg.SHA, bool) {
		sha, _ := sideMap.BlockSHA(i)
		return sha, true // a hole shares as a hole
	}
	// Every side block the apply reads, in the order it reads them, read
	// ahead in a bounded window: a side whose new files sit in more blocks
	// than Warm takes was otherwise read one block per file, a store round
	// trip each, and a busy drive's batch ran for many minutes.
	defer side.WarmStream(applyReads(plan, sideMap), applyReadPar, applyReadWindow)()
	s.planned += len(plan.Actions)
	for i, a := range plan.Actions {
		// A run its deadline ended stops here, saying how far it got, not
		// at its next pt-volfs call ("helper stopped by the host").
		if ctx.Err() != nil {
			return nil, fmt.Errorf("apply stopped before %s, after %d of %d actions: %w", a.Path, i, len(plan.Actions), context.Cause(ctx))
		}
		switch a.Kind {
		case volimg.ActRemove:
			if err := s.fs.Remove(a.Path, true); err != nil && !errors.Is(err, syscall.ENOENT) {
				return nil, fmt.Errorf("remove %s: %w", a.Path, err)
			}
			s.removed[a.Path] = true
			s.touch(a.Path, s.vid())
			s.keepParent(a.Path)
		case volimg.ActMove:
			if err := s.fs.Rename(a.Path, a.Dst); err != nil {
				return nil, fmt.Errorf("move %s: %w", a.Path, err)
			}
			s.removed[a.Path] = true
			s.touch(a.Path, s.vid())
			s.touch(a.Dst, a.Entry.Vid)
			s.keepParent(a.Path)
			s.keepParent(a.Dst)
		case volimg.ActPut:
			if err := s.putFromSide(a.Path, a.Entry, side, blockSHA, guard); err != nil {
				return nil, fmt.Errorf("put %s: %w", a.Path, err)
			}
			s.touch(a.Path, a.Entry.Vid)
			delete(s.keepVids, a.Path)
			s.keepParent(a.Path)
		}
		s.applied++
		// An applied action is progress: a run of small files whose blocks
		// are warm makes no storage request for many of them.
		volimg.Progressed(ctx)
	}
	return &JobResult{JobID: job.JobID, actions: len(plan.Actions), Overwritten: nonNil(plan.Overwritten), Skipped: nonNil(plan.Skipped),
		OverwrittenCount: plan.OverwrittenCount, SkippedCount: plan.SkippedCount, ForeignSkipped: plan.ForeignCount,
		overKeys: plan.OverwrittenKeys, skipKeys: plan.SkippedKeys}, nil
}

// checkOwnVersions is the merge's check that what it applies is the side
// commit's change: a side with writes it drops as copies of other versions
// and not one write of its own (no entry with its vid or an OwnCommits vid)
// fails the job (errNoOwnVersions). A mount's commit stamps its own vid on
// every entry it changed, the directory a deletion was made in included, so
// only a copy of a commit made under another id looks so. Deletions do not
// excuse it: a resubmission whose files all read as copies still applies
// its deletions, and was merged done with nothing else.
//
// In drive mode a commit can legitimately hold nothing but copies and
// removed copies (a sub_path mount's, one carrying removed copies, a fold),
// so those are not judged on it. A resubmission is judged whatever its
// shape: the control plane names its origin (ResubmitOf), and the job fails
// unless that origin's versions are taken as its own.
func checkOwnVersions(job MergeJob, sub string, in jobInput, plan *volimg.Plan) error {
	if job.ResubmitOf != "" && !slices.Contains(job.OwnCommits, job.ResubmitOf) {
		return fmt.Errorf("%w: side commit %s resubmits %s, which is not among its own commits; not merged, so none of it is dropped",
			errNoOwnVersions, job.Side.CommitID, job.ResubmitOf)
	}
	if plan.ForeignCount == 0 || plan.OwnCount > 0 {
		return nil
	}
	if job.KeepBoth && (sub != "" || len(job.Removed) > 0 || in.fold != nil) {
		return nil
	}
	return fmt.Errorf("%w: side commit %s writes %d version(s) of other commits and none of its own; not merged, so none of them is dropped",
		errNoOwnVersions, job.Side.CommitID, plan.ForeignCount)
}

// ownCommit reports whether id is the side commit of the job, one of its
// OwnCommits, or the side commit of any job of the chain it folds.
func ownCommit(job MergeJob, in jobInput, id string) bool {
	if id == job.Side.CommitID {
		return true
	}
	for _, x := range job.OwnCommits {
		if x == id {
			return true
		}
	}
	if in.fold != nil {
		v := volimg.VidOf(id)
		for _, x := range in.fold.vids {
			if x == v {
				return true
			}
		}
	}
	return false
}

// jobBaseIndex is B of contract 8.1. For a sub_path job B must be re-rooted
// at the job's subPath:
//   - a base named with its SubPath is the derived image the mount opened;
//   - a base the CP marks as a side commit of the mount is re-rooted already;
//   - a full-volume base loads its derived index, and when that derived
//     image is gone (evicted, or never cached) B is re-derived from the full
//     index. Using the full index as B would make every path of the side
//     commit a write and every delete a no-op: the mount's deletes would be
//     lost and its unchanged files would overwrite other writers' edits.
//
// Without the CP's word (an older CP), a base with no derived image is told
// apart by its content: a full-volume commit holds subPath (the CP creates
// the chain before the mount's first derivation), and a side commit of the
// mount shares most of its entries (same path, vid and inode) with the side
// commit being merged, where a full-volume index matches one only by chance.
//
// It also says where the content B's entries describe lives: the derived
// image for a derived index, the base's own image otherwise (a re-rooted
// index keeps the full image's extents).
func (g *Gateway) jobBaseIndex(ctx context.Context, s *session, job MergeJob, sub string) (*volimg.Index, imageAt, error) {
	st := g.cfg.Store
	own := imageAt{volimg.RefDir(s.org, s.vol, job.Base), job.Base.ImageSha}
	if sub == "" || job.Base.SubPath != "" || (job.BaseSide != nil && *job.BaseSide) {
		x, err := volimg.LoadIndex(ctx, st, s.org, s.vol, job.Base)
		return x, own, err
	}
	dir := volimg.SubDir(s.org, s.vol, job.Base.CommitID, sub)
	if x, err := volimg.LoadIndexAt(ctx, st, s.org, dir, ""); err == nil {
		return x, imageAt{dir: dir}, nil
	} else if !errors.Is(err, volimg.ErrNotFound) {
		return nil, own, err
	}
	plain, err := volimg.LoadIndex(ctx, st, s.org, s.vol, job.Base)
	if err != nil {
		return nil, own, err
	}
	if job.BaseSide == nil {
		// Only a CP that predates baseSide gets here; the heuristic can
		// misread a subtree holding a nested dir named like subPath.
		log.Printf("[volgw] merge job %s: no baseSide from the control plane; telling base %s apart by content", job.JobID, job.Base.CommitID)
		side, err := g.looksLikeSideBase(ctx, s, job, sub, plain)
		if err != nil {
			return nil, own, err
		}
		if side {
			return plain, own, nil
		}
	}
	x, err := rerootIndex(ctx, st, s.org, plain, sub)
	return x, own, err
}

// maxSQLiteCompare bounds the bytes one SQLite comparison reads. A bigger
// database a mount changed is taken as written (last write wins decides it).
// A var for the tests that lower it.
var maxSQLiteCompare int64 = 256 << 20

// errSQLiteTooLarge: a comparison read maxSQLiteCompare bytes and has no answer.
var errSQLiteTooLarge = errors.New("volgw: too large to compare")

// maxSameBytesRead caps what a merge reads of each of two versions to tell
// them apart: the blocks both store are compared by sha first, and only the
// rest counts. Past it the versions are taken as different and both are
// kept. A var for the tests that lower it.
var maxSameBytesRead int64 = 64 << 20

// oneImage is an image every entry of a side lives in.
func oneImage(l *volimg.Layered) func(*volimg.Entry) *volimg.Layered {
	return func(*volimg.Entry) *volimg.Layered { return l }
}

// sqliteSame compares a job's version of a SQLite database with its base's
// (volimg.SQLiteSame), reading each entry from the image imgOf names.
func sqliteSame(base, side func(*volimg.Entry) *volimg.Layered, b, m volimg.SQLiteEntries) (bool, error) {
	r := sqliteReader{}
	bf, mf := r.files(base, b), r.files(side, m)
	if r.refused != nil {
		return false, r.refused
	}
	if r.total > maxSQLiteCompare {
		return false, nil
	}
	return volimg.SQLiteSame(bf, mf)
}

// sqliteUndoes and sqliteDiffers say yes only when they have seen it, and an
// error is "not known". A difference is mostly in the first pages, so they stop
// at what they read (maxSQLiteCompare), not at how large the database is.

// sqliteUndoes reports whether a version's journal is in use and undoes
// something in its database (volimg.SQLiteUndoes).
func sqliteUndoes(imgOf func(*volimg.Entry) *volimg.Layered, e volimg.SQLiteEntries) (bool, error) {
	r := sqliteReader{left: new(maxSQLiteCompare)}
	f := r.files(imgOf, e)
	if r.refused != nil {
		return false, r.refused
	}
	return volimg.SQLiteUndoes(f.DB, f.Journal)
}

// sqliteDiffers reports whether two versions of a database hold different
// committed content. (The first may not be there.)
func sqliteDiffers(aImg, bImg func(*volimg.Entry) *volimg.Layered, a, b volimg.SQLiteEntries) (bool, error) {
	if a.DB == nil {
		return true, nil
	}
	r := sqliteReader{left: new(maxSQLiteCompare)}
	af, bf := r.files(aImg, a), r.files(bImg, b)
	if r.refused != nil {
		return false, r.refused
	}
	same, err := volimg.SQLiteCompare(af, bf)
	return err == nil && !same, err
}

// sqliteReader opens versions of a database for a comparison.
type sqliteReader struct {
	guards  map[*volimg.Layered]*volimg.Ext4Guard
	total   int64  // the size of all files opened
	refused error  // the first file that may not be read
	left    *int64 // what may still be read; nil: no limit
}

// files opens one version, each entry from the image imgOf names.
func (r *sqliteReader) files(imgOf func(*volimg.Entry) *volimg.Layered, e volimg.SQLiteEntries) volimg.SQLiteFiles {
	caches := map[*volimg.Layered]*cachedImage{}
	f := func(x *volimg.Entry) volimg.SQLiteFile {
		if x == nil || x.Type != volimg.TypeFile {
			return nil
		}
		img := imgOf(x)
		// Read by its extents, from the base, the side or the head: a
		// file kept inside its inode, or encrypted, is refused.
		g := r.guards[img]
		if g == nil {
			if r.guards == nil {
				r.guards = map[*volimg.Layered]*volimg.Ext4Guard{}
			}
			g = volimg.LayeredGuard(img)
			r.guards[img] = g
		}
		if err := g.Content(x); err != nil && r.refused == nil {
			r.refused = guardRefusal(err, x)
		}
		c := caches[img]
		if c == nil {
			c = &cachedImage{img: img, blocks: map[int64][]byte{}, left: r.left}
			caches[img] = c
		}
		r.total += int64(x.Size)
		return &volimg.ImageFile{Img: c, Entry: x}
	}
	return volimg.SQLiteFiles{DB: f(e.DB), WAL: f(e.WAL), Journal: f(e.Journal)}
}

// cachedImage reads an image through the last few whole blocks it read: a
// database comparison reads a block's pages one at a time.
type cachedImage struct {
	img    *volimg.Layered
	blocks map[int64][]byte
	order  []int64
	left   *int64 // see sqliteReader
}

func (c *cachedImage) ReadAt(p []byte, off int64) (int, error) {
	n := 0
	for n < len(p) {
		i, bo := (off+int64(n))/volimg.BlockSize, (off+int64(n))%volimg.BlockSize
		b, ok := c.blocks[i]
		if !ok {
			if c.left != nil {
				if *c.left -= volimg.BlockSize; *c.left < 0 {
					return n, errSQLiteTooLarge
				}
			}
			b = make([]byte, volimg.BlockSize)
			if _, err := c.img.ReadAt(b, i*volimg.BlockSize); err != nil {
				return n, err
			}
			c.blocks[i] = b
			if c.order = append(c.order, i); len(c.order) > 16 {
				delete(c.blocks, c.order[0])
				c.order = c.order[1:]
			}
		}
		n += copy(p[n:], b[bo:])
	}
	return n, nil
}

// looksLikeSideBase decides, from content, whether a base with no derived
// image is a re-rooted side commit of the job's own mount.
func (g *Gateway) looksLikeSideBase(ctx context.Context, s *session, job MergeJob, sub string, plain *volimg.Index) (bool, error) {
	e, ok, err := plain.Lookup(ctx, sub)
	if err != nil {
		return false, err
	}
	if !ok || e.Type != volimg.TypeDir {
		return true, nil // a full-volume base always holds the subdir
	}
	m, err := volimg.LoadIndex(ctx, g.cfg.Store, s.org, s.vol, job.Side)
	if err != nil {
		return false, err
	}
	const sample = 4096
	checked, matched := 0, 0
	it := m.Seek(ctx, "")
	for x := it.Next(); x != nil && checked < sample; x = it.Next() {
		if x.Path == "" {
			continue
		}
		checked++
		b, ok, err := plain.Lookup(ctx, x.Path)
		if err != nil {
			return false, err
		}
		if ok && b.Vid == x.Vid && b.Ino == x.Ino && b.Type == x.Type {
			matched++
		}
	}
	if err := it.Err(); err != nil {
		return false, err
	}
	return matched > 0 && matched*2 > checked, nil
}

// rerootIndex builds the index of the subtree at sub of x, re-rooted (the
// same entries a derived image's index holds, vids kept), and stores its
// pages so the merge can read it like any other index.
func rerootIndex(ctx context.Context, st volimg.BlockStore, org string, x *volimg.Index, sub string) (*volimg.Index, error) {
	var ops []volimg.EntryOp
	err := x.Walk(ctx, sub, func(e *volimg.Entry) bool {
		cp := *e
		cp.Path = trimSub(e.Path, sub)
		ops = append(ops, volimg.EntryOp{Entry: &cp})
		return true
	})
	if err != nil {
		return nil, err
	}
	return volimg.WriteIndex(ctx, st, org, nil, ops)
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
func (s *session) putFromSide(p string, e *volimg.Entry, side *volimg.Layered, blockSHA func(int64) (volimg.SHA, bool), guard *volimg.Ext4Guard) error {
	// Copied by its extents: a file the side keeps inside its inode, or as
	// ciphertext, would arrive as zeros or garbage.
	if err := guardRefusal(guard.Content(e), e); err != nil {
		return err
	}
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

// noActions reports whether no job of a batch changed head.
func noActions(jobs []JobResult) bool {
	for _, j := range jobs {
		if j.actions > 0 {
			return false
		}
	}
	return true
}
