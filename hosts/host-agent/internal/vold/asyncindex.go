package vold

// The file index off the save path (ptxp-v2 P1, component A).
//
// WHY. On 2026-10-27 a box's root disk stopped saving for four hours: every
// commit built the file index inline, the index of a 4.2M-file tree hit its
// budget, and the failed index failed the whole save (docs/internal/
// root-disk-unsaved.md). A single-writer mount (a root disk, an exclusive
// work volume) never merges, so nothing about its save needs the index: the
// blocks and image.json are the data. Under Policy.AsyncIndex its commits
// are accepted without one (CommitReq.IndexPending), and this queue builds
// each index afterwards, in commit order, from the committed image, then
// uploads it and reports it (IndexCP.CommitIndexed).
//
// Rules:
//   - A failed index never touches the mount: its saves, stop and start go
//     on. The job retries with a backoff (30 s doubling to 15 min) and alerts
//     vold.index_failed at most once an hour per volume. A built index
//     whose report meets a transient control plane answer resends it in
//     place first (reportIndex), so a 503 neither alerts nor rebuilds it;
//     so does the commit lookup around the build (indexedAlready) on a
//     timeout or a 5xx.
//   - Order per volume: a commit's index is a delta from its parent's, so
//     jobs run oldest first. A job whose parent's index is not known (the
//     parent's own job failed or was folded, or a restart lost the chain)
//     indexes the whole filesystem instead.
//   - A volume more than indexBehindMax jobs behind folds the backlog into
//     its newest commit (the union of their changed extents against the
//     oldest's parent). The folded commits keep no index; the files API
//     answers index_pending for them (the control plane's side).
//   - Jobs persist under <data>/index-jobs, so a daemon restart resumes
//     them; the committed image is read back through the image cache and
//     the block store, never through a mount, so a mount that closed and
//     retired meanwhile changes nothing.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// indexBehindMax: more jobs than this for one volume fold into the newest.
const indexBehindMax = 4

// indexWorkers bounds the index builds the host runs at once (each starts a
// pt-volfs helper and reads its image's changed blocks).
const indexWorkers = 2

// indexJob is one commit accepted without its file index.
type indexJob struct {
	Org      string    `json:"org"`
	VolumeID string    `json:"volumeId"`
	MountID  string    `json:"mountId"`
	Ref      CommitRef `json:"ref"`
	// Parent is the commit Ref was based on, as the mount knew it (its
	// IndexSha may be empty: indexed by an earlier job).
	Parent   CommitRef `json:"parent"`
	Dirty    []Extent  `json:"dirty"`
	L2       bool      `json:"l2,omitempty"`
	Format   int       `json:"format,omitempty"`
	QueuedAt time.Time `json:"queuedAt"`
	// Full: the extents are unknown (folded past what a job file keeps):
	// index the whole filesystem.
	Full bool `json:"full,omitempty"`
	// Explicit: asked for by name (volume.index: a reader waits on this very
	// commit). Never folded into a newer one.
	Explicit bool `json:"explicit,omitempty"`
}

// indexQueue is the daemon's late-index state.
type indexQueue struct {
	mu   sync.Mutex
	jobs map[string][]*indexJob // volume -> jobs, oldest first
	// done is the newest commit of each volume this process indexed: the
	// base of the next job when it names it as its parent.
	done    map[string]CommitRef
	busy    map[string]bool
	retryAt map[string]time.Time
	backoff map[string]time.Duration
	alerted map[string]time.Time
	wake    chan struct{}
	started sync.Once
	// closed: the daemon is handing off (idxClose); no job starts any more.
	closed bool
}

func (d *Daemon) idxQ() *indexQueue {
	d.idxOnce.Do(func() {
		d.idx = &indexQueue{jobs: map[string][]*indexJob{}, done: map[string]CommitRef{}, busy: map[string]bool{},
			retryAt: map[string]time.Time{}, backoff: map[string]time.Duration{}, alerted: map[string]time.Time{},
			wake: make(chan struct{}, 1)}
	})
	return d.idx
}

func (d *Daemon) indexJobDir() string { return filepath.Join(d.cfg.DataDir, "index-jobs") }

// indexCP is the control plane's late-index report, or nil.
func (d *Daemon) indexCP() IndexCP {
	if d.cfg.CP == nil || d.cfg.Index == nil {
		return nil
	}
	x, _ := d.cfg.CP.(IndexCP)
	return x
}

// asyncIndexOK reports whether a commit of this mount may go without its
// index: the policy asks, the mount never merges or logs (single writer, no
// drive log, no sub_path, no chunked format), and the host can report it.
func (m *Mount) asyncIndexOK(st mountState, e *epoch, chunked bool, adopt []AdoptEntry) bool {
	return !chunked && m.singleWriterIndexOK(st, e, adopt)
}

// softIndexBudget bounds the inline index of a commit softIndexOK allows to
// go without one. A tree that takes longer indexes behind the save: a commit
// must not wait minutes for what only sharpens its chunk cuts. A var for tests.
var softIndexBudget = 5 * time.Second

// softIndexOK reports whether a format 2 commit of this mount keeps going
// when its inline index cannot be built (a single writer under
// Policy.AsyncIndex: a root disk or an exclusive data volume). The index is still built before the
// commit, because the chunk plan cuts blocks along the files it names, but
// a failed build no longer fails the save: the commit goes without it, its
// blocks are cut as plain pieces, and the late index follows (asyncindex.go).
func (m *Mount) softIndexOK(st mountState, e *epoch, chunked, packed bool, adopt []AdoptEntry) bool {
	return chunked && !packed && m.singleWriterIndexOK(st, e, adopt)
}

// singleWriterIndexOK: what both of the above need of a mount.
func (m *Mount) singleWriterIndexOK(st mountState, e *epoch, adopt []AdoptEntry) bool {
	return st.Policy.AsyncIndex && !m.noAsync.Load() && !st.Policy.DriveLog && !st.Drive &&
		st.SubPath == "" && !e.carrier && len(adopt) == 0 && m.d.indexCP() != nil
}

// indexRequired reports the control plane's refusal of a commit without an
// index (it would not be a fast-forward of a single-writer mount).
func indexRequired(err error) bool {
	return err != nil && strings.Contains(err.Error(), `"index_required"`)
}

// queueIndex records a late-index job durably and wakes the workers.
func (d *Daemon) queueIndex(j *indexJob) {
	q := d.idxQ()
	q.startOnce(d)
	if err := d.saveIndexJob(j); err != nil {
		// Without the file a restart loses the job: the next job of the
		// volume then finds no indexed parent and indexes the whole tree.
		log.Printf("[vold] index job %s: persist: %v", j.Ref.CommitID, err)
	}
	q.mu.Lock()
	q.jobs[j.VolumeID] = append(q.jobs[j.VolumeID], j)
	q.mu.Unlock()
	q.poke()
}

func (q *indexQueue) poke() {
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

func (q *indexQueue) startOnce(d *Daemon) {
	if d.idxManual {
		return // tests drive the queue themselves
	}
	q.started.Do(func() {
		for i := 0; i < indexWorkers; i++ {
			go d.indexWorker()
		}
	})
}

// RecoverIndexJobs reloads the late-index jobs a previous daemon left.
func (d *Daemon) RecoverIndexJobs() {
	ents, err := os.ReadDir(d.indexJobDir())
	if err != nil {
		return
	}
	var jobs []*indexJob
	for _, e := range ents {
		if !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(d.indexJobDir(), e.Name()))
		if err != nil {
			continue
		}
		var j indexJob
		if json.Unmarshal(raw, &j) != nil || j.VolumeID == "" || j.Ref.CommitID == "" {
			_ = os.Remove(filepath.Join(d.indexJobDir(), e.Name()))
			continue
		}
		jobs = append(jobs, &j)
	}
	if len(jobs) == 0 {
		return
	}
	// Commit ids are ULIDs: their order is the order the commits were made.
	sort.Slice(jobs, func(a, b int) bool { return jobs[a].Ref.CommitID < jobs[b].Ref.CommitID })
	q := d.idxQ()
	q.mu.Lock()
	for _, j := range jobs {
		q.jobs[j.VolumeID] = append(q.jobs[j.VolumeID], j)
	}
	q.mu.Unlock()
	log.Printf("[vold] %d late-index jobs recovered", len(jobs))
	q.startOnce(d)
	q.poke()
}

// maxJobExtents bounds what one job file keeps; more makes the job a full
// index (the extents are only a shortcut).
const maxJobExtents = 1 << 16

func (d *Daemon) saveIndexJob(j *indexJob) error {
	if len(j.Dirty) > maxJobExtents {
		j.Dirty, j.Full = nil, true
	}
	if err := os.MkdirAll(d.indexJobDir(), 0o700); err != nil {
		return err
	}
	raw, err := json.Marshal(j)
	if err != nil {
		return err
	}
	return writeFileDurable(filepath.Join(d.indexJobDir(), j.Ref.CommitID+".json"), raw)
}

func (d *Daemon) dropIndexJob(j *indexJob) {
	_ = os.Remove(filepath.Join(d.indexJobDir(), j.Ref.CommitID+".json"))
}

// IndexBacklog reports the late-index jobs waiting, per volume.
func (d *Daemon) IndexBacklog() map[string]int {
	q := d.idxQ()
	q.mu.Lock()
	defer q.mu.Unlock()
	out := map[string]int{}
	for v, js := range q.jobs {
		if len(js) > 0 {
			out[v] = len(js)
		}
	}
	return out
}

// next takes the next volume to index: not busy, past its retry time, oldest
// queued job first. The job folds a backlog (see indexBehindMax).
func (q *indexQueue) next(now time.Time) (*indexJob, []*indexJob) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return nil, nil
	}
	var pick string
	var at time.Time
	for v, js := range q.jobs {
		if len(js) == 0 || q.busy[v] || now.Before(q.retryAt[v]) {
			continue
		}
		if pick == "" || js[0].QueuedAt.Before(at) {
			pick, at = v, js[0].QueuedAt
		}
	}
	if pick == "" {
		return nil, nil
	}
	js := q.jobs[pick]
	q.busy[pick] = true
	for i, j := range js {
		if j.Explicit {
			// A reader waits on this commit: it goes alone, first.
			q.jobs[pick] = append(append([]*indexJob{j}, js[:i]...), js[i+1:]...)
			return j, q.jobs[pick][:1]
		}
	}
	if len(js) <= indexBehindMax {
		return js[0], js[:1]
	}
	// Fold: one index for the newest, from the oldest's parent, over every
	// job's extents. A break in the chain (a job whose parent is not the
	// job before it) makes it a full index.
	folded := *js[len(js)-1]
	folded.Parent = js[0].Parent
	folded.Dirty = nil
	for i, j := range js {
		if i > 0 && j.Parent.CommitID != js[i-1].Ref.CommitID {
			folded.Full = true
		}
		folded.Full = folded.Full || j.Full
		if !folded.Full {
			folded.Dirty = append(folded.Dirty, j.Dirty...)
		}
	}
	if folded.Full {
		folded.Dirty = nil
	}
	return &folded, js
}

func (d *Daemon) indexWorker() {
	q := d.idxQ()
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		for {
			j, taken := q.next(time.Now())
			if j == nil {
				break
			}
			err := d.runIndexJob(j)
			q.finish(d, j, taken, err)
		}
		select {
		case <-d.ctx.Done():
			return
		case <-q.wake:
		case <-tick.C:
		}
	}
}

// idxClose stops the late-index workers taking jobs (a handoff). A job
// running on goes until its report stage (enterIndexReport).
func (d *Daemon) idxClose() {
	q := d.idxQ()
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
}

// finish settles a job's outcome: success drops it (and the jobs it folded),
// a final answer from the control plane drops it, anything else retries.
func (q *indexQueue) finish(d *Daemon, j *indexJob, taken []*indexJob, err error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	v := j.VolumeID
	delete(q.busy, v)
	drop := func() {
		js := q.jobs[v]
		n := min(len(taken), len(js))
		for _, t := range js[:n] {
			d.dropIndexJob(t)
		}
		q.jobs[v] = js[n:]
		if len(q.jobs[v]) == 0 {
			delete(q.jobs, v)
		}
	}
	if err == nil {
		delete(q.retryAt, v)
		delete(q.backoff, v)
		drop()
		return
	}
	if volumeGone(err) || strings.Contains(err.Error(), `"commit_not_found"`) || strings.Contains(err.Error(), `"index_settled"`) ||
		strings.Contains(err.Error(), `"forbidden"`) {
		// Final answers: the control plane will never take this report
		// (forbidden: this host is not on the volume's object store any more;
		// its reconciler has another host build the index).
		log.Printf("[vold] late index %s: %v (dropped)", j.Ref.CommitID, err)
		drop()
		return
	}
	b := commitBackoff(q.backoff[v], true)
	q.backoff[v] = b
	q.retryAt[v] = time.Now().Add(b)
	if d.ctx.Err() != nil || errors.Is(err, ErrHandingOff) {
		// The daemon is stopping (a host-agent restart): the job was cut
		// short, not failed. Its file stays for the next start; no alert.
		log.Printf("[vold] late index %s of %s: %v (stopping; kept for the next start)", j.Ref.CommitID, v, err)
		return
	}
	log.Printf("[vold] late index %s of %s: %v (retry in %s)", j.Ref.CommitID, v, err, b)
	if last := q.alerted[v]; time.Since(last) > time.Hour {
		q.alerted[v] = time.Now()
		d.alert("vold.index_failed", fmt.Errorf("a commit's file index could not be built (its save is not affected; the files API waits for it): %w", err),
			map[string]string{"volumeId": v, "mountId": j.MountID, "commitId": j.Ref.CommitID})
	}
}

// imgReader reads a committed image's blocks for the late index, outside any
// mount (the mount may have closed and retired since).
type imgReader struct {
	d      *Daemon
	org    string
	l2     bool
	format int
}

func (r imgReader) readBase(ctx context.Context, sha Sha, blk int64, p []byte, off int64) error {
	_, err := r.d.readBlock(r.d.format(r.d.lane(ctx, "i/idx"), r.format), r.org, sha, p, off, r.l2)
	return err
}

// runIndexJob builds, stores and reports one commit's index.
func (d *Daemon) runIndexJob(j *indexJob) error {
	cp := d.indexCP()
	if cp == nil {
		return errors.New("vold: no index reporter")
	}
	ctx, cancel := context.WithTimeout(d.ctx, 30*time.Minute)
	defer cancel()
	t0 := time.Now()
	// The commit's index.bin is named by the commit alone: one the control
	// plane already took (this job's earlier process reported it before a
	// restart or host roll, or another host's volume.index did) is never
	// written over by these bytes, which a build of other folder vids or
	// another base makes different. Asked first, so an indexed commit costs
	// no build.
	if done, err := d.endIfIndexed(ctx, j, ""); done || err != nil {
		return err
	}
	img, _, err := d.loadImage(ctx, j.Org, j.VolumeID, j.Ref)
	if err != nil {
		return fmt.Errorf("load image: %w", err)
	}
	base := CommitRef{}
	if !j.Full {
		q := d.idxQ()
		q.mu.Lock()
		done := q.done[j.VolumeID]
		q.mu.Unlock()
		switch {
		case j.Parent.IndexSha != "":
			base = j.Parent
		case done.CommitID != "" && done.CommitID == j.Parent.CommitID:
			base = done
		}
	}
	dirty := j.Dirty
	if base.IndexSha == "" {
		dirty = nil // a full index: Build walks the whole filesystem
	}
	view := view{ls: &layerSet{base: img}, br: imgReader{d: d, org: j.Org, l2: j.L2, format: j.Format}}
	var idx IndexResult
	if err := safely(func() error {
		var berr error
		idx, berr = d.cfg.Index.Build(ctx, IndexReq{Org: j.Org, VolumeID: j.VolumeID, CommitID: j.Ref.CommitID,
			Base: base, Image: view, Dirty: dirty, Helper: d.cfg.Helper, NoUpload: true})
		return berr
	}); err != nil {
		return fmt.Errorf("index: %w", err)
	}
	indexSha := sum(idx.Root).String()
	if !idx.RootStored {
		objs := make([]MetaObject, 0, len(idx.Pages))
		for _, p := range idx.Pages {
			objs = append(objs, MetaObject{Kind: MetaIdx, Sha: sum(p).String(), Body: p})
		}
		idx.Pages = nil
		if err := d.uploadMeta(ctx, j.Org, j.VolumeID, j.Ref.CommitID, objs); err != nil {
			return fmt.Errorf("store index pages: %w", err)
		}
	}
	// The root goes over the commit's key, then the report names it: a
	// handoff waits for this stage (pages are content-addressed and the
	// build stores nothing, so the rest is cut short safely), and none starts
	// once a handoff began.
	release, ok := d.enterIndexReport()
	if !ok {
		return ErrHandingOff
	}
	defer release()
	if !idx.RootStored {
		// Looked up again right before the root goes over the commit's
		// key: another host may have indexed it while this one built.
		if done, err := d.endIfIndexed(ctx, j, indexSha); done || err != nil {
			return err
		}
		// The root after its pages: the control plane takes the report only
		// of the index.bin stored (hostCommitIndexed).
		if err := putIndexObject(ctx, func(ctx context.Context) error {
			return d.cfg.Objects.PutCommitFile(ctx, j.Org, j.VolumeID, j.Ref.CommitID, "index.bin", idx.Root)
		}); err != nil {
			return fmt.Errorf("store index.bin: %w", err)
		}
	}
	rep := IndexReport{VolumeID: j.VolumeID, IndexSha: indexSha, LogicalBytes: idx.LogicalBytes, FileCount: idx.FileCount,
		ChangedPaths: idx.ChangedPaths, DeletedPaths: idx.DeletedPaths}
	if err := d.reportIndex(ctx, cp, j, rep); err != nil {
		return fmt.Errorf("report index: %w", err)
	}
	ref := j.Ref
	ref.IndexSha = indexSha
	d.finishIndexed(j, ref)
	kind := "delta"
	if base.IndexSha == "" {
		kind = "full"
	}
	log.Printf("[vold] late index %s of %s (%s from %s): files=%d changed=%d deleted=%d in %s, %s after the commit",
		j.Ref.CommitID, j.VolumeID, kind, base.CommitID, idx.FileCount, idx.ChangedPaths, idx.DeletedPaths,
		time.Since(t0).Round(time.Millisecond), time.Since(j.QueuedAt).Round(time.Millisecond))
	return nil
}

// finishIndexed records ref (j's commit with its index) as the newest
// indexed commit of the volume, the base of the next job.
func (d *Daemon) finishIndexed(j *indexJob, ref CommitRef) {
	q := d.idxQ()
	q.mu.Lock()
	q.done[j.VolumeID] = ref
	q.mu.Unlock()
	d.noteIndexed(j.VolumeID, ref)
}

// endIfIndexed ends j on the commit's recorded index when the control plane
// already has one (done). built is this job's index sha, if built yet.
func (d *Daemon) endIfIndexed(ctx context.Context, j *indexJob, built string) (bool, error) {
	rec, err := d.indexedAlready(ctx, j)
	if err != nil || rec == nil {
		return false, err
	}
	if built != "" && rec.IndexSha != built {
		log.Printf("[vold] late index %s of %s: already indexed as %s; this build's %s is dropped", j.Ref.CommitID, j.VolumeID, rec.IndexSha, built)
	}
	d.finishIndexed(j, *rec)
	return true, nil
}

// indexedAlready is the commit's recorded ref when the control plane already
// has an index for it, else nil. A control plane that cannot say (no lookup,
// or a refusal) is nil too: the report decides as before.
//
// The lookup is a read, sent again in place (indexCPResend) while it gets no
// answer or a 5xx: one control plane stall past indexLookupTimeout (a
// database pool queued behind a reset, a blue-green swap) failed the job,
// alerted vold.index_failed, and, asked after the build, threw the built
// index away for the job's backoff.
func (d *Daemon) indexedAlready(ctx context.Context, j *indexJob) (*CommitRef, error) {
	lc, ok := d.cfg.CP.(CommitLookupCP)
	if !ok {
		return nil, nil
	}
	var ref *CommitRef
	err := d.indexCPResend(ctx, j, "look up", lookupRetryable(ctx), func() error {
		lctx, cancel := context.WithTimeout(ctx, indexLookupTimeout)
		defer cancel()
		var err error
		ref, err = lc.LookupCommit(lctx, j.VolumeID, j.MountID, j.Ref.CommitID, false)
		return err
	})
	if err == nil {
		if ref != nil && ref.IndexSha != "" {
			return ref, nil
		}
		return nil, nil
	}
	if cpCannotLookUp(err) {
		return nil, nil
	}
	return nil, fmt.Errorf("look up commit: %w", err)
}

// lookupRetryable: what a late index's lookup sends again. Beyond
// cpTransient, a 500 (a read has nothing to undo) and the attempt's own
// timeout as a bare context error while ctx itself is live.
func lookupRetryable(ctx context.Context) func(error) bool {
	return func(err error) bool {
		if cpTransient(err) || httpStatus(err) >= 500 {
			return true
		}
		return ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded)
	}
}

// indexLookupTimeout bounds one lookup of a late index; indexCPBudget bounds
// how long one job resends its lookup or report through a control plane that
// answers transiently. (Variables for tests.)
var (
	indexLookupTimeout = 15 * time.Second
	indexCPBudget      = 3 * time.Minute
)

// reportIndex sends a built index's report, and sends it again in place
// while the answer is transient (cpTransient: no answer, 429, 502, 503 or
// 504; see indexCPResend). By then the index is built and stored: failing
// the job over one 503 of a control plane whose database connection reset
// alerted and built the whole index again at the job's backoff. The report
// is idempotent on the commit (the same index sha answers as it did). Any
// other answer returns at once, for finish to settle. While it resends, the
// worker holds its volume: with indexWorkers busy this way through a control
// plane outage, other volumes' jobs (an explicit one too) start when a
// report lands or gives up, and would meet the same answer before then.
func (d *Daemon) reportIndex(ctx context.Context, cp IndexCP, j *indexJob, rep IndexReport) error {
	return d.indexCPResend(ctx, j, "report", cpTransient, func() error {
		return cp.CommitIndexed(ctx, j.Ref.CommitID, rep)
	})
}

// indexCPResend runs call, and runs it again while retry says its error may
// pass, at the commit retries' waits (cpRetryFirst doubling to cpRetryMax,
// jittered, the control plane's retry_after a floor) for indexCPBudget at
// most and never past ctx. Each resend logs; only the final error returns
// (for finish to alert on).
func (d *Daemon) indexCPResend(ctx context.Context, j *indexJob, what string, retry func(error) bool, call func() error) error {
	err := call()
	if err == nil || !retry(err) {
		return err
	}
	first := time.Now()
	end := first.Add(indexCPBudget)
	if dl, ok := ctx.Deadline(); ok {
		end = minTime(end, dl)
	}
	wait, retries := cpRetryFirst, 0
	for err != nil && retry(err) && ctx.Err() == nil {
		pause := wait/2 + rand.N(wait/2+1)
		if a := cpRetryAfter(err); a > 0 {
			pause = max(pause, a+rand.N(a/4+1))
		}
		pause = min(pause, cpRetryMax)
		wait = min(2*wait, cpRetryMax)
		if time.Now().Add(pause).After(end) {
			log.Printf("[vold] late index %s of %s: %s: %v; giving up after %d retries in %s", j.Ref.CommitID, j.VolumeID, what, err, retries, time.Since(first).Round(time.Millisecond))
			return err
		}
		retries++
		log.Printf("[vold] late index %s of %s: %s: %v; retry %d in %s", j.Ref.CommitID, j.VolumeID, what, err, retries, pause.Round(time.Millisecond))
		t := time.NewTimer(pause)
		select {
		case <-ctx.Done():
			t.Stop()
			return err
		case <-t.C:
		}
		err = call()
	}
	if err == nil {
		log.Printf("[vold] late index %s of %s: the control plane answered the %s after %d retries in %s", j.Ref.CommitID, j.VolumeID, what, retries, time.Since(first).Round(time.Millisecond))
	}
	return err
}

// noteIndexed writes a late index into every live mount of the volume whose
// base is that commit, so their next commit (an inline one after a refusal,
// or a reopen) deltas from it instead of walking the whole tree.
func (d *Daemon) noteIndexed(volumeID string, ref CommitRef) {
	d.mu.Lock()
	ms := make([]*Mount, 0, 2)
	for _, m := range d.mounts {
		if m.st.VolumeID == volumeID {
			ms = append(ms, m)
		}
	}
	d.mu.Unlock()
	for _, m := range ms {
		m.stMu.Lock()
		if m.st.BaseRef.CommitID == ref.CommitID && m.st.BaseRef.IndexSha == "" {
			m.st.BaseRef.IndexSha = ref.IndexSha
			_ = m.saveStateLocked()
		}
		m.stMu.Unlock()
	}
}

// IndexCommitReq asks for the file index of a commit that has none, from
// nothing but its image (volume.index: the control plane's reconciler, or a
// files-API read waiting on it). Its host may never have mounted it.
type IndexCommitReq struct {
	OrgID    string    `json:"orgId"`
	VolumeID string    `json:"volumeId"`
	Commit   CommitRef `json:"commit"`
	L2       bool      `json:"l2,omitempty"`
	Format   int       `json:"format,omitempty"`
}

// IndexCommit queues a full late index of one commit (once: a job for it
// already queued is left alone). The answer is the queue position.
func (d *Daemon) IndexCommit(req IndexCommitReq) (int, error) {
	if req.OrgID == "" || req.VolumeID == "" || req.Commit.CommitID == "" || req.Commit.ImageSha == "" {
		return 0, errors.New("vold: index needs an org, a volume and a commit with an image")
	}
	if d.indexCP() == nil {
		return 0, errors.New("vold: no index reporter")
	}
	q := d.idxQ()
	q.mu.Lock()
	for _, j := range q.jobs[req.VolumeID] {
		if j.Ref.CommitID == req.Commit.CommitID {
			// Already queued (its own late index): a reader now waits on it,
			// so it is never folded away.
			j.Explicit = true
			n := len(q.jobs[req.VolumeID])
			q.mu.Unlock()
			return n, nil
		}
	}
	q.mu.Unlock()
	ref := req.Commit
	ref.IndexSha = ""
	d.queueIndex(&indexJob{Org: req.OrgID, VolumeID: req.VolumeID, Ref: ref, Full: true, Explicit: true, L2: req.L2, Format: req.Format, QueuedAt: time.Now()})
	return len(d.IndexBacklog()), nil
}
