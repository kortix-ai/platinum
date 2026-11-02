package main

// The drive change log, receiver side (volume.logapply). The rules are the
// ones in vol_drivelog.go: an entry lands only where the guest holds exactly
// a version the writer's chain started from, through the sync's guarded,
// adopted-before-rename copies, adopted with the writer's vid.
//
// What this file adds is how a busy log reaches the guest quickly:
//
//   - Coalescing. A run reads everything after its cursor and folds it per
//     path, together with what an earlier round deferred: only the latest
//     entry of a path is applied, over any version along its writer's
//     chain. A path whose entries do not chain (two writers) is left to the
//     merge, and a guest that already holds the latest version is left
//     alone.
//   - Moves and folder ops order only the entries whose paths they touch.
//     File changes elsewhere move across them into the same batches, and
//     the ops themselves go to the guest in as few execs as their
//     dependencies allow (volLogUnits).
//   - Small batches, fresh first. Removals go first, then small files: the
//     ones just appended newest first, then what earlier rounds put off,
//     oldest first, in batches bounded by count and bytes, then big files
//     one at a time, smallest first. Between batches a run picks up new
//     entries (another volume.logapply arrived) before going on, so a fresh
//     edit never queues behind a churn of older ones.
//   - One guest call per batch. A guest agent with vol1.stage stages a
//     batch's copies in one stage_files call; their bytes are read before
//     the batch takes the file gate. Older agents stage per file.
//   - The file gate per run. A batch takes the mount's file gate with
//     priority (volFileGateLog), and the run keeps it for the batches (and
//     new entries) that follow, up to volLogGateSlice while a sync waits. A
//     sync lets it in between any two of its steps (volFileGateYield), and
//     leaves the paths it touched to the next sync (volLogTrack).

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

const (
	// volGuestStageCap: the guest agent has stage_files.
	volGuestStageCap = "vol1.stage"
	// volLogReadMax: entries a round reads before it applies them.
	volLogReadMax = 5000
	// volLogSmallFile: bigger files go one per batch, after the small ones.
	volLogSmallFile = 1 << 20
	// A batch of small files: the first of a round is short, so the newest
	// entries land first; the rest are bounded by count and bytes.
	volLogFirstBatch = 32
	volLogBatchFiles = 256
	volLogBatchBytes = 16 << 20
	// volLogDelsPerStep: removals a batch carries.
	volLogDelsPerStep = 300
	// volLogPendingMax bounds what a mount's runs keep deferred; past it the
	// oldest are dropped (the merge and the next sync bring them).
	volLogPendingMax = 20000
	// Inline bytes a round reads, and a mount keeps deferred. Past the
	// second the older entries drop theirs: they read the writer's commit
	// instead, as entries without data do.
	volLogReadDataMax    = 32 << 20
	volLogPendingDataMax = 64 << 20
)

// volLogPending are, per mount, the folded entries a run read and has not
// applied yet (newer ones went first). Under volLogMu.
var volLogPending = map[string][]*volLogEff{}

// volCmdLogApply (volume.logapply): bring the entries other mounts appended
// into this mount. A second one arriving while one runs asks it for another
// round, hands it the rows it carries, and returns at once; the running one
// takes the new entries before its next batch.
func volCmdLogApply(ctx context.Context, payload json.RawMessage) (any, error) {
	p, err := volParseApplyTarget("volume.logapply", payload)
	if err != nil {
		return nil, err
	}
	if p.replica() {
		// A node replica (vol_replica_sync.go): applied into its host
		// filesystem, at the epoch the control plane sent it for.
		rctx, release, skip := volReplicaApplyBegin(ctx, p)
		defer release()
		if skip != "" {
			return map[string]any{"skipped": skip}, nil
		}
		ctx = rctx
	}
	volLogCursorLoad(p.MountID)
	volLogMu.Lock()
	if _, ok := volLogCursors[p.MountID]; !ok {
		// No cursor of this host's: where the control plane last saw this
		// replica, else just before the append that sent this.
		switch {
		case p.Cursor > 0:
			volLogCursors[p.MountID] = p.Cursor
		case p.From > 0:
			volLogCursors[p.MountID] = p.From - 1
		}
	}
	if r := volLogRuns[p.MountID]; r != nil {
		// The running run takes this command's rows at its next round when
		// they follow on from its cursor; it never reads them again.
		r.again = true
		kept := r.keep(p, volLogCursors[p.MountID])
		volLogMu.Unlock()
		return map[string]any{"coalesced": true, "carried": kept}, nil
	}
	run := &volLogRun{}
	run.keep(p, volLogCursors[p.MountID])
	volLogRuns[p.MountID] = run
	volLogMu.Unlock()
	handoff, deferred, gone := false, false, false
	total := map[string]int{}
	defer func() {
		volLogMu.Lock()
		if volLogRuns[p.MountID] == run {
			delete(volLogRuns, p.MountID)
		}
		// A command that arrived after the last round looked found this run
		// still registered and coalesced into it: nothing would take its
		// entries until the next append. A fresh run does.
		late := run.again
		volLogMu.Unlock()
		if !deferred {
			// Ended any other way (applied, or the mount ended): no
			// follow-up holds on to the mount.
			volLogFollowUp(p.MountID, nil, nil)
		}
		if handoff || late && !deferred && !gone {
			go func() { _, _ = volCmdLogApply(context.Background(), p.plain()) }()
		}
		switch {
		case gone:
			volLogMergeSync(p.SandboxID, p.MountID, false)
		case total["kept"]+total["skipped"]-total["notLive"] > 0 || total["dropped"] > 0:
			volLogMergeSync(p.SandboxID, p.MountID, true)
		}
	}()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	stop := func() bool {
		volLogMu.Lock()
		defer volLogMu.Unlock()
		return run.again
	}
	started := time.Now()
	lastRead := started // the command's own rows go first
	st := &volLogRunState{gate: volLogGate{mountID: p.MountID}}
	defer st.gate.drop()
	for round := 0; ; round++ {
		if round > 0 && time.Since(started) > volLogRunFor {
			// A steady stream keeps a run going round after round: hand the
			// rest to a fresh run rather than run into this one's deadline
			// in the middle of a batch.
			handoff = true
			break
		}
		st.gate.between() // a read can be slow: the gate's slice counts it
		volLogMu.Lock()
		run.again = false
		after := volLogCursors[p.MountID]
		pending := volLogPending[p.MountID]
		delete(volLogPending, p.MountID)
		// The rows the commands carried (this one's, and those that arrived
		// while it ran), when they follow on from the cursor. After them the
		// run reads the log once more: a command can sit pending while later
		// appends find it there and queue none of their own (any control
		// plane does), so nothing says its rows are the last. It also reads
		// at least every volLogReadEvery: a read records what the control
		// plane handed this mount (its hand-over mark, which a carried row
		// does not move), and until it does, a copy the guest removes is not
		// one its commit may take out of head.
		var entries []volLogEntry
		var last int64
		inl := false
		if time.Since(lastRead) < volLogReadEvery {
			entries, last, inl = run.take(after)
		}
		volLogMu.Unlock()
		var more bool
		var err error
		if !inl {
			entries, last, more, err = volReadDriveLog(ctx, p.MountID, after)
			lastRead = time.Now()
		}
		if err != nil {
			if volLogReadBusy(err) {
				total["dropped"] += volLogDefer(p.MountID, pending)
				deferred = true
				return volLogDeferRun(p.SandboxID, p.MountID, p.plain(), "cp_busy", total, fmt.Errorf("read log: %w", err)), nil
			}
			gen := 0
			if st.a != nil {
				gen = st.a.gen
			}
			if volMountEnded(p.SandboxID, p.MountID, gen) {
				// The mount ended (its sandbox deleted, say): nothing it had
				// pending will be applied.
				gone = true
				volLogCursorDrop(p.MountID)
				return nil, fmt.Errorf("%w (volume.logapply: read log: %v)", errVolMountGone, err)
			}
			total["dropped"] += volLogDefer(p.MountID, pending)
			deferred = true
			return nil, volLogFailRun(p.SandboxID, p.MountID, p.plain(), fmt.Errorf("volume.logapply: read log: %w", err))
		}
		effs := volLogFold(pending, entries)
		rest, n, err := volLogApply(ctx, st, p.SandboxID, p.MountID, effs, after, stop)
		for k, v := range n {
			total[k] += v
		}
		if err != nil && !errors.Is(err, errVolMountGone) {
			// A failure of a mount that ended under the run (its sandbox
			// stopped, deleted or reaped, so the guest's vsock socket went with
			// the VM; or the mount was detached or moved to a new generation)
			// is not one: the close committed what the mount held, and whatever
			// serves the volume next mounts at head. As volSync does.
			gen := 0
			if st.a != nil {
				gen = st.a.gen
			}
			if volMountEnded(p.SandboxID, p.MountID, gen) {
				err = fmt.Errorf("%w (%v)", errVolMountGone, err)
			}
		}
		if errors.Is(err, errVolMountGone) {
			gone = true
			volLogMu.Lock()
			delete(volLogPending, p.MountID)
			volLogMu.Unlock()
			volLogCursorDrop(p.MountID)
			return nil, err
		}
		// What was not applied stays in memory: the cursor moves past it,
		// and the next round (or the next append's run) goes on with it.
		total["dropped"] += volLogDefer(p.MountID, rest)
		volLogMu.Lock()
		if last > volLogCursors[p.MountID] {
			volLogCursors[p.MountID] = last
		}
		again := run.again || more || len(rest) > 0 || inl
		volLogMu.Unlock()
		volLogCursorSave(p.MountID)
		if errors.Is(err, errVolLogHoldBusy) {
			deferred = true
			return volLogDeferRun(p.SandboxID, p.MountID, p.plain(), "commit_in_flight", total, err), nil
		}
		if err != nil {
			deferred = true
			return nil, volLogFailRun(p.SandboxID, p.MountID, p.plain(), err)
		}
		if !again {
			break
		}
	}
	return map[string]any{"applied": total["applied"], "kept": total["kept"], "skipped": total["skipped"], "cursor": volLogCursorSave(p.MountID)}, nil
}

// errVolLogHoldBusy is a batch's commit hold that the daemon did not grant
// inside volLogHoldWait: a hold waits out the commit in flight, and a
// control plane whose database stalled keeps that commit in flight.
var errVolLogHoldBusy = &vold.CodedError{Code: "unavailable", Msg: "logapply: a commit in flight outlasted the batch's hold wait; retrying", Retryable: true}

// volLogHoldWait bounds how long a batch waits for its commit hold (a
// variable for tests).
var volLogHoldWait = 20 * time.Second

// volLogReadBusy reports a log read the control plane did not answer in
// time, or shed (502, 503, 504): transient, unlike any other failure.
func volLogReadBusy(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var se *httpStatusError
	return errors.As(err, &se) && (se.status == http.StatusBadGateway || se.status == http.StatusServiceUnavailable || se.status == http.StatusGatewayTimeout)
}

// A deferred or failed run's follow-ups: the first after volLogRetryMin,
// doubling to volLogRetryMax; past volLogRetryTries in a row, one every
// volLogRetrySlow, and past twice that, one every volLogRetryRare, with an
// alert, until a run ends undeferred or the mount ends. Never none: the
// cursor is past what a run read, so an entry it kept for later (in memory)
// is applied by a later run of this mount or not at all. A failure that
// does not clear (a guest that refuses every batch) costs a log read every
// volLogRetryRare. (Variables for tests.)
var (
	volLogRetryMu    sync.Mutex
	volLogRetries    = map[string]*volLogRetry{}
	volLogRetryMin   = 2 * time.Second
	volLogRetryMax   = 30 * time.Second
	volLogRetryTries = 8
	volLogRetrySlow  = 2 * time.Minute
	volLogRetryRare  = 15 * time.Minute
)

// volLogRetryRun runs a follow-up (a variable for tests).
var volLogRetryRun func(payload json.RawMessage)

func init() {
	volLogRetryRun = func(payload json.RawMessage) { _, _ = volCmdLogApply(context.Background(), payload) }
}

type volLogRetry struct {
	timer *time.Timer
	delay time.Duration
	tries int
}

// volLogDeferRun ends a run that gave up on a stalled control plane or
// commit: what it did not apply stays deferred, the host runs it again
// itself, and the command ends done (a failed volume.logapply pages).
func volLogDeferRun(sandboxID, mountID string, payload json.RawMessage, why string, total map[string]int, err error) map[string]any {
	log.Printf("[host-agent] %s: volume.logapply %s deferred (%s): %v", sandboxID, mountID, why, err)
	volLogFollowUp(mountID, payload, err)
	return map[string]any{"deferred": why, "applied": total["applied"], "kept": total["kept"], "skipped": total["skipped"], "cursor": volLogCursorSave(mountID)}
}

// volLogFailRun ends a run that failed (a guest call or a daemon call that
// errored, a log read refused): the command fails as before, and the host
// runs the mount again itself, backing off, as after a deferral. What the
// run did not apply stays deferred in memory behind a cursor past it, so
// without a next run it would wait for the next append (and with the
// writers quiet, for good).
func volLogFailRun(sandboxID, mountID string, payload json.RawMessage, err error) error {
	log.Printf("[host-agent] %s: volume.logapply %s failed; running it again: %v", sandboxID, mountID, err)
	volLogFollowUp(mountID, payload, err)
	return err
}

// volLogFollowUp schedules the mount's next run after a deferral or a
// failure (payload set; why, what ended the run), or ends its follow-ups
// (nil).
func volLogFollowUp(mountID string, payload json.RawMessage, why error) {
	volLogRetryMu.Lock()
	defer volLogRetryMu.Unlock()
	r := volLogRetries[mountID]
	if r != nil {
		r.timer.Stop()
	}
	if payload == nil {
		delete(volLogRetries, mountID)
		return
	}
	if r == nil {
		r = &volLogRetry{delay: volLogRetryMin}
		volLogRetries[mountID] = r
	} else {
		if r.delay *= 2; r.delay > volLogRetryMax {
			r.delay = volLogRetryMax
		}
	}
	switch r.tries++; {
	case r.tries > 2*volLogRetryTries:
		if r.tries == 2*volLogRetryTries+1 {
			captureErr(fmt.Errorf("volume.logapply %s: deferred or failed %d times in a row, the last: %v; running it every %s",
				mountID, r.tries-1, why, volLogRetryRare), "vol-logapply-stuck", map[string]string{"mount": mountID})
		}
		r.delay = volLogRetryRare
	case r.tries > volLogRetryTries:
		if r.tries == volLogRetryTries+1 {
			log.Printf("[host-agent] volume.logapply %s: deferred or failed %d times in a row; running it every %s until one goes through",
				mountID, volLogRetryTries, volLogRetrySlow)
		}
		r.delay = volLogRetrySlow
	}
	r.timer = time.AfterFunc(r.delay, func() { volLogRetryRun(payload) })
}

// volLogReadEvery: a run that applies carried rows round after round reads
// the log at least this often (volCmdLogApply).
const volLogReadEvery = 5 * time.Second

// Rows of commands that arrived while a run went on, kept for its next
// rounds, at most (past them a command's rows are dropped: the log has them).
const (
	volLogCarriedMaxEntries = volLogReadMax
	volLogCarriedMaxBytes   = volLogReadDataMax
)

// keep holds on to a command's rows for the run's next round, unless the
// cursor is already past them or the run holds as many as it may. Under
// volLogMu.
func (r *volLogRun) keep(p volApplyTarget, cursor int64) bool {
	if len(p.Entries) == 0 || p.Last <= p.Prev || p.Last <= cursor {
		return false
	}
	n := 0
	for _, e := range p.Entries {
		n += len(e.Data)
	}
	if r.carriedN+len(p.Entries) > volLogCarriedMaxEntries || r.carriedB+n > volLogCarriedMaxBytes {
		return false
	}
	r.carried = append(r.carried, volLogCarried{prev: p.Prev, last: p.Last, entries: p.Entries, bytes: n})
	r.carriedN += len(p.Entries)
	r.carriedB += n
	return true
}

// take is the kept rows that follow on from the cursor after: those of the
// command whose range holds it, then of each kept command that starts at or
// before where the one before ended, and where the cursor goes after them.
// ok is false when none follows on (a gap, or none kept): the round reads
// the log. Kept rows the cursor is then past are dropped; rows past a gap
// stay, for a round after the log read that fills it. Under volLogMu.
func (r *volLogRun) take(after int64) (entries []volLogEntry, last int64, ok bool) {
	last = after
	if len(r.carried) == 0 {
		return nil, last, false
	}
	slices.SortFunc(r.carried, func(a, b volLogCarried) int { return cmp.Or(cmp.Compare(a.prev, b.prev), cmp.Compare(a.last, b.last)) })
	for _, c := range r.carried {
		if c.last <= last {
			continue
		}
		if c.prev > last {
			break
		}
		for _, e := range c.entries {
			if e.Seq > last && e.Seq <= c.last {
				entries = append(entries, e)
			}
		}
		last, ok = c.last, true
	}
	rest := r.carried[:0]
	r.carriedN, r.carriedB = 0, 0
	for _, c := range r.carried {
		if c.last > last {
			rest = append(rest, c)
			r.carriedN += len(c.entries)
			r.carriedB += c.bytes
		}
	}
	clear(r.carried[len(rest):])
	r.carried = rest
	return entries, last, ok
}

// volLogDefer keeps effs for the mount's next round, before anything a round
// deferred meanwhile.
func volLogDefer(mountID string, effs []*volLogEff) (dropped int) {
	if len(effs) == 0 {
		return 0
	}
	volLogMu.Lock()
	defer volLogMu.Unlock()
	all := append(effs, volLogPending[mountID]...)
	if len(all) > volLogPendingMax {
		// Drop the oldest, keeping the rest in order: a move or folder op
		// stays a barrier between the file changes around it.
		seqs := make([]int64, len(all))
		for i, e := range all {
			seqs[i] = e.last
		}
		slices.Sort(seqs)
		cut := seqs[len(all)-volLogPendingMax]
		kept := all[:0]
		for _, e := range all {
			if e.last >= cut && len(kept) < volLogPendingMax {
				kept = append(kept, e)
			}
		}
		dropped = len(all) - len(kept)
		all = kept
	}
	var data int
	for _, e := range all {
		if !e.Inline || e.Op != "put" {
			continue
		}
		if data += len(e.Data); data > volLogPendingDataMax {
			e.Inline, e.Data = false, nil
		}
	}
	volLogPending[mountID] = all
	return dropped
}

// volReadDriveLog reads the entries after seq `after`, page by page, up to
// volLogReadMax. last is the last seq read (served or not); more says
// entries remain.
func volReadDriveLog(ctx context.Context, mountID string, after int64) (entries []volLogEntry, last int64, more bool, err error) {
	last = after
	data := 0
	for {
		page, err := volGetDriveLog(ctx, mountID, last)
		if err != nil {
			return nil, after, false, err
		}
		entries = append(entries, page.Entries...)
		for _, e := range page.Entries {
			last = max(last, e.Seq)
			data += len(e.Data)
		}
		last = max(last, page.Last)
		if !page.More || len(page.Entries) == 0 && page.Last <= after {
			return entries, last, false, nil
		}
		if len(entries) >= volLogReadMax || data >= volLogReadDataMax {
			return entries, last, true, nil
		}
		after = last
	}
}

// volLogEff is the change at one path after folding a run of entries: the
// latest entry, applied over any version in bases.
type volLogEff struct {
	volLogEntry
	// bases: the versions ("" absent) the writer's chain went through
	// before the latest entry. A guest holding one of them takes the
	// latest; one holding anything else keeps its version.
	bases map[string]bool
	skip  bool  // entries the run cannot fold (two writers): left to the merge
	last  int64 // seq of the latest entry folded in
	first int64 // seq of the first entry folded in (the durable cursor stays below it)
}

// volLogFold folds entries (in seq order) per path, onto prev (a deferred
// round's folds, older than every entry). A later entry continues a path's
// chain only when its base is the version the chain ends at; an entry
// already folded (seq at or below the path's last) is dropped.
//
// Moves and folder ops (vol_drivelog_ns.go) are never folded: each stays
// in place, in seq order, and is a barrier to the paths it touches. A file
// entry folds into an eff before a barrier only when no barrier since
// touches its path, one of its folders or a path under it; otherwise it
// starts a new eff after them, so a put or del never crosses a move or
// folder op it depends on. volLogUnits then moves what does not conflict
// across the barriers.
func volLogFold(prev []*volLogEff, entries []volLogEntry) []*volLogEff {
	f := volLogFolder{latest: make(map[string]int, len(prev)+len(entries)), nsSeen: map[int64]bool{}}
	f.order = make([]*volLogEff, 0, len(prev)+len(entries))
	for _, e := range prev {
		if volLogNamespaceOp(e.Op) {
			if !f.nsSeen[e.Seq] {
				f.nsSeen[e.Seq] = true
				f.push(e)
			}
			continue
		}
		f.push(e)
	}
	for _, e := range entries {
		if volLogNamespaceOp(e.Op) {
			if !f.nsSeen[e.Seq] {
				f.nsSeen[e.Seq] = true
				f.push(&volLogEff{volLogEntry: e, last: e.Seq, first: e.Seq})
			}
			continue
		}
		if e.Path == "" || !volimg.ValidIndexPath(e.Path) || volimg.IsTransient(e.Path) || volLogNeverFast(e.Path) || (e.Op != "put" && e.Op != "del") {
			continue
		}
		i, ok := f.latest[e.Path]
		if ok && e.Seq <= f.order[i].last {
			continue
		}
		if !ok || f.crossed(e.Path, i) {
			f.push(&volLogEff{volLogEntry: e, bases: map[string]bool{e.BaseVid: true}, last: e.Seq, first: e.Seq})
			continue
		}
		cur := f.order[i]
		prevVid := ""
		if cur.Op == "put" {
			prevVid = cur.Vid
		}
		if e.BaseVid != prevVid {
			cur.skip = true
		}
		cur.bases[e.BaseVid] = true
		cur.volLogEntry = e
		cur.last = e.Seq
	}
	return f.order
}

type volLogFolder struct {
	order    []*volLogEff
	latest   map[string]int // file path -> index in order of its latest eff
	barriers []int          // indexes in order of the namespace ops
	nsSeen   map[int64]bool
}

func (f *volLogFolder) push(e *volLogEff) {
	f.order = append(f.order, e)
	if volLogNamespaceOp(e.Op) {
		f.barriers = append(f.barriers, len(f.order)-1)
	} else {
		f.latest[e.Path] = len(f.order) - 1
	}
}

// crossed reports a barrier after index i that touches p.
func (f *volLogFolder) crossed(p string, i int) bool {
	for k := len(f.barriers) - 1; k >= 0 && f.barriers[k] > i; k-- {
		if volLogNSTouches(f.order[f.barriers[k]].volLogEntry, p) {
			return true
		}
	}
	return false
}

// volLogNSTouches: the namespace op ns names p, one of p's folders, or a
// path under p.
func volLogNSTouches(ns volLogEntry, p string) bool {
	for _, q := range []string{ns.Path, ns.SrcPath} {
		if q != "" && (q == p || strings.HasPrefix(p, q+"/") || strings.HasPrefix(q, p+"/")) {
			return true
		}
	}
	return false
}

// volLogStep is one batch: removals and copies applied under one take of
// the file gate.
type volLogStep struct {
	dels, puts []*volLogEff
	ns         []*volLogEff // a run of moves and folder ops (stepNS), alone
}

// volLogPlan orders a fold into batches: removals and the small files
// appended since the cursor fresh first (newest first), then the ones
// earlier rounds put off (oldest first: a backlog drains in order, and an
// entry that missed its round is not passed over again by every newer
// one), then big files one at a time, smallest first. skipped counts the
// paths left to the merge.
func volLogPlan(effs []*volLogEff, fresh int64) (steps []volLogStep, skipped int) {
	var dels, small, big []*volLogEff
	for _, e := range effs {
		switch {
		case e.skip:
			skipped++
		case e.Op == "del":
			dels = append(dels, e)
		case e.Size <= volLogSmallFile:
			small = append(small, e)
		default:
			big = append(big, e)
		}
	}
	order := func(a, b *volLogEff) int {
		af, bf := a.last > fresh, b.last > fresh
		switch {
		case af != bf:
			if af {
				return -1
			}
			return 1
		case a.last != b.last && af:
			return cmp.Compare(b.last, a.last) // fresh: newest first
		case a.last != b.last:
			return cmp.Compare(a.last, b.last) // put off: oldest first
		}
		return cmp.Compare(a.Size, b.Size)
	}
	slices.SortStableFunc(dels, order)
	slices.SortStableFunc(small, order)
	slices.SortStableFunc(big, func(a, b *volLogEff) int {
		if af, bf := a.last > fresh, b.last > fresh; af != bf {
			if af {
				return -1
			}
			return 1
		}
		if a.Size != b.Size {
			return cmp.Compare(a.Size, b.Size)
		}
		return order(a, b)
	})
	for i := 0; i < len(small); {
		limit := volLogBatchFiles
		if i == 0 {
			limit = volLogFirstBatch
		}
		j, bytes := i, int64(0)
		for j < len(small) && j-i < limit && (j == i || bytes+small[j].Size <= volLogBatchBytes) {
			bytes += small[j].Size
			j++
		}
		steps = append(steps, volLogStep{puts: small[i:j]})
		i = j
	}
	for _, e := range big {
		steps = append(steps, volLogStep{puts: []*volLogEff{e}})
	}
	// Removals ride on the first batches (one guarded exec each).
	for k := 0; len(dels) > 0; k++ {
		d := dels[:min(volLogDelsPerStep, len(dels))]
		dels = dels[len(d):]
		if k < len(steps) {
			steps[k].dels = d
		} else {
			steps = append(steps, volLogStep{dels: d})
		}
	}
	return steps, skipped
}

func (s volLogStep) effs() []*volLogEff {
	if s.ns != nil {
		return slices.Clip(s.ns)
	}
	return append(slices.Clip(s.dels), s.puts...)
}

// volLogUnits orders a fold into steps. A move or folder op orders only the
// entries it conflicts with: two entries conflict when a path of one (a
// move has two) is a path of the other, one of its folders, or under it.
// Every entry goes into a slot, alternating a run of namespace ops (one
// stepNS: a guest exec, planned in order against the state the earlier ops
// leave) and a stretch of file changes (volLogPlan: removals, then small
// files fresh first, in batches). An entry's slot comes after the slot of
// every earlier entry it conflicts with (a namespace op may share one with
// a conflicting earlier namespace op: the run keeps their order), so
// conflicting entries keep their seq order and disjoint ones are moved
// together, across the moves and folder ops between them, into as few
// steps as their dependencies allow.
func volLogUnits(effs []*volLogEff, fresh int64) (steps []volLogStep, skipped int) {
	for k, s := range volLogSlots(effs) {
		switch {
		case len(s) == 0:
		case k%2 == 0:
			steps = append(steps, volLogStep{ns: s})
		default:
			st, sk := volLogPlan(s, fresh)
			steps, skipped = append(steps, st...), skipped+sk
		}
	}
	return steps, skipped
}

// volLogSlots places effs (fold order) in slots: even ones hold namespace
// ops, odd ones file changes, each in fold order. A file change goes to the
// lowest slot of its kind its conflicts allow (volLogUnits), so it lands as
// early as it may. A namespace op goes to the lowest allowed one that
// already holds entries when there is one: a new guest exec only when no
// existing one will do.
func volLogSlots(effs []*volLogEff) [][]*volLogEff {
	// Per path, the highest slot of an earlier namespace op and file change
	// at it (exact) or strictly under it (under); -1 none.
	type hi struct{ ns, file int }
	exact, under := map[string]*hi{}, map[string]*hi{}
	get := func(m map[string]*hi, p string) *hi {
		h := m[p]
		if h == nil {
			h = &hi{-1, -1}
			m[p] = h
		}
		return h
	}
	var slots [][]*volLogEff
	for _, e := range effs {
		ns := volLogNamespaceOp(e.Op)
		paths := []string{e.Path}
		if ns && e.SrcPath != "" && e.SrcPath != e.Path {
			paths = append(paths, e.SrcPath)
		}
		lo := 1
		if ns {
			lo = 0
		}
		after := func(h *hi) {
			if h == nil {
				return
			}
			if ns {
				lo = max(lo, h.ns, h.file+1)
			} else {
				lo = max(lo, h.ns+1, h.file+1)
			}
		}
		for _, p := range paths {
			after(exact[p])
			after(under[p])
			for d := volimg.ParentOf(p); d != ""; d = volimg.ParentOf(d) {
				after(exact[d])
			}
		}
		if ns == (lo%2 == 1) {
			lo++ // to a slot of its kind
		}
		slot := lo
		for k := lo; ns && k < len(slots); k += 2 {
			if len(slots[k]) > 0 {
				slot = k
				break
			}
		}
		for len(slots) <= slot {
			slots = append(slots, nil)
		}
		slots[slot] = append(slots[slot], e)
		bump := func(h *hi) {
			if ns {
				h.ns = max(h.ns, slot)
			} else {
				h.file = max(h.file, slot)
			}
		}
		for _, p := range paths {
			bump(get(exact, p))
			for d := volimg.ParentOf(p); d != ""; d = volimg.ParentOf(d) {
				bump(get(under, d))
			}
		}
	}
	return slots
}

// volLogApply applies folded entries to a live read/write drive mount, or a
// read-only view (vol_logapply_view.go), a batch at a time. Between batches, stop (new entries arrived) ends it: rest
// are the entries it did not get to, and on an error, the failed batch's too.
//
// fresh is the cursor before this round read the log: an entry past it
// (just appended) goes before the ones earlier rounds put off. st carries
// the run's applier and its hold of the file gate across rounds.
func volLogApply(ctx context.Context, st *volLogRunState, sandboxID, mountID string, effs []*volLogEff, fresh int64, stop func() bool) (rest []*volLogEff, n map[string]int, err error) {
	n = map[string]int{}
	t0 := time.Now()
	steps, skipped := volLogUnits(effs, fresh)
	n["skipped"] = skipped
	var first time.Duration
	done := 0
	defer func() {
		e := ""
		if err != nil {
			e = " err=" + err.Error()
		}
		var lag []int64
		if st.a != nil {
			lag, st.a.lag = st.a.lag, nil
		}
		log.Printf("[perf] %s volume.logapply %s paths=%d batches=%d/%d deferred=%d applied=%d kept=%d skipped=%d first=%s took=%s%s%s",
			sandboxID, mountID, len(effs), done, len(steps), len(rest), n["applied"], n["kept"], n["skipped"],
			first.Round(time.Millisecond), time.Since(t0).Round(time.Millisecond), volLogLagStat(lag), e)
	}()
	if len(steps) == 0 {
		return nil, n, nil
	}
	c := volClient()
	gw := volGW.Load()
	if c == nil || gw == nil {
		return effs, n, errVolUnavailable
	}
	mi, err := c.Mount(ctx, mountID, 0)
	if errors.Is(err, vold.ErrNotFound) {
		return nil, n, errVolMountGone
	}
	if err != nil {
		return effs, n, err
	}
	volLogRestore(mi)
	root := mi.MountPath
	view := volLogViewMount(mi)
	if view {
		// A read-only view: the log goes where its catch-ups go
		// (vol_logapply_view.go).
		root = volViewLogPath(ctx, sandboxID, mi)
	}
	if mi.SandboxID != sandboxID || mi.Closed || mi.SubPath != "" || (mi.ReadOnly || mi.View) && !view || root == "" {
		n["skipped"] += len(effs) - skipped
		n["notLive"] += len(effs) - skipped
		return nil, n, nil // not a live drive mount here the log applies to: nothing to do
	}
	a := st.a
	if a != nil && len(a.srcs) > volLogSrcsMax {
		a.srcs = map[string]*volLogSrc{} // a long run: drop the writers' commits read so far
	}
	if a == nil || a.gen != mi.Generation || a.g.root != root {
		// The run's first round, or the mount moved to a new disk since.
		a = &volLogApplier{c: c, gw: gw, sandboxID: sandboxID, mountID: mountID, gen: mi.Generation, org: mi.OrgID, volumeID: mi.VolumeID,
			srcs: map[string]*volLogSrc{}, gate: &st.gate, view: view}
		a.g = volGuestFS{sandboxID: sandboxID, root: root, stepHold: a.hold, logApplied: true}
		if view {
			a.g.stepHold, a.g.record = nil, a.recordView
		}
		a.g.noReplace, a.g.batchStage = volGuestStageCaps(ctx, sandboxID)
		st.a = a
	}
	a.n = n
	for k, s := range steps {
		if k > 1 && time.Since(t0) >= volLogFreshEvery && stop() {
			// New entries: the next round reads them and puts them first,
			// still holding the gate if this round had it.
			for _, r := range steps[k:] {
				rest = append(rest, r.effs()...)
			}
			return rest, n, nil
		}
		st.gate.between()
		step := a.step
		if s.ns != nil {
			step = a.stepNS
		}
		if a.view {
			step = a.stepView
		}
		if err := step(ctx, s); err != nil {
			st.gate.drop()
			for _, r := range steps[k:] {
				rest = append(rest, r.effs()...)
			}
			return rest, n, err
		}
		done++
		if k == 0 {
			first = time.Since(t0)
		}
	}
	return nil, n, nil
}

// volLogFreshEvery: how long a round applies its batches before it stops
// for entries appended meanwhile, and never before its second batch (the
// first is short, volLogFirstBatch). Stopping after every batch when the log
// never goes quiet (busy writers append several times a second) applied one
// small batch per round, re-read and re-folded everything left each time,
// and starved what was deferred: the backlog grew without bound. A first
// batch slower than this (a sync holding the file gate) did the same.
const volLogFreshEvery = 500 * time.Millisecond

// volLogSrcsMax: writers' commits a run keeps loaded across its rounds.
const volLogSrcsMax = 64

// volLogGateSlice: how long a change-log run keeps the file gate across its
// batches while a sync (or a pull, an unmount) waits for it.
const volLogGateSlice = time.Second

// volLogRunState is a volume.logapply run's, across its rounds: the applier
// (the mount, the guest's caps, the writers' commits read so far) and the
// file gate, once a batch took it.
type volLogRunState struct {
	a    *volLogApplier
	gate volLogGate
}

// volLogGate is a run's hold of its mount's file gate. A batch takes it
// (with priority) and the run keeps it for the batches that follow,
// reading new entries in between, so a burst of edits lands in one take
// instead of waiting out a sync's step per batch. It lets go between two
// batches once it has had it for volLogGateSlice while someone else waits,
// or a pull or an unmount wants the mount, and when the run ends.
type volLogGate struct {
	mountID string
	release func()
	since   time.Time
}

func (g *volLogGate) take() {
	if g.release == nil {
		g.release = volFileGateLog(g.mountID)
		g.since = time.Now()
	}
}

// between is called between two batches.
func (g *volLogGate) between() {
	if g.release == nil {
		return
	}
	fg := volFileGateOf(g.mountID)
	if volMountOpWanted(g.mountID) || time.Since(g.since) >= volLogGateSlice && fg.othersWaiting() {
		fg.unlockForOthers()
		g.release = nil
	}
}

func (g *volLogGate) drop() {
	if g.release != nil {
		g.release()
		g.release = nil
	}
}

// volGuestStageCaps reads the guest agent's capabilities once: noReplace
// (no replace_file: stage with write_file) and batch (stage_files). An agent
// that cannot say stages one file per call, as before.
func volGuestStageCaps(ctx context.Context, sandboxID string) (noReplace, batch bool) {
	caps, err := (volGuest{}).nativeCaps(ctx, sandboxID)
	if err != nil {
		return false, false
	}
	return !slices.Contains(caps, vold.GuestCap), slices.Contains(caps, volGuestStageCap)
}

type volLogSrc struct {
	idx *volimg.Index
	img *volimg.ImageMap
	err error
}

// volLogApplier carries one volLogApply's state across its batches.
type volLogApplier struct {
	c                  *vold.Client
	gw                 *volgw.Gateway
	g                  volGuestFS
	sandboxID, mountID string
	gen                int
	org, volumeID      string
	n                  map[string]int
	srcs               map[string]*volLogSrc // commitID ->
	gate               *volLogGate           // nil: each batch takes the gate itself
	view               bool                  // a read-only view (stepView)
	// lag: for each entry applied since the last [perf] line, how long
	// after its append it landed in the guest (ms).
	lag []int64
}

// noteLag records an applied entry's append-to-guest lag.
func (a *volLogApplier) noteLag(e *volLogEff) {
	if e.At > 0 {
		a.lag = append(a.lag, time.Now().UnixMilli()-e.At)
	}
}

// volLogLagStat is the [perf] line's lag summary: " lag=p50/max" in ms.
func volLogLagStat(lag []int64) string {
	if len(lag) == 0 {
		return ""
	}
	slices.Sort(lag)
	return fmt.Sprintf(" lag=%d/%dms", lag[len(lag)/2], lag[len(lag)-1])
}

// lockFiles takes the mount's file gate for a batch: through the run's hold
// when there is one, else for the batch alone. The batch reports the paths
// it may change (volLogTouch) before it changes any.
func (a *volLogApplier) lockFiles(paths []string) func() {
	if a.gate != nil {
		a.gate.take()
		volLogTouch(a.mountID, paths)
		a.leftovers()
		return func() {}
	}
	release := volFileGateLog(a.mountID)
	volLogTouch(a.mountID, paths)
	a.leftovers()
	return release
}

// leftovers, under the file gate, finishes what an earlier sync or batch of
// the mount left (volSyncLeftovers): its temp files and its unreported
// copies. Nothing else stages in the mount while the gate is held, so every
// temp file still on record is an orphan. A no-op when nothing is.
func (a *volLogApplier) leftovers() {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	a.g.dropStaged(ctx, a.mountID)
	volReadopt(ctx, a.c, a.mountID, a.gen)
}

// hold is a batch's commit hold: only from its records to its renames or
// removals, never while it stages. Its own deadline and a short lease: a
// hold whose answer was lost must not keep the writer's commits waiting for
// vold's full MaxHold.
func (a *volLogApplier) hold(ctx context.Context) (func(), error) {
	holder := fmt.Sprintf("%s%d", vold.StepHolderPrefix, volLogHolds.Add(1))
	hctx, cancel := context.WithTimeout(context.Background(), volLogHoldWait)
	defer cancel()
	if err := a.c.HoldAs(hctx, a.mountID, a.gen, holder, volLogHoldLease); err != nil {
		rctx, rcancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = a.c.HoldAs(rctx, a.mountID, a.gen, holder, 0)
		rcancel()
		if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
			return nil, fmt.Errorf("%w (%v)", errVolLogHoldBusy, err)
		}
		return nil, fmt.Errorf("logapply: hold commits: %w", err)
	}
	return func() {
		rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = a.c.HoldAs(rctx, a.mountID, a.gen, holder, 0)
	}, nil
}

// sources loads the writers' commits the puts name, in parallel.
func (a *volLogApplier) sources(ctx context.Context, puts []*volLogEff) {
	if len(puts) == 0 {
		return
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	st := a.gw.BlockStore()
	for _, e := range puts {
		if _, ok := a.srcs[e.Commit.CommitID]; ok {
			continue
		}
		s := &volLogSrc{}
		a.srcs[e.Commit.CommitID] = s
		ref := e.Commit
		wg.Add(1)
		go func() {
			defer wg.Done()
			idx, err := volimg.LoadIndex(ctx, st, a.org, a.volumeID, volimgRef(ref))
			var img *volimg.ImageMap
			if err == nil {
				img, err = volimg.LoadImage(ctx, st, a.org, a.volumeID, volimgRef(ref))
			}
			mu.Lock()
			s.idx, s.img, s.err = idx, img, err
			mu.Unlock()
		}()
	}
	wg.Wait()
}

// volLogPut is a put whose writer's version was found: its entry, where to
// read it, and (a small file) its bytes, read before the batch takes the
// file gate.
type volLogPut struct {
	eff  *volLogEff
	we   *volimg.Entry
	src  *volLogSrc
	body []byte
}

// prepare finds each put's version in its writer's commit, and reads the
// small ones. A version that cannot be read or is a SQLite database is
// left to the merge.
//
// An inline put carries its bytes and metadata: it needs no writer's commit
// (which may not even be recorded yet), only the same SQLite check.
func (a *volLogApplier) prepare(ctx context.Context, puts []*volLogEff) []*volLogPut {
	out := make([]*volLogPut, len(puts))
	var load []*volLogEff
	for i, e := range puts {
		we := e.inlineEntry()
		if we == nil {
			load = append(load, e)
			continue
		}
		if we.Size >= 16 && bytes.HasPrefix(e.Data, []byte(volSQLiteMagic)) {
			continue
		}
		body := e.Data
		if body == nil {
			body = []byte{}
		}
		out[i] = &volLogPut{eff: e, we: we, body: body}
	}
	a.sources(ctx, load)
	sem := make(chan struct{}, 16)
	var wg sync.WaitGroup
	for i, e := range puts {
		if e.inlineEntry() != nil {
			continue
		}
		s := a.srcs[e.Commit.CommitID]
		if s.err != nil {
			log.Printf("[host-agent] %s: logapply %s: commit %s: %v (left to the merge)", a.sandboxID, a.mountID, e.Commit.CommitID, s.err)
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer func() { <-sem; wg.Done() }()
			we := volLogWriterEntry(ctx, s.idx, e.volLogEntry)
			if we == nil || we.Type != volimg.TypeFile || we.Nlink > 1 {
				return
			}
			p := &volLogPut{eff: e, we: we, src: s}
			if we.Size <= volLogSmallFile {
				var b bytes.Buffer
				b.Grow(int(we.Size))
				if err := a.gw.Read(ctx, a.org, s.img, we, 0, int64(we.Size), &b); err != nil || uint64(b.Len()) != we.Size {
					return
				}
				if we.Size >= 100 && bytes.HasPrefix(b.Bytes(), []byte("SQLite format 3\x00")) {
					return
				}
				p.body = b.Bytes()
			} else if volLogIsSQLite(ctx, a.gw, a.org, s.img, we) {
				return
			}
			out[i] = p
		}()
	}
	wg.Wait()
	var ok []*volLogPut
	for _, p := range out {
		if p != nil {
			ok = append(ok, p)
		} else {
			a.n["skipped"]++
		}
	}
	return ok
}

// step applies one batch under the mount's file gate.
func (a *volLogApplier) step(ctx context.Context, s volLogStep) error {
	puts := a.prepare(ctx, s.puts)
	var paths []string
	for _, e := range s.dels {
		paths = append(paths, e.Path)
	}
	for _, p := range puts {
		paths = append(paths, p.eff.Path)
		if d := volimg.ParentOf(p.eff.Path); d != "" {
			paths = append(paths, d)
		}
	}
	if len(paths) == 0 {
		return nil
	}
	slices.Sort(paths) // a batch's files share folders: stat each once
	paths = slices.Compact(paths)
	defer a.lockFiles(paths)()
	c, n := a.c, a.n
	mi, err := c.Mount(ctx, a.mountID, 0)
	if errors.Is(err, vold.ErrNotFound) {
		return errVolMountGone
	}
	if err != nil {
		return err
	}
	if mi.SandboxID != a.sandboxID || mi.Closed || mi.Generation != a.gen {
		return fmt.Errorf("%w: mount %s is not live on %s", errVolMountGone, a.mountID, a.sandboxID)
	}
	// M may be a commit behind by the time the renames run; the guarded
	// renames and removals compare against the guest's own stat, so a change
	// the guest made meanwhile stays.
	mIdx, err := volimg.LoadIndex(ctx, a.gw.BlockStore(), a.org, a.volumeID, volimgRef(mi.BaseRef))
	if err != nil {
		return fmt.Errorf("logapply: mount index: %w", err)
	}
	locals, err := a.g.statAll(ctx, paths)
	if err != nil {
		return err
	}
	synced, _ := volSynced.LoadOrStore(a.mountID, map[string]volSyncedFile{})
	done := synced.(map[string]volSyncedFile)

	// over reports whether the guest holds a version the entry applies over
	// (false: it holds the latest already, or a version the merge decides).
	// relabels: copies the guest holds as the stream version an entry is
	// again (StreamVid): the same bytes, recorded under the entry's vid.
	var relabels []vold.AdoptEntry
	over := func(e *volLogEff, local volLocal) bool {
		cur, known := volLogCurOf(ctx, a.mountID, mIdx, done, e.Path, local)
		switch {
		case known && e.Op == "put" && cur == e.Vid, known && e.Op == "del" && cur == "" && !local.exists:
			return false // already there
		case known && e.Op == "put" && e.StreamVid != "" && cur == e.StreamVid && local.exists && !local.isDir && local.raw != "":
			relabels = append(relabels, vold.AdoptEntry{Path: e.Path, Vid: e.Vid, Size: local.size, MtimeMs: local.mtimeMs, Ino: local.ino, LogAt: time.Now().UnixMilli()})
			return false
		case !known || !e.bases[cur]:
			n["kept"]++ // the guest's own version, or another base: the merge decides
			return false
		}
		return true
	}

	var dels []volGuardOp
	delRec := map[string]volLogRec{}
	delEff := map[string]*volLogEff{}
	for _, e := range s.dels {
		local := locals[e.Path]
		if !over(e, local) {
			continue
		}
		if !local.exists || local.isDir || local.raw == "" {
			n["kept"]++
			continue
		}
		bv, _ := volimg.ParseULID(e.BaseVid)
		dels = append(dels, volGuardOp{del: true, path: e.Path, expect: local.guard()})
		delRec[e.Path] = volLogRec{op: "del", vid: bv}
		delEff[e.Path] = e
	}
	var items []volStageItem
	byEntry := map[*volimg.Entry]*volLogPut{}
	for _, p := range puts {
		e, local := p.eff, locals[p.eff.Path]
		if !over(e, local) {
			continue
		}
		if d := volimg.ParentOf(e.Path); d != "" {
			if pl := locals[d]; !pl.exists || !pl.isDir || pl.isLink {
				n["kept"]++ // the directory is gone here, or not one: the merge decides
				continue
			}
		}
		if local.exists && (local.isDir || local.raw == "") {
			n["kept"]++
			continue
		}
		expect := "MISSING"
		if local.exists {
			expect = local.guard()
		}
		items = append(items, volStageItem{path: e.Path, e: p.we, expect: expect})
		byEntry[p.we] = p
	}
	if len(dels) > 0 {
		// Recorded first, as copies are: a commit between a removal and its
		// record would send the removal back as this mount's own.
		gone := make([]vold.AdoptEntry, 0, len(dels))
		for _, d := range dels {
			gone = append(gone, vold.AdoptEntry{Path: d.path, Vid: volimg.VidString(delRec[d.path].vid), Gone: true, LogAt: time.Now().UnixMilli()})
		}
		release, err := a.hold(ctx)
		if err != nil {
			return err
		}
		if err := c.Adopt(ctx, a.mountID, a.gen, gone); err != nil {
			release()
			return fmt.Errorf("logapply: record removals: %w", err)
		}
		res, err := a.g.guarded(ctx, dels)
		release()
		if err != nil {
			return err
		}
		applied := map[string]volLogRec{}
		for i, r := range res {
			if r.done {
				n["applied"]++
				rec := delRec[dels[i].path]
				rec.at = time.Now()
				applied[dels[i].path] = rec
				delete(done, dels[i].path)
				a.noteLag(delEff[dels[i].path])
			} else {
				n["kept"]++
			}
		}
		volLogNote(a.mountID, applied)
	}
	if len(relabels) > 0 {
		release, err := a.hold(ctx)
		if err != nil {
			return err
		}
		err = c.Adopt(ctx, a.mountID, a.gen, relabels)
		release()
		if err != nil {
			return fmt.Errorf("logapply: record relabelled copies: %w", err)
		}
		recs := map[string]volLogRec{}
		for _, r := range relabels {
			vid, perr := volimg.ParseULID(r.Vid)
			if perr != nil {
				continue
			}
			done[r.Path] = volSyncedFile{vid: vid, raw: locals[r.Path].raw}
			recs[r.Path] = volLogRec{op: "put", vid: vid, at: time.Now()}
			n["applied"]++
		}
		volLogNote(a.mountID, recs)
	}
	if len(items) == 0 {
		return nil
	}
	cn, err := a.g.applyChunk(ctx, c, mi, items, func(e *volimg.Entry, w io.Writer) error {
		p := byEntry[e]
		if p.body != nil {
			_, err := w.Write(p.body)
			return err
		}
		volFromHead(ctx, c, mi, p.src.img, e)
		return a.gw.Read(ctx, a.org, p.src.img, e, 0, int64(e.Size), w)
	}, done)
	n["applied"], n["kept"] = n["applied"]+cn.applied, n["kept"]+cn.kept
	if err != nil {
		return err
	}
	recs := map[string]volLogRec{}
	for _, it := range items {
		if d, ok := done[it.path]; ok && d.vid == it.e.Vid {
			recs[it.path] = volLogRec{op: "put", vid: it.e.Vid, at: time.Now()}
			a.noteLag(byEntry[it.e].eff)
		}
	}
	volLogNote(a.mountID, recs)
	return nil
}

// volLogCurOf is the version the guest holds at a file path, when it is one
// this mount knows: what a sync or the log last wrote there (still exactly
// as written), nothing where the log removed it, or the mount's commit's
// version while the guest still has it untouched. A path the mount's index
// cannot answer for is known only by the first two.
func volLogCurOf(ctx context.Context, mountID string, mIdx *volimg.Index, done map[string]volSyncedFile, p string, local volLocal) (string, bool) {
	mE, inM, lerr := mIdx.Lookup(ctx, p)
	if lerr != nil || !inM {
		mE = nil
	}
	if d, ok := done[p]; ok && local.raw != "" && local.raw == d.raw {
		return volimg.VidString(d.vid), true
	}
	if r, ok := volLogRecFor(mountID, p); ok && r.op == "del" && !local.exists {
		return "", true
	}
	if mE != nil && mE.Type == volimg.TypeFile && local.raw != "" && local.matches(mE) {
		return volimg.VidString(mE.Vid), true
	}
	if mE == nil && !local.exists && lerr == nil {
		return "", true
	}
	return "", false
}

// volStageFileReq is one temp copy of a stage_files call.
type volStageFileReq struct {
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	Mode    uint32 `json:"mode,omitempty"`
	Own     bool   `json:"own,omitempty"`
	UID     int    `json:"uid,omitempty"`
	GID     int    `json:"gid,omitempty"`
	MtimeNs int64  `json:"mtime_ns,omitempty"`
	Sparse  bool   `json:"sparse,omitempty"`
}

// volStageBatchable: a chunk stage_files takes in one call.
func volStageBatchable(items []volStageItem) bool {
	if len(items) == 0 || len(items) > 1024 {
		return false
	}
	var total uint64
	for _, it := range items {
		if it.e.Size > volLogSmallFile {
			return false
		}
		total += it.e.Size
	}
	return total <= 2*volLogBatchBytes
}

// stageFiles stages a chunk's temp copies (guest-absolute abs) in one call,
// with head's owner, mode and mtime. It answers per file ("" staged); an
// error is the whole call's. read is called for each file in order, and
// must write exactly its size.
func (g volGuestFS) stageFiles(ctx context.Context, abs []string, items []volStageItem, read func(e *volimg.Entry, w io.Writer) error) ([]string, error) {
	files := make([]volStageFileReq, len(items))
	var total int64
	for i, it := range items {
		e := it.e
		var data uint64
		for _, x := range e.Extents {
			data += x.Len
		}
		files[i] = volStageFileReq{Path: abs[i], Size: int64(e.Size), Mode: volGuestMode(e.Mode), Own: e.UID != 0 || e.GID != 0,
			UID: int(e.UID), GID: int(e.GID), MtimeNs: e.MtimeNs, Sparse: data < e.Size}
		total += int64(e.Size)
	}
	body := func(w io.Writer) error {
		for _, it := range items {
			if it.e.Size == 0 {
				// Nothing to send. Not even an empty write: the guest may
				// have answered and hung up already, and a write then fails.
				continue
			}
			cw := &countWriter{w: w}
			if err := read(it.e, cw); err != nil {
				return err
			}
			if cw.n != int64(it.e.Size) {
				return fmt.Errorf("stage %s: read %d of %d bytes", it.path, cw.n, it.e.Size)
			}
		}
		return nil
	}
	timeout := 30*time.Second + time.Duration(total/(8<<20))*time.Second
	r, err := g.call(ctx, volGuestFileReq{Op: "stage_files", Files: files, Size: total}, body, timeout)
	if err != nil {
		return nil, err
	}
	if !r.OK {
		return nil, fmt.Errorf("guest stage_files: %s", r.Error)
	}
	if len(r.Results) != len(items) {
		return nil, fmt.Errorf("guest stage_files: %d answers for %d files", len(r.Results), len(items))
	}
	return r.Results, nil
}

// volLogMergeSyncAfter is how long the log of a mount stays quiet, after a
// run that left entries to the merge, before the mount is synced (a
// variable for tests).
var volLogMergeSyncAfter = 10 * time.Second

var (
	volLogMergeMu    sync.Mutex
	volLogMergeSyncs = map[string]*time.Timer{}
)

// volLogMergeSync syncs the mount once its log has been quiet for
// volLogMergeSyncAfter after a run that left entries to the merge: kept (the
// guest held a version the entry's chain did not start from), skipped (two
// writers, or a version it could not read) or dropped (past what a mount
// keeps). Each such run starts the wait again; on (false) a mount that
// ended, the wait is dropped.
//
// What the log leaves undone is the sync's to settle, and a sync runs only
// when head moves: once the writers go quiet, a copy the log placed after
// the mount's last sync, whose removal (or newer version) the log then did
// not apply, stayed for good, with the mount at head. The sync commits first,
// so its diff of that commit against head holds the copy, and it removes or
// replaces it exactly as it would any other mount's change: only while the
// guest still holds the copy as committed, never a file the guest wrote.
func volLogMergeSync(sandboxID, mountID string, on bool) {
	volLogMergeMu.Lock()
	defer volLogMergeMu.Unlock()
	if t := volLogMergeSyncs[mountID]; t != nil {
		t.Stop()
		delete(volLogMergeSyncs, mountID)
	}
	if !on {
		return
	}
	run := volSyncRetryRun // read here, not when the timer fires
	var t *time.Timer
	t = time.AfterFunc(volLogMergeSyncAfter, func() {
		volLogMergeMu.Lock()
		if volLogMergeSyncs[mountID] == t {
			delete(volLogMergeSyncs, mountID)
		}
		volLogMergeMu.Unlock()
		run(sandboxID, mountID)
	})
	volLogMergeSyncs[mountID] = t
}
