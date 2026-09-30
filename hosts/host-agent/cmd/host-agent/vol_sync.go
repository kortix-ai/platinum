package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Drive-mode sync (volume.sync): bring a live mount up to the volume's head
// without swapping its disk.
//
//  1. Commit what the mount holds and wait for its merge, so head contains
//     it (a drive volume's merge keeps both versions of a file two writers
//     changed). M is the image the guest shows after that commit.
//  2. Diff M against head H. Every difference is someone else's change, or
//     a conflict copy of ours the merge placed beside a newer version.
//  3. Apply it inside the guest, file by file, through the agent's own file
//     verbs: atomic replace, mkdir, delete. Nothing is unmounted, so open
//     files and working directories never block it.
//  4. A path the guest changed after the commit in step 1 (it no longer
//     matches M) is the user's newer work: a delete leaves it, and a write
//     moves it aside to a conflict name before writing head's version.
//  5. Every file written is recorded with vold as a copy of head's version
//     (Adopt), so the mount's next commit neither re-sends it as its own
//     change nor lets it replace anything newer.

// volSyncRuns is the sync running on each mount. One runs at a time, and a
// sync that arrives meanwhile does not wait behind it: it asks the running
// one for another pass and finishes at once. Waiting, a burst of head moves
// queued one sync per move, each held its sandbox busy (a delete of it was
// deferred until the last gave up) and each spent the 2-minute timeout in
// line. A pass reads the newest head, so one more pass covers the burst.
var (
	volSyncMu   sync.Mutex
	volSyncRuns = map[string]*volSyncRun{}
)

type volSyncRun struct {
	sandboxID string
	cancel    context.CancelFunc
	again     bool // another sync arrived while this one ran
	ended     bool // the sandbox's delete cancelled it
}

// volSyncMaxPasses bounds one run under a steady stream of head moves; a
// mount still behind after it is left to the next move or the reconcile.
const volSyncMaxPasses = 3

// volSynced is, per mount, what the last sync wrote at each path: head's
// vid and the file's stat line right after. A path that still has both is
// already head's version, and is not written again. (The diff runs from the
// mount's last commit, which a sync's own writes may not be in yet.)
var volSynced sync.Map // mountID -> map[string]volSyncedFile

type volSyncedFile struct {
	vid [16]byte
	raw string
}

func volCmdSync(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID string `json:"sandboxId"`
		MountID   string `json:"mountId"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil || p.MountID == "" {
		return nil, fmt.Errorf("volume.sync: invalid payload")
	}
	volSyncMu.Lock()
	if r := volSyncRuns[p.MountID]; r != nil {
		r.again = true
		volSyncMu.Unlock()
		return map[string]any{"coalesced": true}, nil
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	run := &volSyncRun{sandboxID: p.SandboxID, cancel: cancel}
	volSyncRuns[p.MountID] = run
	volSyncMu.Unlock()
	defer func() {
		volSyncMu.Lock()
		delete(volSyncRuns, p.MountID)
		volSyncMu.Unlock()
	}()
	var res map[string]any
	var err error
	for pass := 1; ; pass++ {
		res, err = volSync(ctx, p.SandboxID, p.MountID)
		volSyncMu.Lock()
		again := run.again && !run.ended && pass < volSyncMaxPasses
		run.again = false
		ended := run.ended
		volSyncMu.Unlock()
		if ended {
			// The delete commits and closes the mount itself.
			return map[string]any{"skipped": "sandbox_deleting"}, nil
		}
		if !again {
			break
		}
	}
	if err != nil && volMountGone(p.MountID) {
		// The sandbox stopped or was deleted while this sync waited or ran:
		// its close committed what the mount held and ended it (or left it
		// flushing), and the next start mounts at head. Nothing is behind.
		log.Printf("[host-agent] %s: volume.sync %s: mount ended under the sync (%v); nothing to sync", p.SandboxID, p.MountID, err)
		return map[string]any{"skipped": "mount_ended"}, nil
	}
	return res, err
}

// volCancelSyncs cancels the syncs running on a sandbox's mounts, for its
// delete, and reports whether there were any.
func volCancelSyncs(sandboxID string) bool {
	volSyncMu.Lock()
	defer volSyncMu.Unlock()
	found := false
	for _, r := range volSyncRuns {
		if r.sandboxID == sandboxID {
			r.ended = true
			r.cancel()
			found = true
		}
	}
	return found
}

// volMountGone reports whether vold no longer serves the mount to a VM:
// forgotten (a clean close retires it at once) or closed and flushing.
func volMountGone(mountID string) bool {
	c := volClient()
	if c == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	mi, err := c.Mount(ctx, mountID, 0)
	return errors.Is(err, vold.ErrNotFound) || (err == nil && mi.Closed)
}

// volSyncUnsettledMsg is the retryable give-up of a sync whose mount's own
// commit is still merging; buildfault.go keeps it from paging.
const volSyncUnsettledMsg = "sync: this mount's last commit is still merging; retrying"

// volSyncTimeout bounds one sync end to end: a sync that cannot finish
// (a merge that does not land, a guest that does not answer) gives up and
// the next head move or the minute reconcile tries again.
const volSyncTimeout = 2 * time.Minute

func volSync(ctx context.Context, sandboxID, mountID string) (map[string]any, error) {
	ctx, cancel := context.WithTimeout(ctx, volSyncTimeout)
	defer cancel()
	steps := newVolSteps()
	var applied, conflicts, kept int
	defer func() {
		log.Printf("[perf] %s volume.sync %s applied=%d conflicts=%d kept=%d%s", sandboxID, mountID, applied, conflicts, kept, steps)
	}()
	c := volClient()
	gw := volGW.Load()
	if c == nil || gw == nil {
		return nil, errVolUnavailable
	}
	mi, err := c.Mount(ctx, mountID, 0)
	if err != nil {
		return nil, err
	}
	if mi.SandboxID != sandboxID || mi.Closed {
		return nil, fmt.Errorf("mount %s is not live on %s", mountID, sandboxID)
	}
	if mi.ReadOnly {
		// Nothing to push. A read-only view catches up file by file under the
		// guest's feet; a mount shown in place can only swap its disk.
		return volSyncView(ctx, sandboxID, mi, steps, &applied)
	}

	// 1. Commit, and wait for it to be in head. Always: the device can look
	// clean while the guest still holds writes in its page cache, and the
	// commit's guest sync is what brings them down (a no-op commit is cheap).
	m := mi.BaseRef
	res, err := c.Commit(ctx, mountID, mi.Generation, vold.CommitOpts{Reason: "sync", WaitMerge: true})
	if err != nil {
		return nil, err
	}
	if res.Ref != nil {
		m = *res.Ref
	}
	steps.mark("commit")
	// Head must contain M: a commit of this mount still waiting to merge
	// (a background commit, or one before it) would make the mount's newest
	// files read as deleted by head. Wait for them; the next head move or
	// the minute reconcile retries a sync that gives up.
	hr, err := (volCP{}).AwaitSettledHead(ctx, mountID, 20*time.Second)
	if err != nil || hr.Head.ImageSha == "" {
		return nil, fmt.Errorf("sync: head: %v", err)
	}
	if hr.Unsettled {
		return nil, &vold.CodedError{Code: "commit_failed", Msg: volSyncUnsettledMsg, Retryable: true}
	}
	h := hr.Head
	out := map[string]any{"mountedCommitId": h.CommitID, "applied": 0, "conflicts": 0}
	if h.CommitID == m.CommitID || h.IndexSha == m.IndexSha {
		return out, nil
	}
	steps.mark("head")

	// 2. What head has that the guest does not.
	st := gw.BlockStore()
	mIdx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(m))
	if err != nil {
		return nil, fmt.Errorf("sync: mount index: %w", err)
	}
	hIdx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(h))
	if err != nil {
		return nil, fmt.Errorf("sync: head index: %w", err)
	}
	_ = volimg.PrefetchDiff(ctx, mIdx, hIdx)
	changes, err := volimg.Diff(ctx, mIdx, hIdx)
	if err != nil {
		return nil, fmt.Errorf("sync: diff: %w", err)
	}
	steps.mark("diff")
	if len(changes) == 0 {
		return out, nil
	}
	var hImg *volimg.ImageMap
	img := func() (*volimg.ImageMap, error) {
		if hImg == nil {
			x, err := volimg.LoadImage(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(h))
			if err != nil {
				return nil, err
			}
			hImg = x
		}
		return hImg, nil
	}

	// 3/4. Apply: deletes deepest first, then writes shallowest first. No
	// commit starts meanwhile: one would capture a write's temp file.
	if err := c.Hold(ctx, mountID, mi.Generation, vold.MaxHold); err != nil {
		return nil, fmt.Errorf("sync: hold commits: %w", err)
	}
	defer func() {
		rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = c.Hold(rctx, mountID, mi.Generation, 0)
	}()
	g := volGuestFS{sandboxID: sandboxID, root: mi.MountPath}
	var dels, writes []volimg.Change
	for _, ch := range changes {
		if ch.Path == "" || !volimg.ValidIndexPath(ch.Path) || volimg.IsTransient(ch.Path) {
			continue
		}
		if ch.Del {
			dels = append(dels, ch)
		} else {
			writes = append(writes, ch)
		}
	}
	sort.SliceStable(dels, func(i, j int) bool { return volimg.Depth(dels[i].Path) > volimg.Depth(dels[j].Path) })
	sort.SliceStable(writes, func(i, j int) bool { return volimg.Depth(writes[i].Path) < volimg.Depth(writes[j].Path) })

	// One batched stat for every path the sync may touch.
	var paths []string
	for _, ch := range changes {
		paths = append(paths, ch.Path)
	}
	locals, err := g.statAll(ctx, paths)
	if err != nil {
		return nil, err
	}
	// Files are removed and replaced by one guarded batch per sync (see
	// volGuardedOps): each op re-checks the path right before it acts, so a
	// write the guest makes meanwhile is never thrown away.
	var fileDels []volGuardOp
	for _, ch := range dels {
		local := locals[ch.Path]
		if local.exists && local.matches(ch.B) && !local.isDir && local.raw != "" {
			fileDels = append(fileDels, volGuardOp{del: true, path: ch.Path, expect: local.raw})
		}
	}
	if res, err := g.guarded(ctx, fileDels); err != nil {
		return nil, err
	} else {
		for _, r := range res {
			if r.done {
				applied++
			} else {
				kept++
			}
		}
	}
	for _, ch := range dels {
		local := locals[ch.Path]
		if !local.exists || (!local.isDir && local.raw != "") {
			continue // absent, or a file the batch above decided
		}
		if !local.matches(ch.B) {
			kept++ // changed here since the commit: the user's newer work stays
			continue
		}
		if err := g.remove(ctx, ch.Path, ch.B.Type == volimg.TypeDir); err != nil {
			// A directory that gained files here keeps them.
			log.Printf("[host-agent] %s: sync %s: keep %s: %v", sandboxID, mountID, ch.Path, err)
			kept++
			continue
		}
		applied++
	}
	var adopt []vold.AdoptEntry
	var fileWrites []volGuardOp
	var fileVids [][16]byte
	synced, _ := volSynced.LoadOrStore(mountID, map[string]volSyncedFile{})
	done := synced.(map[string]volSyncedFile)
	for _, ch := range writes {
		e := ch.M
		local := locals[ch.Path]
		if d, ok := done[ch.Path]; ok && e.Type == volimg.TypeFile && d.vid == e.Vid && local.raw != "" && local.raw == d.raw {
			continue // already head's version, untouched since
		}
		if e.Type == volimg.TypeFile && (!local.exists || !local.isDir) && (local.raw != "" || !local.exists) {
			// Staged now, swapped in by the guarded batch below.
			x, err := img()
			if err != nil {
				return nil, fmt.Errorf("sync: head image: %w", err)
			}
			tmp, err := g.stage(ctx, ch.Path, e, func(w io.Writer) error {
				return gw.Read(ctx, mi.OrgID, x, e, 0, int64(e.Size), w)
			})
			if err != nil {
				return nil, err
			}
			expect := "MISSING"
			if local.exists {
				expect = local.raw
				if !local.matches(ch.B) {
					expect = "" // changed since the commit: the guest's version goes aside
				}
			}
			fileWrites = append(fileWrites, volGuardOp{path: ch.Path, tmp: tmp, expect: expect, aside: volConflictName(ch.Path)})
			fileVids = append(fileVids, e.Vid)
			continue
		}
		if local.exists && !local.matches(ch.B) {
			if local.isDir && e.Type == volimg.TypeDir {
				continue // both have the directory
			}
			if local.isDir {
				kept++ // a file over a directory the user fills: leave it
				continue
			}
			// The user changed this path after the commit: keep their
			// version under a conflict name, then write head's.
			if err := g.moveAside(ctx, ch.Path); err != nil {
				return nil, err
			}
			conflicts++
		} else if local.exists && local.isDir != (e.Type == volimg.TypeDir) {
			// Head turned a path the guest left alone from a file into a
			// directory or back: clear it first. A directory that still
			// holds the guest's own files is left as it is.
			if err := g.remove(ctx, ch.Path, local.isDir); err != nil {
				log.Printf("[host-agent] %s: sync %s: keep %s: %v", sandboxID, mountID, ch.Path, err)
				kept++
				continue
			}
		}
		switch e.Type {
		case volimg.TypeDir:
			if err := g.mkdir(ctx, ch.Path, e); err != nil {
				return nil, err
			}
		case volimg.TypeSymlink:
			if err := g.symlink(ctx, ch.Path, e.Target); err != nil {
				return nil, err
			}
		case volimg.TypeFile:
			x, err := img()
			if err != nil {
				return nil, fmt.Errorf("sync: head image: %w", err)
			}
			a, err := g.writeFile(ctx, ch.Path, e, func(w io.Writer) error {
				return gw.Read(ctx, mi.OrgID, x, e, 0, int64(e.Size), w)
			})
			if err != nil {
				return nil, err
			}
			adopt = append(adopt, a)
		default:
			continue // devices, fifos and sockets are not synced
		}
		applied++
	}
	if res, err := g.guarded(ctx, fileWrites); err != nil {
		return nil, err
	} else {
		for i, r := range res {
			switch {
			case !r.done:
				kept++
				continue
			case r.movedAside:
				conflicts++
			}
			applied++
			adopt = append(adopt, vold.AdoptEntry{Path: fileWrites[i].path, Vid: volimg.VidString(fileVids[i]), Size: r.size, MtimeMs: r.mtimeMs})
			if r.raw != "" {
				done[fileWrites[i].path] = volSyncedFile{vid: fileVids[i], raw: r.raw}
			}
		}
	}
	steps.mark("apply")

	// 5. The copies are head's versions, not this writer's changes.
	if len(adopt) > 0 {
		if err := c.Adopt(ctx, mountID, mi.Generation, adopt); err != nil {
			return nil, fmt.Errorf("sync: adopt: %w", err)
		}
	}
	volReport(sandboxID, mountID, vold.MountReport{State: "mounted", Generation: mi.Generation, MountedCommitID: h.CommitID,
		BaseCommitID: mi.BaseCommitID, DeviceID: mi.Device.CHID, Serial: mi.Device.Serial})
	out["applied"], out["conflicts"] = applied, conflicts
	return out, nil
}

// volSyncView brings a read-only view up to head. The guest shows the mount
// through a read-only bind of a writable private mount (the view path); head's
// changes are written there the way a drive-mode sync writes a read/write
// mount, except that nothing is committed and nothing the guest holds is
// weighed against them: nobody writes to a read-only mount, so head's version
// always wins.
//
//   - A changed file is staged beside its path and renamed over it: it is
//     never missing, an open copy keeps reading the version it opened, and a
//     process with its cwd inside sees the new one. Nothing waits for holders.
//   - What the view shows is vold's MountedCommit for the generation; the
//     diff runs from there, and it moves only once every change is in, so a
//     sync that fails part way is redone whole by the next one.
func volSyncView(ctx context.Context, sandboxID string, mi vold.MountInfo, steps *volSteps, applied *int) (map[string]any, error) {
	mountID := mi.MountID
	if !mi.View || mi.Device.ReadOnly {
		return volPullView(ctx, sandboxID, mountID)
	}
	g := volGuest{}
	// Idempotent: this is the guest saying where the view is, or that the
	// disk is mounted in place (its agent predates views).
	_, view, err := g.MountView(ctx, sandboxID, volGuestMountReq(mi.MountPath, true, true, mi.Device))
	if err != nil {
		return nil, fmt.Errorf("sync: %w", err)
	}
	if view == "" {
		return volPullView(ctx, sandboxID, mountID)
	}
	// One device change at a time: an explicit pull swaps this disk.
	lk, _ := volPullLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	lk.(*sync.Mutex).Lock()
	defer lk.(*sync.Mutex).Unlock()
	c := volClient()
	gw := volGW.Load()
	if c == nil || gw == nil {
		return nil, errVolUnavailable
	}
	if cur, err := c.Mount(ctx, mountID, 0); err != nil {
		return nil, err
	} else if cur.Generation != mi.Generation || cur.Closed {
		return nil, &vold.CodedError{Code: "commit_failed", Msg: "sync: the mount changed device meanwhile; retrying", Retryable: true}
	} else {
		mi = cur
	}
	hr, err := (volCP{}).AwaitHead(ctx, mountID, "", 0)
	if err != nil || hr.Head.ImageSha == "" {
		return nil, fmt.Errorf("sync: head: %v", err)
	}
	h, shown := hr.Head, mi.Mounted
	if shown.ImageSha == "" {
		shown = mi.BaseRef
	}
	steps.mark("head")
	report := func() {
		volReport(sandboxID, mountID, vold.MountReport{State: "mounted", Generation: mi.Generation, MountedCommitID: shown.CommitID,
			BaseCommitID: mi.BaseCommitID, DeviceID: mi.Device.CHID, Serial: mi.Device.Serial})
	}
	out := map[string]any{"mountedCommitId": shown.CommitID, "applied": 0, "conflicts": 0}
	if h.CommitID == shown.CommitID || h.IndexSha == shown.IndexSha {
		report() // clears an error an earlier attempt left
		return out, nil
	}

	st := gw.BlockStore()
	sIdx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(shown))
	if err != nil {
		return nil, fmt.Errorf("sync: view index: %w", err)
	}
	hIdx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(h))
	if err != nil {
		return nil, fmt.Errorf("sync: head index: %w", err)
	}
	_ = volimg.PrefetchDiff(ctx, sIdx, hIdx)
	changes, err := volimg.Diff(ctx, sIdx, hIdx)
	if err != nil {
		return nil, fmt.Errorf("sync: diff: %w", err)
	}
	steps.mark("diff")

	// Deletes deepest first, then directories shallowest first (batch 1);
	// files are staged into the directories that now exist, then renamed
	// into place with the symlinks (batch 2).
	//
	// SQLite: a database never pairs with the other version of its -wal or
	// -journal. When both change, the old sidecar goes in batch 1 (the
	// database alone is its last checkpoint) and the new one lands after the
	// database. "-shm" is never touched: readers map it and SQLite rebuilds it.
	var dels, writes []volimg.Change
	fileChanged := map[string]bool{}
	for _, ch := range changes {
		if ch.Path == "" || !volimg.ValidIndexPath(ch.Path) || volimg.IsTransient(ch.Path) || strings.HasSuffix(ch.Path, "-shm") {
			continue
		}
		if ch.Del {
			dels = append(dels, ch)
		} else {
			writes = append(writes, ch)
			fileChanged[ch.Path] = ch.M.Type == volimg.TypeFile
		}
	}
	pairedSidecar := func(p string) bool {
		for _, s := range []string{"-wal", "-journal"} {
			if strings.HasSuffix(p, s) && fileChanged[strings.TrimSuffix(p, s)] {
				return true
			}
		}
		return false
	}
	sort.SliceStable(dels, func(i, j int) bool { return volimg.Depth(dels[i].Path) > volimg.Depth(dels[j].Path) })
	sort.SliceStable(writes, func(i, j int) bool { return volimg.Depth(writes[i].Path) < volimg.Depth(writes[j].Path) })
	var first, second []volApplyOp
	var files []*volimg.Entry
	for _, ch := range dels {
		first = append(first, volApplyOp{Op: "rm", Path: ch.Path})
	}
	for _, ch := range writes {
		if fileChanged[ch.Path] && pairedSidecar(ch.Path) {
			first = append(first, volApplyOp{Op: "rm", Path: ch.Path})
		}
	}
	for _, ch := range writes {
		e := ch.M
		switch e.Type {
		case volimg.TypeDir:
			first = append(first, volApplyOp{Op: "mkdir", Path: ch.Path, Mode: e.Mode & 0o7777, UID: int(e.UID), GID: int(e.GID)})
		case volimg.TypeSymlink:
			second = append(second, volApplyOp{Op: "symlink", Path: ch.Path, Target: e.Target, UID: int(e.UID), GID: int(e.GID)})
		case volimg.TypeFile:
			files = append(files, e)
		default:
			continue // devices, fifos and sockets are not synced
		}
		*applied++
	}
	*applied += len(dels)
	failed := 0
	apply := func(ops []volApplyOp) error {
		const chunk = 512
		for i := 0; i < len(ops); i += chunk {
			part := ops[i:min(i+chunk, len(ops))]
			res, err := g.Apply(ctx, sandboxID, view, part)
			if err != nil {
				return err
			}
			for j, r := range res {
				if r != "" {
					failed++
					log.Printf("[host-agent] %s: sync %s: %s %s: %s", sandboxID, mountID, part[j].Op, part[j].Path, r)
				}
			}
		}
		return nil
	}
	if err := apply(first); err != nil {
		return nil, fmt.Errorf("sync: %w", err)
	}
	var x *volimg.ImageMap
	if len(files) > 0 {
		if x, err = volimg.LoadImage(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(h)); err != nil {
			return nil, fmt.Errorf("sync: head image: %w", err)
		}
	}
	gfs := volGuestFS{sandboxID: sandboxID, root: view}
	var staged []string
	dropStaged := func() {
		if len(staged) == 0 {
			return
		}
		ops := make([]volApplyOp, len(staged))
		for i, p := range staged {
			ops[i] = volApplyOp{Op: "rm", Path: p}
		}
		rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = g.Apply(rctx, sandboxID, view, ops)
	}
	for i, e := range files {
		tmp := volimg.Join(volimg.ParentOf(e.Path), fmt.Sprintf(".pt-repl.view%x-%d.tmp", time.Now().UnixNano(), i))
		timeout := 30*time.Second + time.Duration(e.Size/(8<<20))*time.Second
		r, err := gfs.call(ctx, volGuestFileReq{Op: "replace_file", Path: gfs.abs(tmp), Size: int64(e.Size), Mode: e.Mode & 0o7777}, func(w io.Writer) error {
			return gw.Read(ctx, mi.OrgID, x, e, 0, int64(e.Size), w)
		}, timeout)
		if err == nil && !r.OK {
			err = fmt.Errorf("guest write %s: %s", e.Path, r.Error)
		}
		if err != nil {
			dropStaged()
			return nil, fmt.Errorf("sync: %w", err)
		}
		staged = append(staged, tmp)
		second = append(second, volApplyOp{Op: "rename", Path: e.Path, From: tmp, Mode: e.Mode & 0o7777, UID: int(e.UID), GID: int(e.GID), MtimeNs: e.MtimeNs})
	}
	// A database's new -wal or -journal lands after the database.
	sort.SliceStable(second, func(i, j int) bool { return !pairedSidecar(second[i].Path) && pairedSidecar(second[j].Path) })
	steps.mark("stage")
	if err := apply(second); err != nil {
		dropStaged()
		return nil, fmt.Errorf("sync: %w", err)
	}
	steps.mark("apply")
	if failed > 0 {
		// The view stays at what it showed: the next sync diffs from there
		// and writes every change again.
		return nil, fmt.Errorf("sync: %d of %d changes could not be applied to the read-only view", failed, len(first)+len(second))
	}
	if err := c.SetMounted(ctx, mountID, mi.Generation, h); err != nil {
		return nil, fmt.Errorf("sync: record the view's commit: %w", err)
	}
	shown = h
	report()
	out["mountedCommitId"], out["applied"] = h.CommitID, *applied
	return out, nil
}

// volPullView is the catch-up of a read-only mount that is not a view (an
// older agent mounted it in place, or its device predates views): a disk
// swap, which waits for its open files. The new generation is opened as a
// view, so the swap happens once.
func volPullView(ctx context.Context, sandboxID, mountID string) (map[string]any, error) {
	out, err := volPullOpts(ctx, sandboxID, mountID, nil, true)
	var ce *vold.CodedError
	if errors.As(err, &ce) && ce.Code == "volume_busy" {
		// Said on the mount (its error) until a catch-up lands: without it
		// the mount reads as mounted and current while it stays behind.
		return nil, &vold.CodedError{Code: ce.Code, Holders: ce.Holders,
			Msg: "this read-only mount is behind the volume's head until these let go of it: " + volHoldersText(ce.Holders)}
	}
	return out, err
}

// volHoldersText names the first few holders of a mount for a person.
func volHoldersText(hs []vold.Holder) string {
	var parts []string
	for i, h := range hs {
		if i == 5 {
			parts = append(parts, fmt.Sprintf("and %d more", len(hs)-5))
			break
		}
		if h.Pid > 0 {
			parts = append(parts, fmt.Sprintf("%s (pid %d, %s %s)", h.Comm, h.Pid, h.Kind, h.Path))
		} else {
			parts = append(parts, fmt.Sprintf("%s %s", h.Kind, h.Path))
		}
	}
	if len(parts) == 0 {
		return "open files"
	}
	return strings.Join(parts, ", ")
}

// volGuestFS drives the in-VM agent's file verbs under one mount path.
type volGuestFS struct {
	sandboxID string
	root      string
}

type volLocal struct {
	exists, isDir bool
	size, mtimeMs int64
	// From the batched stat: the inode and the mtime in nanoseconds (0: not
	// known, the per-file stat only gives milliseconds).
	ino     uint64
	mtimeNs int64
	// raw is the batched stat line, the exact state the guarded batch
	// compares against ("" when only the per-file stat answered).
	raw string
	// A symlink (batched stat only) and where it points.
	isLink bool
	target string
}

// matches reports whether the guest still holds exactly what the index
// entry describes (nil: the path did not exist). With the inode and the
// nanosecond mtime it cannot mistake an edit for the committed file: a write
// in place moves the mtime, and a replace makes a new inode.
func (l volLocal) matches(e *volimg.Entry) bool {
	if e == nil {
		return !l.exists
	}
	if !l.exists || l.isDir != (e.Type == volimg.TypeDir) {
		return false
	}
	if l.isLink || (l.raw != "" && e.Type == volimg.TypeSymlink) {
		// A link is its target. The sync writes head's links without
		// adopting them, so the inode and mtime are this guest's own and
		// never head's: compared, every copied link read as the user's
		// newer work and went aside as a conflict.
		return l.isLink && e.Type == volimg.TypeSymlink && l.target == e.Target
	}
	if l.isDir {
		return true
	}
	if l.size != int64(e.Size) {
		return false
	}
	if l.mtimeNs != 0 {
		return l.mtimeNs == e.MtimeNs && l.ino == e.Ino
	}
	return l.mtimeMs == e.MtimeNs/1_000_000
}

// statAll stats every path in one exec: size, inode, type and the full
// mtime. A guest without GNU or busybox stat falls back to stat_file.
func (g volGuestFS) statAll(ctx context.Context, paths []string) (map[string]volLocal, error) {
	out := make(map[string]volLocal, len(paths))
	if len(paths) == 0 {
		return out, nil
	}
	const chunk = 400
	for i := 0; i < len(paths); i += chunk {
		part := paths[i:min(i+chunk, len(paths))]
		// A symlink's line gets "|<target>" appended; raw stays the stat
		// part, which is what the guarded batch compares.
		args := []string{"sh", "-c", `for p in "$@"; do l=$(stat -c '%s|%i|%F|%y' -- "$p" 2>/dev/null) || { echo MISSING; continue; }; if [ -L "$p" ]; then printf '%s|%s\n' "$l" "$(readlink -- "$p")"; else printf '%s\n' "$l"; fi; done`, "sh"}
		for _, p := range part {
			args = append(args, g.abs(p))
		}
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: args, TimeoutMs: 30_000}, nil, 35*time.Second)
		lines := strings.Split(strings.TrimRight(r.Stdout, "\n"), "\n")
		if err != nil || r.ExitCode != 0 || len(lines) != len(part) {
			for _, p := range part { // fallback: one stat_file each
				l, err := g.stat(ctx, p)
				if err != nil {
					return nil, err
				}
				out[p] = l
			}
			continue
		}
		for j, line := range lines {
			f := strings.SplitN(line, "|", 5)
			if line == "MISSING" || len(f) < 4 {
				out[part[j]] = volLocal{}
				continue
			}
			size, _ := strconv.ParseInt(f[0], 10, 64)
			ino, _ := strconv.ParseUint(f[1], 10, 64)
			mt, perr := time.Parse("2006-01-02 15:04:05.999999999 -0700", f[3])
			l := volLocal{exists: true, isDir: f[2] == "directory", size: size, ino: ino, raw: strings.Join(f[:4], "|")}
			if f[2] == "symbolic link" && len(f) == 5 {
				l.isLink, l.target = true, f[4]
			}
			if perr == nil {
				l.mtimeNs, l.mtimeMs = mt.UnixNano(), mt.UnixMilli()
			}
			out[part[j]] = l
		}
	}
	return out, nil
}

type volGuestFileReq struct {
	Op        string   `json:"op"`
	Path      string   `json:"path,omitempty"`
	Size      int64    `json:"size,omitempty"`
	Mode      uint32   `json:"mode,omitempty"`
	Recurse   bool     `json:"recurse,omitempty"`
	Cmd       []string `json:"cmd,omitempty"`
	TimeoutMs int      `json:"timeout_ms,omitempty"`
}

type volGuestFileResp struct {
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
	Stderr   string `json:"stderr,omitempty"`
	ExitCode int    `json:"exit_code"`
	Stdout   string `json:"stdout,omitempty"`
	Size     int64  `json:"size,omitempty"`
	IsDir    bool   `json:"is_dir,omitempty"`
	Mtime    int64  `json:"mtime,omitempty"`
}

func (g volGuestFS) abs(p string) string { return path.Join(g.root, p) }

// call sends one request, then body (size bytes) when given.
func (g volGuestFS) call(ctx context.Context, r volGuestFileReq, body func(io.Writer) error, timeout time.Duration) (volGuestFileResp, error) {
	var out volGuestFileResp
	if dl, ok := ctx.Deadline(); ok && time.Until(dl) < timeout {
		timeout = time.Until(dl)
	}
	if timeout <= 0 {
		return out, context.DeadlineExceeded
	}
	conn, err := dialGuestVsock(jailDirFor(g.sandboxID), guestPort, 3*time.Second)
	if err != nil {
		return out, err
	}
	defer conn.Close()
	_ = conn.SetWriteDeadline(time.Now().Add(timeout))
	if err := writeJSON(conn, r); err != nil {
		return out, err
	}
	if body != nil {
		cw := &countWriter{w: conn}
		if err := body(cw); err != nil {
			return out, err
		}
		if cw.n != r.Size {
			return out, fmt.Errorf("%s %s: sent %d of %d bytes", r.Op, r.Path, cw.n, r.Size)
		}
	}
	if err := readJSON(conn, &out, timeout); err != nil {
		return out, err
	}
	return out, nil
}

type countWriter struct {
	w io.Writer
	n int64
}

func (c *countWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

func (g volGuestFS) stat(ctx context.Context, p string) (volLocal, error) {
	r, err := g.call(ctx, volGuestFileReq{Op: "stat_file", Path: g.abs(p)}, nil, 10*time.Second)
	if err != nil {
		return volLocal{}, err
	}
	if !r.OK {
		if strings.Contains(r.Error, "no such file") || strings.Contains(r.Error, "not a directory") {
			return volLocal{}, nil
		}
		return volLocal{}, fmt.Errorf("guest stat %s: %s", p, r.Error)
	}
	return volLocal{exists: true, isDir: r.IsDir, size: r.Size, mtimeMs: r.Mtime}, nil
}

func (g volGuestFS) exec(ctx context.Context, cmd ...string) error {
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: cmd, TimeoutMs: 20_000}, nil, 25*time.Second)
	if err != nil {
		return err
	}
	if !r.OK && r.Error != "" {
		return fmt.Errorf("guest %s: %s", cmd[0], r.Error)
	}
	if r.ExitCode != 0 {
		return fmt.Errorf("guest %s: exit %d: %s", cmd[0], r.ExitCode, strings.TrimSpace(r.Stderr))
	}
	return nil
}

func (g volGuestFS) remove(ctx context.Context, p string, dir bool) error {
	r, err := g.call(ctx, volGuestFileReq{Op: "delete_path", Path: g.abs(p)}, nil, 10*time.Second)
	if err != nil {
		return err
	}
	if !r.OK && !strings.Contains(r.Error, "no such file") {
		return errors.New(r.Error)
	}
	return nil
}

func (g volGuestFS) mkdir(ctx context.Context, p string, e *volimg.Entry) error {
	r, err := g.call(ctx, volGuestFileReq{Op: "mkdir", Path: g.abs(p), Mode: e.Mode & 0o7777}, nil, 10*time.Second)
	if err != nil {
		return err
	}
	if !r.OK {
		return fmt.Errorf("guest mkdir %s: %s", p, r.Error)
	}
	return g.chown(ctx, p, e)
}

func (g volGuestFS) chown(ctx context.Context, p string, e *volimg.Entry) error {
	if e.UID == 0 && e.GID == 0 {
		return nil
	}
	return g.exec(ctx, "chown", "-h", fmt.Sprintf("%d:%d", e.UID, e.GID), g.abs(p))
}

func (g volGuestFS) symlink(ctx context.Context, p, target string) error {
	return g.exec(ctx, "ln", "-sfn", target, g.abs(p))
}

// moveAside renames the guest's own version of p to a free conflict name.
func (g volGuestFS) moveAside(ctx context.Context, p string) error {
	dir, name := volimg.ParentOf(p), volimg.BaseOf(p)
	stem, ext := name, ""
	if i := strings.LastIndexByte(name, '.'); i > 0 && len(name)-i <= 10 {
		stem, ext = name[:i], name[i:]
	}
	tag := time.Now().UTC().Format("2006-01-02 1504")
	for n := 1; n < 100; n++ {
		label := "conflict " + tag
		if n > 1 {
			label += fmt.Sprintf(" %d", n)
		}
		suffix := " (" + label + ")" + ext
		st := stem
		if over := len(st) + len(suffix) - 255; over > 0 {
			st = st[:max(len(st)-over, 0)]
		}
		cand := volimg.Join(dir, st+suffix)
		l, err := g.stat(ctx, cand)
		if err != nil {
			return err
		}
		if !l.exists {
			return g.exec(ctx, "mv", "-n", g.abs(p), g.abs(cand))
		}
	}
	return fmt.Errorf("no free conflict name for %s", p)
}

// writeFile replaces p atomically with head's content and returns the
// adoption record: the stat the file has once written.
func (g volGuestFS) writeFile(ctx context.Context, p string, e *volimg.Entry, body func(io.Writer) error) (vold.AdoptEntry, error) {
	timeout := 30*time.Second + time.Duration(e.Size/(8<<20))*time.Second
	r, err := g.call(ctx, volGuestFileReq{Op: "replace_file", Path: g.abs(p), Size: int64(e.Size), Mode: e.Mode & 0o7777}, body, timeout)
	if err != nil {
		return vold.AdoptEntry{}, err
	}
	if !r.OK {
		return vold.AdoptEntry{}, fmt.Errorf("guest write %s: %s", p, r.Error)
	}
	if err := g.chown(ctx, p, e); err != nil {
		return vold.AdoptEntry{}, err
	}
	l, err := g.stat(ctx, p)
	if err != nil {
		return vold.AdoptEntry{}, err
	}
	return vold.AdoptEntry{Path: p, Vid: volimg.VidString(e.Vid), Size: l.size, MtimeMs: l.mtimeMs}, nil
}

// ---- guarded file ops ----

// volGuardScript runs a batch of file ops in the guest. Each op compares the
// path's stat line with the one the sync decided on, and acts only if it is
// unchanged, in one process a few microseconds before the rename or unlink:
//
//	D path expect           remove path if it is still expect
//	W path tmp expect aside rename tmp over path; a path that is not expect
//	                        (and exists) is moved to aside first, and when it
//	                        cannot be, tmp is dropped and path left alone
//
// It prints one line per op: DEL, KEPT, ERR, or "OK|MOVED <stat of tmp>".
// The stat of tmp is taken before the rename, so it is exactly what head's
// version looks like in place (a rename keeps the inode and the mtime), and
// a write the guest makes after it changes the mtime.
const volGuardScript = `
st() { stat -c '%s|%i|%F|%y' -- "$1" 2>/dev/null || echo MISSING; }
while [ $# -gt 0 ]; do
  op=$1; t=$2; shift 2
  if [ "$op" = D ]; then
    exp=$1; shift
    if [ "$(st "$t")" = "$exp" ] && rm -f -- "$t"; then echo DEL; else echo KEPT; fi
    continue
  fi
  tmp=$1; exp=$2; aside=$3; shift 3
  id=$(st "$tmp")
  if [ "$id" = MISSING ]; then echo ERR; continue; fi
  cur=$(st "$t"); tag=OK
  if [ "$cur" != MISSING ] && [ "$cur" != "$exp" ]; then
    if [ -e "$aside" ] || ! mv -- "$t" "$aside"; then rm -f -- "$tmp"; echo KEPT; continue; fi
    tag=MOVED
  fi
  if mv -f -- "$tmp" "$t"; then echo "$tag $id"; else rm -f -- "$tmp"; echo ERR; fi
done`

type volGuardOp struct {
	del               bool
	path, tmp, expect string
	aside             string // W only: where the guest's own version goes
}

type volGuardResult struct {
	done, movedAside bool
	size, mtimeMs    int64
	raw              string // the stat line of the file as written (the batched stat's format)
}

func (g volGuestFS) guarded(ctx context.Context, ops []volGuardOp) ([]volGuardResult, error) {
	out := make([]volGuardResult, 0, len(ops))
	const chunk = 150
	for i := 0; i < len(ops); i += chunk {
		part := ops[i:min(i+chunk, len(ops))]
		args := []string{"sh", "-c", volGuardScript, "sh"}
		for _, o := range part {
			if o.del {
				args = append(args, "D", g.abs(o.path), o.expect)
			} else {
				args = append(args, "W", g.abs(o.path), g.abs(o.tmp), o.expect, g.abs(o.aside))
			}
		}
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: args, TimeoutMs: 60_000}, nil, 65*time.Second)
		if err != nil {
			return nil, err
		}
		lines := strings.Split(strings.TrimRight(r.Stdout, "\n"), "\n")
		if r.ExitCode != 0 || len(lines) != len(part) {
			return nil, fmt.Errorf("guest sync batch: exit %d, %d of %d answers: %s", r.ExitCode, len(lines), len(part), strings.TrimSpace(r.Stderr))
		}
		for _, l := range lines {
			tag, rest, _ := strings.Cut(l, " ")
			res := volGuardResult{done: tag == "DEL" || tag == "OK" || tag == "MOVED", movedAside: tag == "MOVED"}
			if f := strings.SplitN(rest, "|", 4); len(f) == 4 {
				res.raw = rest
				res.size, _ = strconv.ParseInt(f[0], 10, 64)
				if mt, err := time.Parse("2006-01-02 15:04:05.999999999 -0700", f[3]); err == nil {
					res.mtimeMs = mt.UnixMilli()
				}
			}
			out = append(out, res)
		}
	}
	return out, nil
}

// stage writes head's content for p to a temp file beside it, a name every
// merge and sync ignores (volimg.IsTransient), and returns its path.
func (g volGuestFS) stage(ctx context.Context, p string, e *volimg.Entry, body func(io.Writer) error) (string, error) {
	tmp := volimg.Join(volimg.ParentOf(p), fmt.Sprintf(".pt-repl.sync%x.tmp", time.Now().UnixNano()))
	timeout := 30*time.Second + time.Duration(e.Size/(8<<20))*time.Second
	r, err := g.call(ctx, volGuestFileReq{Op: "replace_file", Path: g.abs(tmp), Size: int64(e.Size), Mode: e.Mode & 0o7777}, body, timeout)
	if err != nil {
		return "", err
	}
	if !r.OK {
		return "", fmt.Errorf("guest write %s: %s", p, r.Error)
	}
	return tmp, g.chown(ctx, tmp, e)
}

// volConflictName is where a sync moves the guest's own version of p.
func volConflictName(p string) string {
	dir, name := volimg.ParentOf(p), volimg.BaseOf(p)
	stem, ext := name, ""
	if i := strings.LastIndexByte(name, '.'); i > 0 && len(name)-i <= 10 {
		stem, ext = name[:i], name[i:]
	}
	suffix := fmt.Sprintf(" (conflict %s %04x)%s", time.Now().UTC().Format("2006-01-02 1504"), time.Now().UnixNano()&0xffff, ext)
	if over := len(stem) + len(suffix) - 255; over > 0 {
		stem = stem[:max(len(stem)-over, 0)]
	}
	return volimg.Join(dir, stem+suffix)
}
