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
//     parent's own job failed or was folded, a restart lost the chain, the
//     extents were not kept) deltas from another indexed commit of the same
//     volume instead, over the diff of the two images (indexdiff.go): one
//     this host indexed (kept on disk across restarts, indexCursor) or the
//     one the control plane names (IndexCommitReq.Base). Only when there is
//     none, or the images differ too much, does it walk the whole filesystem.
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
	// Full: the extents are unknown (folded past what a job file keeps, a
	// chain break, or asked for by name): the build diffs the image against
	// another indexed commit's (Base, then what this host indexed), and
	// walks the whole filesystem only when none serves.
	Full bool `json:"full,omitempty"`
	// Base is an indexed commit of the volume the control plane named for
	// the diff (volume.index), when the job's own parent has no index.
	Base *CommitRef `json:"base,omitempty"`
	// Explicit: asked for by name (volume.index: a reader waits on this very
	// commit). Never folded into a newer one.
	Explicit bool `json:"explicit,omitempty"`
}

// indexQueue is the daemon's late-index state.
type indexQueue struct {
	mu   sync.Mutex
	jobs map[string][]*indexJob // volume -> jobs, oldest first
	// done is the newest commits of each volume this host indexed (oldest
	// first, indexDoneKeep at most): the base of the next job when it
	// names one as its parent, else the base of an image diff. Kept on
	// disk (indexCursor), so a restart keeps it.
	done    map[string][]doneRef
	loaded  map[string]bool // the volume's cursor file was read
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
		d.idx = &indexQueue{jobs: map[string][]*indexJob{}, done: map[string][]doneRef{}, loaded: map[string]bool{}, busy: map[string]bool{},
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
func (m *Mount) softIndexOK(st mountState, e *epoch, chunked bool, adopt []AdoptEntry) bool {
	return chunked && m.singleWriterIndexOK(st, e, adopt)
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

// maxJobExtents bounds what one job file keeps; more makes the job's extents
// unknown (Full: the build diffs the images instead).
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
			job := *j
			return &job, q.jobs[pick][:1]
		}
	}
	if len(js) <= indexBehindMax {
		// The queued job can receive an on-demand base while this build
		// runs. Keep the worker's input immutable after releasing q.mu.
		job := *js[0]
		return &job, js[:1]
	}
	// Fold: one index for the newest, from the oldest's parent, over every
	// job's extents. A break in the chain (a job whose parent is not the
	// job before it) leaves the extents unknown: the build diffs the images.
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
	view := view{ls: &layerSet{base: img}, br: imgReader{d: d, org: j.Org, l2: j.L2, format: j.Format}}
	// Bases this job found gone (their index, or the control plane's answer
	// to the report): the next pick skips them. Every pass skips one more,
	// and the last pick (no base) cannot fail this way.
	skip := map[string]bool{}
	for {
		pick := d.pickIndexBase(ctx, j, img, view, skip)
		base := pick.base
		var idx IndexResult
		if err := safely(func() error {
			var berr error
			idx, berr = d.cfg.Index.Build(ctx, IndexReq{Org: j.Org, VolumeID: j.VolumeID, CommitID: j.Ref.CommitID,
				Base: base, Image: view, Dirty: pick.dirty, Helper: d.cfg.Helper, NoUpload: true})
			return berr
		}); err != nil {
			if base.IndexSha != "" && !skip[base.CommitID] && errors.Is(err, ErrBaseUnusable) && ctx.Err() == nil {
				log.Printf("[vold] late index %s of %s: base %s (via %s) is unusable: %v; trying another", j.Ref.CommitID, j.VolumeID, base.CommitID, pick.via, err)
				skip[base.CommitID] = true
				continue
			}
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
		rep := IndexReport{VolumeID: j.VolumeID, IndexSha: indexSha, LogicalBytes: idx.LogicalBytes, FileCount: idx.FileCount,
			ChangedPaths: idx.ChangedPaths, DeletedPaths: idx.DeletedPaths}
		// Parent/cursor deltas reuse index pages too, even when their dirty
		// extents need no image diff. Every reused base must be checked by
		// the control plane before its dependent index is published.
		if base.IndexSha != "" {
			rep.BaseCommitID = base.CommitID
		}
		done, err := d.publishIndex(ctx, cp, j, idx, rep)
		if err != nil {
			if rep.BaseCommitID != "" && !skip[base.CommitID] && indexBaseGone(err) {
				// The base expired since it was picked: its pages may be
				// swept, so this index must not land. Build it again from
				// another base, or in full.
				log.Printf("[vold] late index %s of %s: base %s expired meanwhile (%v); building again", j.Ref.CommitID, j.VolumeID, base.CommitID, err)
				skip[base.CommitID] = true
				continue
			}
			return err
		}
		if done {
			return nil // another build's index of the commit was taken first
		}
		ref := j.Ref
		ref.IndexSha = indexSha
		d.finishIndexed(j, ref)
		kind := "delta"
		if base.IndexSha == "" {
			kind = "full"
		}
		why := ""
		if pick.whyFull != "" {
			why = " why_full=" + pick.whyFull
		}
		log.Printf("[vold] late index %s of %s (%s from %s via=%s diff_blocks=%d%s): files=%d changed=%d deleted=%d in %s, %s after the commit",
			j.Ref.CommitID, j.VolumeID, kind, base.CommitID, pick.via, pick.diffBlocks, why, idx.FileCount, idx.ChangedPaths, idx.DeletedPaths,
			time.Since(t0).Round(time.Millisecond), time.Since(j.QueuedAt).Round(time.Millisecond))
		return nil
	}
}

// publishIndex stores a built index's root over the commit's key and reports
// it. The root goes over the key, then the report names it: a handoff waits
// for this stage (pages are content-addressed and the build stores nothing,
// so the rest is cut short safely), and none starts once a handoff began.
// done: the control plane already had another index of the commit, which
// stands (endIfIndexed recorded it).
func (d *Daemon) publishIndex(ctx context.Context, cp IndexCP, j *indexJob, idx IndexResult, rep IndexReport) (bool, error) {
	release, ok := d.enterIndexReport()
	if !ok {
		return false, ErrHandingOff
	}
	defer release()
	if !idx.RootStored {
		// Looked up again right before the root goes over the commit's
		// key: another host may have indexed it while this one built.
		if done, err := d.endIfIndexed(ctx, j, rep.IndexSha); done || err != nil {
			return done, err
		}
		// The root after its pages: the control plane takes the report only
		// of the index.bin stored (hostCommitIndexed).
		if err := putIndexObject(ctx, func(ctx context.Context) error {
			return d.cfg.Objects.PutCommitFile(ctx, j.Org, j.VolumeID, j.Ref.CommitID, "index.bin", idx.Root)
		}); err != nil {
			return false, fmt.Errorf("store index.bin: %w", err)
		}
	}
	if err := d.reportIndex(ctx, cp, j, rep); err != nil {
		return false, fmt.Errorf("report index: %w", err)
	}
	return false, nil
}

// indexBaseGone reports the control plane's refusal of a late index built
// from a commit that expired meanwhile.
func indexBaseGone(err error) bool {
	return err != nil && strings.Contains(err.Error(), `"index_base_gone"`)
}

// indexPick is the base a late index builds from and its dirty extents
// (base empty and dirty nil: the whole filesystem).
type indexPick struct {
	base  CommitRef
	dirty []Extent
	// via names where the base came from: parent (the commit the mount
	// committed on), done (this process indexed it), cursor (this host did,
	// before a restart), cp (IndexCommitReq.Base) or none.
	via string
	// diff: the extents are the image diff from base, not the job's own.
	diff       bool
	diffBlocks int
	whyFull    string
}

// indexDiffTries bounds the bases one job diffs against.
const indexDiffTries = 3

// pickIndexBase chooses the base of j's index. The job's own extents serve
// when its parent's index is known (the mount's, or one this host indexed).
// Otherwise the newest indexed commit of the volume at or before j (newer
// ones after, nearest first) whose image diff stays within its bounds:
// the job's parent when it has an index, what the control plane named, and
// what this host indexed. None: the whole filesystem.
func (d *Daemon) pickIndexBase(ctx context.Context, j *indexJob, img *ImageMap, v view, skip map[string]bool) indexPick {
	done := d.indexedRefs(j.VolumeID)
	viaDone := func(r doneRef) string {
		if r.disk {
			return "cursor"
		}
		return "done"
	}
	if !j.Full {
		if j.Parent.IndexSha != "" && !skip[j.Parent.CommitID] {
			return indexPick{base: j.Parent, dirty: j.Dirty, via: "parent"}
		}
		for i := len(done) - 1; i >= 0; i-- {
			if r := done[i]; j.Parent.CommitID != "" && r.CommitID == j.Parent.CommitID && !skip[r.CommitID] {
				return indexPick{base: r.CommitRef, dirty: j.Dirty, via: viaDone(r)}
			}
		}
	}
	type cand struct {
		ref CommitRef
		via string
	}
	var cands []cand
	seen := map[string]bool{}
	add := func(r CommitRef, via string) {
		if r.IndexSha == "" || r.ImageSha == "" || r.SubPath != "" || r.CommitID == "" || r.CommitID == j.Ref.CommitID || seen[r.CommitID] || skip[r.CommitID] {
			return
		}
		seen[r.CommitID] = true
		cands = append(cands, cand{r, via})
	}
	add(j.Parent, "parent")
	if j.Base != nil {
		add(*j.Base, "cp")
	}
	for i := len(done) - 1; i >= 0; i-- {
		add(done[i].CommitRef, viaDone(done[i]))
	}
	if len(cands) == 0 {
		why := "no_base"
		if len(skip) > 0 {
			why = "base_unusable"
		}
		return indexPick{via: "none", whyFull: why}
	}
	if j.Format >= FormatChunked {
		// A chunked image's blocks are recipes: their shas do not say
		// which 4 KiB units changed.
		return indexPick{via: "none", whyFull: "chunked"}
	}
	// Commit ids are ULIDs: at or before j first, newest first (the
	// nearest ancestor differs least); then the newer ones, nearest first.
	id := j.Ref.CommitID
	sort.SliceStable(cands, func(a, b int) bool {
		ca, cb := cands[a].ref.CommitID, cands[b].ref.CommitID
		if (ca <= id) != (cb <= id) {
			return ca <= id
		}
		if ca <= id {
			return ca > cb
		}
		return ca < cb
	})
	geom, gerr := readExt4Geom(func(off int64, p []byte) error { return v.ReadAt(ctx, p, off) }, img.SizeBytes)
	if gerr != nil {
		geom = nil // bounded by diffMinBlocks
	}
	fetch := func(ctx context.Context, sha Sha, p []byte) error {
		_, err := d.readBlock(d.format(d.lane(ctx, "i/idx"), j.Format), j.Org, sha, p, 0, j.L2)
		return err
	}
	why := ""
	for i, c := range cands {
		if i == indexDiffTries || ctx.Err() != nil {
			break
		}
		bimg, _, err := d.loadImage(ctx, j.Org, j.VolumeID, c.ref)
		if err != nil {
			why = "base_image"
			log.Printf("[vold] late index %s of %s: base %s (via %s): image: %v", j.Ref.CommitID, j.VolumeID, c.ref.CommitID, c.via, err)
			continue
		}
		dirty, n, err := dirtyBetween(ctx, bimg, img, geom, fetch)
		if err != nil {
			why = "diff"
			if errors.Is(err, errTooDifferent) {
				why = "too_different"
			}
			log.Printf("[vold] late index %s of %s: base %s (via %s): %v", j.Ref.CommitID, j.VolumeID, c.ref.CommitID, c.via, err)
			continue
		}
		return indexPick{base: c.ref, dirty: dirty, via: c.via, diff: true, diffBlocks: n}
	}
	return indexPick{via: "none", whyFull: why}
}

// indexDoneKeep is how many indexed commits per volume the host remembers.
const indexDoneKeep = 8

// doneRef is a commit this host indexed; disk: read from the cursor file
// (a previous process), not indexed by this one.
type doneRef struct {
	CommitRef
	disk bool
}

// indexCursorDir holds, per volume, the commits this host indexed last
// (index-jobs/done/<volume>.json; RecoverIndexJobs reads only the .json
// files of index-jobs itself). Advisory: one that names a commit whose
// index is gone only costs a failed pick.
func (d *Daemon) indexCursorDir() string { return filepath.Join(d.indexJobDir(), "done") }

func (d *Daemon) indexCursorPath(volumeID string) (string, bool) {
	if volumeID == "" || volumeID == "." || volumeID == ".." || strings.ContainsAny(volumeID, `/\`) {
		return "", false
	}
	return filepath.Join(d.indexCursorDir(), volumeID+".json"), true
}

// indexedRefs returns the commits of the volume this host indexed, oldest
// first, reading its cursor file the first time.
func (d *Daemon) indexedRefs(volumeID string) []doneRef {
	q := d.idxQ()
	q.mu.Lock()
	loaded := q.loaded[volumeID]
	q.mu.Unlock()
	var disk []CommitRef
	if !loaded {
		if p, ok := d.indexCursorPath(volumeID); ok {
			if raw, err := os.ReadFile(p); err == nil && json.Unmarshal(raw, &disk) != nil {
				disk = nil
			}
		}
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.loaded[volumeID] {
		q.loaded[volumeID] = true
		have := map[string]bool{}
		for _, r := range q.done[volumeID] {
			have[r.CommitID] = true
		}
		for _, r := range disk {
			if r.CommitID != "" && r.IndexSha != "" && !have[r.CommitID] {
				q.done[volumeID] = append(q.done[volumeID], doneRef{CommitRef: r, disk: true})
			}
		}
		q.done[volumeID] = trimDone(q.done[volumeID])
	}
	return append([]doneRef(nil), q.done[volumeID]...)
}

// trimDone sorts refs by commit id (ULIDs: commit order) and keeps the
// newest indexDoneKeep.
func trimDone(refs []doneRef) []doneRef {
	sort.Slice(refs, func(a, b int) bool { return refs[a].CommitID < refs[b].CommitID })
	if n := len(refs); n > indexDoneKeep {
		refs = append([]doneRef(nil), refs[n-indexDoneKeep:]...)
	}
	return refs
}

// noteDone records a commit this host indexed: on disk first (durably, so
// a restart deltas from it), then for this process.
func (d *Daemon) noteDone(volumeID string, ref CommitRef) {
	refs := d.indexedRefs(volumeID)
	out := refs[:0]
	for _, r := range refs {
		if r.CommitID != ref.CommitID {
			out = append(out, r)
		}
	}
	refs = trimDone(append(out, doneRef{CommitRef: ref}))
	if p, ok := d.indexCursorPath(volumeID); ok {
		plain := make([]CommitRef, len(refs))
		for i, r := range refs {
			plain[i] = r.CommitRef
		}
		raw, _ := json.Marshal(plain)
		err := os.MkdirAll(d.indexCursorDir(), 0o700)
		if err == nil {
			err = writeFileDurable(p, raw)
		}
		if err != nil {
			// Only the next restart's first job of the volume pays: it
			// finds no indexed commit and walks the whole filesystem.
			log.Printf("[vold] late index %s of %s: cursor: %v", ref.CommitID, volumeID, err)
		}
	}
	q := d.idxQ()
	q.mu.Lock()
	q.done[volumeID] = refs
	q.mu.Unlock()
}

// finishIndexed records ref (j's commit with its index) as an indexed
// commit of the volume, a base for the next jobs (noteDone).
func (d *Daemon) finishIndexed(j *indexJob, ref CommitRef) {
	d.noteDone(j.VolumeID, ref)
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
	// Base is the newest indexed, unexpired commit of the same volume at or
	// before Commit (the control plane's pick), if any: the index is a delta
	// from it over the diff of the two images. Absent (an older control
	// plane, or none), the host uses a commit it indexed itself, else
	// indexes the whole filesystem.
	Base *CommitRef `json:"base,omitempty"`
}

// IndexCommit queues the late index of one commit (once: a job for it
// already queued is left alone). Its extents are unknown: it deltas from
// req.Base or a commit this host indexed when one serves, else indexes the
// whole filesystem. The answer is the queue position.
func (d *Daemon) IndexCommit(req IndexCommitReq) (int, error) {
	if req.OrgID == "" || req.VolumeID == "" || req.Commit.CommitID == "" || req.Commit.ImageSha == "" {
		return 0, errors.New("vold: index needs an org, a volume and a commit with an image")
	}
	if d.indexCP() == nil {
		return 0, errors.New("vold: no index reporter")
	}
	var base *CommitRef
	if b := req.Base; b != nil && b.IndexSha != "" && b.ImageSha != "" && b.CommitID != req.Commit.CommitID {
		c := *b
		base = &c
	}
	q := d.idxQ()
	q.mu.Lock()
	for _, j := range q.jobs[req.VolumeID] {
		if j.Ref.CommitID == req.Commit.CommitID {
			// Already queued (its own late index): a reader now waits on it,
			// so it is never folded away.
			j.Explicit = true
			if j.Base == nil {
				j.Base = base
			}
			n := len(q.jobs[req.VolumeID])
			q.mu.Unlock()
			return n, nil
		}
	}
	q.mu.Unlock()
	ref := req.Commit
	ref.IndexSha = ""
	d.queueIndex(&indexJob{Org: req.OrgID, VolumeID: req.VolumeID, Ref: ref, Full: true, Explicit: true, Base: base, L2: req.L2, Format: req.Format, QueuedAt: time.Now()})
	return len(d.IndexBacklog()), nil
}
