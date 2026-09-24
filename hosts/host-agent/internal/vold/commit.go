//go:build linux

package vold

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// CommitOpts controls one explicit commit.
type CommitOpts struct {
	Reason string // api | pull | final | helper | flush | background
	// WaitMerge waits for a queued side commit to be merged into head.
	WaitMerge bool
	// NoFreeze takes a crash-consistent epoch (the VM is gone or wedged).
	NoFreeze bool
	// Unmounted takes the epoch without the guest: its filesystem is
	// cleanly unmounted, so the image needs neither a freeze nor a replay.
	Unmounted bool
}

// CloseOpts controls Close.
type CloseOpts struct {
	// Discard drops uncommitted data. Without it a mount that is still dirty
	// keeps its overlays and keeps retrying its commit with the device gone.
	Discard bool
}

type commitWaiter struct {
	opts CommitOpts
	ctx  context.Context
	at   time.Time // when the request arrived
	done chan commitOutcome
}

type commitOutcome struct {
	res CommitResult
	err error
}

// Commit runs freeze, epoch switch, thaw, upload and the head CAS. It honours
// the mount's minimum commit interval by waiting, never by failing, and
// coalesces with commits already queued.
func (m *Mount) Commit(ctx context.Context, g Guest, o CommitOpts) (CommitResult, error) {
	if m.st.ReadOnly {
		return CommitResult{}, ErrReadOnly
	}
	if g != nil {
		m.d.setGuest(g)
	}
	w := &commitWaiter{opts: o, ctx: ctx, at: time.Now(), done: make(chan commitOutcome, 1)}
	select {
	case m.commitCh <- w:
	case <-ctx.Done():
		return CommitResult{}, ctx.Err()
	case <-m.stopCh:
		return CommitResult{}, ErrClosed
	}
	select {
	case r := <-w.done:
		return r.res, r.err
	case <-ctx.Done():
		return CommitResult{}, ctx.Err()
	}
}

// FreezeForPause freezes the guest filesystem (held for the pause budget) and
// switches the epoch, leaving the guest frozen. The returned func ends the
// freeze; thawGuest=false skips the guest call when the VM is already down.
func (m *Mount) FreezeForPause(ctx context.Context, g Guest) (func(thawGuest bool), error) {
	if m.st.ReadOnly {
		return func(bool) {}, nil
	}
	m.freezeMu.Lock()
	frozenGuest := false
	if g != nil && m.hasCap(ctx, g) {
		if err := g.Freeze(ctx, m.st.SandboxID, m.device.Serial, PauseFreezeHold); err != nil {
			log.Printf("[vold] %s pause freeze: %v; taking a crash-consistent epoch", m.key(), err)
		} else {
			frozenGuest = true
		}
	}
	_, err := m.switchEpoch(!frozenGuest)
	thaw := func(thawGuest bool) {
		defer m.freezeMu.Unlock()
		if frozenGuest && thawGuest {
			tctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if terr := g.Thaw(tctx, m.st.SandboxID, m.device.Serial); terr != nil {
				log.Printf("[vold] %s thaw after pause: %v (the guest watchdog thaws it)", m.key(), terr)
			}
			m.lastThaw.Store(time.Now().UnixNano())
		}
	}
	if err != nil {
		thaw(true)
		return func(bool) {}, err
	}
	return thaw, nil
}

// AwaitFlushed commits every frozen epoch (the final commit of a pause or a
// stop). The guest stays wherever FreezeForPause left it.
func (m *Mount) AwaitFlushed(ctx context.Context) (CommitResult, error) {
	if m.st.ReadOnly {
		return CommitResult{Outcome: "noop", HeadCommitID: m.BaseRef().CommitID, Ref: ptr(m.BaseRef())}, nil
	}
	m.commitMu.Lock()
	defer m.commitMu.Unlock()
	return m.drainFrozen(ctx)
}

func ptr[T any](v T) *T { return &v }

// drainFrozen commits frozen epochs oldest first. Callers hold commitMu.
func (m *Mount) drainFrozen(ctx context.Context) (CommitResult, error) {
	base := m.BaseRef().CommitID
	res := CommitResult{CommitID: base, Outcome: "noop", HeadCommitID: base, Overwritten: []Overwrite{}, Skipped: []Overwrite{}}
	for {
		e := m.oldestFrozen()
		if e == nil {
			if res.Ref == nil {
				res.Ref = ptr(m.BaseRef())
			}
			return res, nil
		}
		r, err := m.commitEpoch(ctx, e)
		if err != nil {
			return r, err
		}
		res = r
	}
}

func (m *Mount) hasCap(ctx context.Context, g Guest) bool {
	if c := m.caps.Load(); c != nil {
		return slices.Contains(*c, GuestCap)
	}
	cctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	caps, err := g.Caps(cctx, m.st.SandboxID)
	if err != nil {
		return false
	}
	m.caps.Store(&caps)
	return slices.Contains(caps, GuestCap)
}

// freezeSwitch takes a point-in-time epoch: with the guest frozen when it can
// freeze (a few ms of paused writes), otherwise at a write boundary.
func (m *Mount) freezeSwitch(ctx context.Context, o CommitOpts) (*epoch, time.Duration, error) {
	// A pause holds freezeMu while it waits for commitMu (AwaitFlushed); the
	// pause already switched the epoch, so there is nothing to take here.
	if !m.freezeMu.TryLock() {
		return nil, 0, nil
	}
	defer m.freezeMu.Unlock()
	// The superblock alone never counts: a freeze, a thaw and an unmount
	// each rewrite it, and it holds no file data.
	if o.Unmounted {
		if m.activeClean(true) {
			return nil, 0, nil
		}
		e, err := m.switchEpoch(false)
		return e, 0, err
	}
	g := m.d.guest()
	if o.NoFreeze || g == nil || m.closed.Load() || !m.hasCap(ctx, g) {
		if m.activeClean(true) {
			return nil, 0, nil
		}
		e, err := m.switchEpoch(true)
		return e, 0, err
	}
	t0 := time.Now()
	if err := g.Freeze(ctx, m.st.SandboxID, m.device.Serial, CommitFreezeHold); err != nil {
		log.Printf("[vold] %s freeze: %v; taking a crash-consistent epoch", m.key(), err)
		if m.activeClean(true) {
			return nil, 0, nil
		}
		e, serr := m.switchEpoch(true)
		return e, 0, serr
	}
	// The freeze wrote back the guest's dirty pages, so only now does the
	// active epoch say whether there is anything to commit.
	tFrozen := time.Since(t0)
	var e *epoch
	var err error
	if !m.activeClean(true) {
		e, err = m.switchEpoch(false)
	}
	tSwitched := time.Since(t0)
	tctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	terr := g.Thaw(tctx, m.st.SandboxID, m.device.Serial)
	cancel()
	m.lastThaw.Store(time.Now().UnixNano())
	pause := time.Since(t0)
	if pause > 30*time.Millisecond {
		log.Printf("[vold] %s pause %s: freeze=%s switch=%s thaw=%s", m.key(), pause.Round(time.Millisecond),
			tFrozen.Round(time.Millisecond), (tSwitched - tFrozen).Round(time.Millisecond), (pause - tSwitched).Round(time.Millisecond))
	}
	if terr != nil {
		log.Printf("[vold] %s thaw: %v (the guest watchdog thaws it)", m.key(), terr)
	}
	return e, pause, err
}

// runCommit is one full commit: drain anything frozen, then take and commit
// a new epoch when the active one has data.
func (m *Mount) runCommit(ctx context.Context, o CommitOpts) (CommitResult, error) {
	m.commitMu.Lock()
	defer m.commitMu.Unlock()
	res, err := m.drainFrozen(ctx)
	if err != nil {
		return res, err
	}
	// A background commit looks at the active epoch as it stands. An explicit
	// one must not: whatever the guest wrote may still sit in its page cache,
	// and only the freeze inside freezeSwitch writes it back.
	if !o.explicit() && m.activeClean(true) {
		return res, nil
	}
	t0 := time.Now()
	e, pause, err := m.freezeSwitch(ctx, o)
	if err != nil {
		return res, err
	}
	if e != nil {
		e.pause = pause
		if res, err = m.commitEpoch(ctx, e); err != nil {
			return res, err
		}
	}
	if o.WaitMerge {
		// A caller that waits for the merge waits for every side commit of
		// this mount, not only its own: a background commit may have queued
		// one moments ago, and a pull that opened head before that merge
		// landed would hide the mount's own writes.
		if res.Outcome == "queued" {
			res, err = m.awaitMerge(ctx, res)
		} else if pj := m.pendingJob.Load(); pj != nil && res.Outcome == "noop" {
			res.MergeJobID = *pj
			res, err = m.awaitMerge(ctx, res)
		}
	}
	if err == nil && e != nil {
		res.DurationMs = time.Since(t0).Milliseconds()
	}
	return res, err
}

// commitEpoch uploads one frozen epoch and swaps the head. Retrying it after
// a failure repeats the same work under the same commit id.
func (m *Mount) commitEpoch(ctx context.Context, e *epoch) (CommitResult, error) {
	t0 := time.Now()
	st := m.snapshotState()
	res := CommitResult{CommitID: e.commitID, Overwritten: []Overwrite{}, Skipped: []Overwrite{}}
	m.setEpochState(e.id, epUploading)
	fail := func(err error) (CommitResult, error) {
		m.setEpochState(e.id, epFrozen)
		m.noteFailure(err)
		return res, err
	}
	if e.bm.empty() {
		m.mergeDown(e, m.ls.Load().base)
		_ = m.saveState()
		res.Outcome, res.HeadCommitID, res.Ref = "noop", st.BaseCommitID, ptr(st.BaseRef)
		return res, nil
	}
	cp := m.d.cfg.CP
	if cp == nil || m.d.cfg.Store == nil || m.d.cfg.Objects == nil {
		return fail(ErrStoreDisabled)
	}
	// The intent is taken while the blocks hash and upload; only the head
	// CAS waits for it. An upload needs no intent to be safe from the sweep:
	// a PUT or a dedup claim leaves the object's LastModified within 24 h,
	// and the sweep only takes objects older than 48 h.
	type intentRes struct {
		in  Intent
		err error
	}
	intentCh := make(chan intentRes, 1)
	go func() {
		in, err := cp.BeginIntent(ctx, IntentReq{VolumeID: st.VolumeID, MountID: st.MountID, CommitID: e.commitID, BaseCommitID: st.BaseCommitID})
		intentCh <- intentRes{in, err}
	}()
	base := m.ls.Load().base
	if e.crash && e.replay == nil && m.d.cfg.Journal != nil {
		pin := &layerSet{frozen: []*epoch{e}, base: base}
		replay, rerr := m.d.cfg.Journal.Replay(ctx, view{ls: pin, br: m}, m.d.cfg.Helper)
		if rerr != nil {
			<-intentCh
			return fail(fmt.Errorf("journal replay: %w", rerr))
		}
		e.replay = replay
		for u := range replay {
			e.bm.touch(u / unitsPerBlock)
		}
	}
	tReplay := time.Since(t0)
	dirty := e.bm.dirtyBlocks()
	if len(dirty) >= 16 {
		log.Printf("[vold] %s commit %s: uploading %d dirty blocks", m.key(), e.commitID, len(dirty))
	}
	stats := CommitStats{DirtyBlocks: len(dirty), PauseMs: e.pause.Milliseconds(), CrashConsistent: e.crash}
	fastAck := st.Policy.FastAck && st.Policy.L2 && m.d.cfg.L2 != nil

	// 1. Compose and hash every dirty block locally (into L1).
	newMap := base.Clone()
	if err := m.parallel(ctx, len(dirty), func(i int, buf []byte) error {
		sha, err := m.composeBlock(ctx, e, base, dirty[i], buf)
		if err != nil {
			return fmt.Errorf("block %d: %w", dirty[i], err)
		}
		newMap.Blocks[dirty[i]] = sha
		return nil
	}); err != nil {
		<-intentCh
		return fail(err)
	}
	dirtySegs := map[int]bool{}
	for _, blk := range dirty {
		dirtySegs[int(blk/SegmentBlocks)] = true
	}
	desc, bodies := newMap.Describe(dirtySegs)
	imgJSON := desc.Canonical()
	imageSha := sum(imgJSON).String()
	tCompose := time.Since(t0)

	// 2. Blocks, the map and the index go to the store at the same time: the
	// commit is invisible until the head CAS below, so their order is free.
	uniq := map[Sha]int64{}
	for _, blk := range dirty {
		if sha := newMap.Blocks[blk]; !sha.IsZero() {
			if _, ok := uniq[sha]; !ok {
				uniq[sha] = blk
			}
		}
	}
	type upJob struct {
		sha Sha
		blk int64
	}
	jobs := make([]upJob, 0, len(uniq))
	for sha, blk := range uniq {
		jobs = append(jobs, upJob{sha, blk})
	}
	var uploaded atomic.Int64
	indexSha := st.BaseRef.IndexSha
	var logical, files int64
	var wg sync.WaitGroup
	var tBlocks, tMeta, tIndex time.Duration
	errs := make(chan error, 3)
	wg.Add(3)
	go func() {
		defer wg.Done()
		defer func() { tBlocks = time.Since(t0) }()
		errs <- m.parallel(ctx, len(jobs), func(i int, buf []byte) error {
			up, err := m.uploadBlock(ctx, e, base, jobs[i].blk, jobs[i].sha, buf, fastAck)
			if up {
				uploaded.Add(1)
			}
			return err
		})
	}()
	go func() {
		defer wg.Done()
		defer func() { tMeta = time.Since(t0) }()
		// The segments and image.json go up together: nothing reads the
		// image before the head CAS makes the commit visible.
		imgErr := make(chan error, 1)
		go func() {
			imgErr <- m.d.cfg.Objects.PutCommitFile(ctx, st.OrgID, st.VolumeID, e.commitID, "image.json", imgJSON)
		}()
		segErr := m.putSegments(ctx, st.OrgID, bodies)
		if err := <-imgErr; err != nil {
			errs <- fmt.Errorf("put image.json: %w", err)
			return
		}
		if segErr != nil {
			errs <- segErr
			return
		}
		_ = writeFile(filepath.Join(m.d.cfg.DataDir, "images", imageSha), imgJSON)
		errs <- nil
	}()
	go func() {
		defer wg.Done()
		defer func() { tIndex = time.Since(t0) }()
		// The file index, from the frozen image in userspace.
		if imageSha == st.BaseRef.ImageSha {
			errs <- nil
			return
		}
		if m.d.cfg.Index == nil {
			errs <- ErrNoIndexer
			return
		}
		pin := &layerSet{frozen: []*epoch{e}, base: base}
		r, err := m.d.cfg.Index.Build(ctx, IndexReq{Org: st.OrgID, VolumeID: st.VolumeID, CommitID: e.commitID,
			Base: st.BaseRef, Image: view{ls: pin, br: m}, Dirty: e.dirtyExtents(), Helper: m.d.cfg.Helper})
		if err != nil {
			errs <- fmt.Errorf("index: %w", err)
			return
		}
		if !r.RootStored {
			if err := m.d.cfg.Objects.PutCommitFile(ctx, st.OrgID, st.VolumeID, e.commitID, "index.bin", r.Root); err != nil {
				errs <- fmt.Errorf("put index.bin: %w", err)
				return
			}
		}
		indexSha = sum(r.Root).String()
		logical, files = r.LogicalBytes, r.FileCount
		stats.ChangedPaths, stats.DeletedPaths = r.ChangedPaths, r.DeletedPaths
		errs <- nil
	}()
	wg.Wait()
	close(errs)
	ir := <-intentCh
	tIntent := time.Since(t0)
	for err := range errs {
		if err != nil {
			return fail(err)
		}
	}
	if ir.err != nil {
		return fail(fmt.Errorf("begin intent: %w", ir.err))
	}
	intent := ir.in
	newMap.adoptSegments(desc)
	stats.UploadedBlocks = int(uploaded.Load())
	stats.UploadedBytes = uploaded.Load() * BlockSize

	stats.DurationMs = time.Since(t0).Milliseconds()
	resp, err := cp.SubmitCommit(ctx, CommitReq{
		VolumeID: st.VolumeID, MountID: st.MountID, CommitID: e.commitID, IntentID: intent.IntentID,
		BaseCommitID: st.BaseCommitID, SubPath: st.SubPath, ImageSha: imageSha, IndexSha: indexSha,
		SizeBytes: newMap.SizeBytes, LogicalBytes: logical, FileCount: files, Stats: stats,
	})
	if err != nil {
		return fail(fmt.Errorf("submit commit: %w", err))
	}
	// The new image lives in the commit's own directory, even for a sub_path
	// mount, so its ref names no derived image.
	ref := CommitRef{CommitID: e.commitID, ImageSha: imageSha, IndexSha: indexSha, SizeBytes: newMap.SizeBytes}
	if resp.Outcome == "noop" {
		ref = st.BaseRef
	}
	m.mergeDown(e, newMap)
	if err := writeFileDurable(filepath.Join(m.dir, "base.bin"), newMap.marshal()); err != nil {
		log.Printf("[vold] %s persist base: %v", m.key(), err)
	}
	now := time.Now().UTC()
	m.stMu.Lock()
	if resp.Outcome != "noop" {
		m.st.BaseCommitID = e.commitID
		m.st.BaseRef = ref
	}
	m.st.LastCommitID = m.st.BaseCommitID
	m.st.LastCommitAt = now
	wasUnflushed := !m.st.UnflushedAt.IsZero()
	m.st.UnflushedAt = time.Time{}
	_ = m.saveStateLocked()
	m.stMu.Unlock()
	m.lastErr.Store(nil)
	go func() {
		rctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = cp.ReleaseIntent(rctx, intent.IntentID)
		if wasUnflushed || m.closed.Load() {
			m.report(rctx)
		}
	}()
	res.Outcome = resp.Outcome
	res.HeadCommitID = resp.HeadCommitID
	res.MergeJobID = resp.MergeJobID
	switch {
	case resp.Outcome == "queued" && resp.MergeJobID != "":
		m.pendingJob.Store(&resp.MergeJobID)
	case resp.Outcome == "fast":
		m.pendingJob.Store(nil) // fast means head was our base: nothing of ours is pending
	}
	res.DurationMs = time.Since(t0).Milliseconds()
	log.Printf("[vold] %s commit %s %s: dirty=%d uploaded=%d pause=%s replay=%s compose=%s intent=%s blocks=%s meta=%s index=%s submitted=%s",
		m.key(), e.commitID, resp.Outcome, len(dirty), stats.UploadedBlocks, e.pause.Round(time.Millisecond), tReplay.Round(time.Millisecond),
		tCompose.Round(time.Millisecond), tIntent.Round(time.Millisecond), tBlocks.Round(time.Millisecond), tMeta.Round(time.Millisecond),
		tIndex.Round(time.Millisecond), time.Since(t0).Round(time.Millisecond))
	res.Ref = &ref
	return res, nil
}

// composeBlock builds one dirty block (base plus the epoch's units) in buf,
// hashes it, and keeps it warm in L1. An all-zero block is a hole.
func (m *Mount) composeBlock(ctx context.Context, e *epoch, base *ImageMap, blk int64, buf []byte) (Sha, error) {
	u0 := blk * unitsPerBlock
	full := true
	for u := u0; u < u0+unitsPerBlock; u++ {
		if e.bm.state(u) == unitNone && e.replay[u] == nil {
			full = false
			break
		}
	}
	if !full {
		if sha := base.Blocks[blk]; sha.IsZero() {
			clear(buf)
		} else if _, err := m.d.readBlock(ctx, m.org(), sha, buf, 0, m.st.Policy.L2); err != nil {
			return Sha{}, err
		}
	}
	for u := u0; u < u0+unitsPerBlock; {
		st := e.bm.state(u)
		if rp := e.replay[u]; rp != nil {
			copy(buf[(u-u0)*UnitSize:], rp)
			u++
			continue
		}
		if st == unitNone {
			u++
			continue
		}
		v := u + 1
		for v < u0+unitsPerBlock && e.bm.state(v) == st && e.replay[v] == nil {
			v++
		}
		seg := buf[(u-u0)*UnitSize : (v-u0)*UnitSize]
		if st == unitZero {
			clear(seg)
		} else if _, err := e.ovl.ReadAt(seg, u*UnitSize); err != nil {
			return Sha{}, err
		}
		u = v
	}
	if isZero(buf) {
		return Sha{}, nil
	}
	sha := sum(buf)
	if err := m.d.l1.Insert(m.org(), sha.String(), buf); err != nil {
		log.Printf("[vold] %s l1 insert: %v", m.key(), err)
	}
	return sha, nil
}

// uploadBlock stores one composed block: from L1, or composed again from the
// still-frozen epoch if L1 dropped it. With fast ack the block is acknowledged
// once it sits on L1 and the L2, and its S3 PUT follows behind.
func (m *Mount) uploadBlock(ctx context.Context, e *epoch, base *ImageMap, blk int64, sha Sha, buf []byte, fastAck bool) (bool, error) {
	org, h := m.org(), sha.String()
	if _, err := m.d.l1.ReadAt(ctx, org, h, buf, 0, func(context.Context) ([]byte, error) { return nil, errRecompose }); err != nil {
		got, cerr := m.composeBlock(ctx, e, base, blk, buf)
		if cerr != nil {
			return false, cerr
		}
		if got != sha {
			return false, fmt.Errorf("block %d changed while frozen", blk)
		}
	}
	if fastAck {
		lctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		err := m.d.l2.putSync(lctx, org, h, buf)
		cancel()
		if err == nil && m.d.queueFastAck(org, h, append([]byte(nil), buf...)) {
			return true, nil
		}
	} else if m.st.Policy.L2 {
		m.d.l2.fill(org, h, buf) // fill-on-commit, queued; never waited for
	}
	if fs, ok := m.d.cfg.Store.(freshPutter); ok {
		_, up, err := fs.PutFresh(ctx, org, buf)
		return up, err
	}
	_, up, err := m.d.cfg.Store.Put(ctx, org, buf)
	return up, err
}

var errRecompose = errors.New("vold: block left L1; composing it again")

// freshPutter is a store that can skip the dedup HEAD for a block that is
// most likely new (volimg.S3Store.PutFresh).
type freshPutter interface {
	PutFresh(ctx context.Context, org string, raw []byte) (string, bool, error)
}

// commitBlock composes and stores one block.
func (m *Mount) commitBlock(ctx context.Context, e *epoch, base *ImageMap, blk int64, buf []byte, fastAck bool) (Sha, bool, error) {
	sha, err := m.composeBlock(ctx, e, base, blk, buf)
	if err != nil || sha.IsZero() {
		return sha, false, err
	}
	up, err := m.uploadBlock(ctx, e, base, blk, sha, buf, fastAck)
	return sha, up, err
}

// parallel runs fn over n items on up to Parallelism workers, each with its
// own 1 MiB buffer, and returns the first error.
func (m *Mount) parallel(ctx context.Context, n int, fn func(i int, buf []byte) error) error {
	if n == 0 {
		return nil
	}
	workers := min(m.d.cfg.Parallelism, n)
	work := make(chan int)
	errc := make(chan error, 1)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, BlockSize)
			for i := range work {
				if err := fn(i, buf); err != nil {
					select {
					case errc <- err:
					default:
					}
				}
			}
		}()
	}
	for i := 0; i < n; i++ {
		if ctx.Err() != nil {
			break
		}
		work <- i
	}
	close(work)
	wg.Wait()
	select {
	case err := <-errc:
		return err
	default:
		return ctx.Err()
	}
}

func (m *Mount) putSegments(ctx context.Context, org string, bodies map[int][]byte) error {
	var wg sync.WaitGroup
	errc := make(chan error, len(bodies))
	for _, b := range bodies {
		wg.Add(1)
		go func(b []byte) {
			defer wg.Done()
			if _, err := m.d.cfg.Objects.PutMap(ctx, org, b); err != nil {
				errc <- fmt.Errorf("put map segment: %w", err)
				return
			}
			_ = writeFile(filepath.Join(m.d.cfg.DataDir, "maps", sum(b).String()), b)
		}(b)
	}
	wg.Wait()
	close(errc)
	return <-errc
}

// awaitMerge long-polls the control plane until a queued side commit has been
// merged into head, and returns the merge's result.
func (m *Mount) awaitMerge(ctx context.Context, r CommitResult) (CommitResult, error) {
	cp := m.d.cfg.CP
	for {
		hr, err := cp.AwaitHead(ctx, m.st.MountID, r.MergeJobID, 30*time.Second)
		if err != nil {
			if ctx.Err() != nil {
				return r, ctx.Err()
			}
			time.Sleep(time.Second)
			continue
		}
		switch hr.JobState {
		case "done":
			if pj := m.pendingJob.Load(); pj != nil && *pj == r.MergeJobID {
				m.pendingJob.CompareAndSwap(pj, nil)
			}
			out := r
			out.Outcome = "merged"
			out.HeadCommitID = hr.Head.CommitID
			if hr.Head.ImageSha != "" {
				out.HeadRef = ptr(hr.Head)
			}
			if hr.JobResult != nil {
				out.Overwritten = hr.JobResult.Overwritten
				out.Skipped = hr.JobResult.Skipped
				out.OverwrittenCount = hr.JobResult.OverwrittenCount
			}
			return out, nil
		case "failed":
			return r, &CodedError{Code: "commit_failed", Msg: "merge failed", Retryable: true}
		}
	}
}

func (m *Mount) snapshotState() mountState {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	st := m.st
	st.Epochs = append([]epochRec(nil), m.st.Epochs...)
	return st
}

// setEpochState records an epoch's state. Uploading is kept in memory only:
// recovery treats it exactly like frozen, so it is not worth an fsync.
func (m *Mount) setEpochState(id int, state string) {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	changed := false
	for i := range m.st.Epochs {
		if m.st.Epochs[i].E == id && m.st.Epochs[i].State != state {
			m.st.Epochs[i].State = state
			changed = true
		}
	}
	if changed && state != epUploading {
		_ = m.saveStateLocked()
	}
}

// noteFailure records a failed commit; after 60 s the mount is reported
// unflushed, and after 15 min it alerts.
func (m *Mount) noteFailure(err error) {
	s := err.Error()
	m.lastErr.Store(&s)
	m.stMu.Lock()
	if m.st.UnflushedAt.IsZero() {
		m.st.UnflushedAt = time.Now()
		_ = m.saveStateLocked()
	}
	since := time.Since(m.st.UnflushedAt)
	m.stMu.Unlock()
	log.Printf("[vold] %s commit failed (%s unflushed): %v", m.key(), since.Round(time.Second), err)
	if since > time.Minute {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			m.report(ctx)
		}()
	}
	if since > 15*time.Minute && m.d.cfg.Alert != nil {
		m.d.cfg.Alert(fmt.Errorf("volume mount %s unflushed for %s: %w", m.st.MountID, since.Round(time.Minute), err),
			map[string]string{"mountId": m.st.MountID, "volumeId": m.st.VolumeID})
	}
}

// reportLost tells the control plane that a host restart took a mount's
// uncommitted data (the volume is its last commit), retrying for a while:
// the daemon recovers before the network or the control plane may be up.
func (d *Daemon) reportLost(mountID string, gen int) {
	if d.cfg.CP == nil {
		return
	}
	r := MountReport{State: "lost", Generation: gen, Error: "the host restarted; uncommitted data is gone"}
	for i := 0; i < 60; i++ {
		ctx, cancel := context.WithTimeout(d.ctx, 15*time.Second)
		err := d.cfg.CP.ReportMount(ctx, mountID, r)
		cancel()
		if err == nil || d.ctx.Err() != nil {
			return
		}
		select {
		case <-d.ctx.Done():
			return
		case <-time.After(10 * time.Second):
		}
	}
	log.Printf("[vold] %s/g%d: could not report the mount lost", mountID, gen)
}

// report tells the control plane where the mount stands.
func (m *Mount) report(ctx context.Context) {
	if m.d.cfg.CP == nil {
		return
	}
	s := m.Stats()
	r := MountReport{DirtyBytes: s.DirtyBytes, LastCommitID: s.LastCommitID, Error: s.LastError, Generation: s.Generation}
	if len(r.Error) > 1000 {
		r.Error = r.Error[:1000]
	}
	if !s.LastCommitAt.IsZero() {
		r.LastCommitAt = s.LastCommitAt.UTC().Format(time.RFC3339Nano)
	}
	switch {
	case s.Unflushed:
		r.State = "unflushed"
	case s.Closed:
		r.State = "unmounted"
	default:
		r.State = "mounted"
	}
	if err := m.d.cfg.CP.ReportMount(ctx, m.st.MountID, r); err != nil {
		log.Printf("[vold] %s report %s: %v", m.key(), r.State, err)
	}
}

// ---- cadence ----

func (m *Mount) startLoop() {
	m.stopCh = make(chan struct{})
	m.stopOnce = &sync.Once{}
	m.loopDone = make(chan struct{})
	go m.loop()
}

func (m *Mount) closeStop() { m.stopOnce.Do(func() { close(m.stopCh) }) }

func (m *Mount) stopLoop() {
	m.closeStop()
	<-m.loopDone
}

// loop is the per-mount commit scheduler. One commit runs at a time; flushes,
// explicit requests and the background timer all coalesce into it.
//
//   - background: policy.backgroundMs after the mount first went dirty
//     since the last commit started, so a burst of writes lands in one
//     commit and an explicit commit right after it does not queue behind a
//     background commit of half of it;
//   - flush: at max(now+200ms, lastStart+minInterval), which makes `sync`
//     commit within about 200 ms when idle;
//   - explicit: as soon as minInterval allows (waiting, never failing);
//   - failed epochs retry with backoff 1 s, 2 s, ... capped at 30 s.
func (m *Mount) loop() {
	defer close(m.loopDone)
	if m.st.ReadOnly {
		<-m.stopCh
		return
	}
	var (
		lastStart  time.Time
		dirtySince time.Time
		// The last commit that stored something, and when it finished: a
		// waiter whose own run finds nothing left was covered by it.
		lastRes   CommitResult
		lastResAt time.Time
		waiters   []*commitWaiter
		flushAt   time.Time
		retryAt   time.Time
		backoff   time.Duration
	)
	bgEvery := func() time.Duration {
		if ms := m.st.Policy.BackgroundMs; ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
		return 5 * time.Second
	}
	minInterval := func() time.Duration { return time.Duration(max(m.st.Policy.MinIntervalMs, 0)) * time.Millisecond }
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-m.stopCh:
			for _, w := range waiters {
				w.done <- commitOutcome{err: ErrClosed}
			}
			return
		case <-m.d.ctx.Done():
			return
		case w := <-m.commitCh:
			waiters = append(waiters, w)
		case <-m.flushCh:
			at := time.Now().Add(200 * time.Millisecond)
			if next := lastStart.Add(minInterval()); next.After(at) {
				at = next
			}
			if flushAt.IsZero() || at.Before(flushAt) {
				flushAt = at
			}
		case <-tick.C:
		}
		now := time.Now()
		ls := m.ls.Load()
		pending := len(ls.frozen) > 0
		activeDirty := ls.active != nil && !ls.active.bm.empty()
		// A thaw rewrites the superblock, so every commit leaves that unit
		// behind in the new epoch. Only more than that is worth a commit.
		realDirty := activeDirty && !onlyThawNoise(ls.active)
		if !realDirty {
			dirtySince = time.Time{}
		} else if dirtySince.IsZero() {
			dirtySince = now
		}
		if m.closed.Load() && len(waiters) == 0 && m.isClean() {
			m.closeStop()
			m.d.retire(m)
			return
		}
		due := false
		reason := "background"
		o := CommitOpts{NoFreeze: m.closed.Load()}
		switch {
		case len(waiters) > 0 && now.After(lastStart.Add(minInterval())):
			due, reason = true, waiters[0].opts.Reason
			for _, w := range waiters {
				if w.opts.explicit() {
					reason = w.opts.Reason
				}
				o.WaitMerge = o.WaitMerge || w.opts.WaitMerge
				o.NoFreeze = o.NoFreeze || w.opts.NoFreeze
				o.Unmounted = o.Unmounted || w.opts.Unmounted
			}
		case pending && !retryAt.IsZero() && now.After(retryAt):
			due, reason = true, "retry"
		case pending && retryAt.IsZero():
			due, reason = true, "pending"
		case !flushAt.IsZero() && now.After(flushAt) && realDirty:
			due, reason = true, "flush"
		case realDirty && now.After(dirtySince.Add(bgEvery())) && now.After(lastStart.Add(minInterval())):
			due = true
		}
		if !due {
			if !flushAt.IsZero() && !activeDirty {
				flushAt = time.Time{}
			}
			continue
		}
		o.Reason = reason
		lastStart = now
		dirtySince = time.Time{}
		flushAt = time.Time{}
		batch := waiters
		waiters = nil
		ctx, cancel := context.WithTimeout(m.d.ctx, 10*time.Minute)
		res, err := m.runCommit(ctx, o)
		cancel()
		if err != nil {
			backoff = min(max(2*backoff, time.Second), 30*time.Second)
			retryAt = time.Now().Add(backoff)
			log.Printf("[vold] %s %s commit: %v (retry in %s)", m.key(), reason, err, backoff)
		} else {
			backoff, retryAt = 0, time.Time{}
		}
		if err == nil && res.Outcome != "noop" {
			lastRes, lastResAt = res, time.Now()
		}
		for _, w := range batch {
			r := res
			// A commit that finished after this request arrived holds
			// everything the guest wrote before it (the run above froze and
			// found nothing newer): that commit is the answer, not noop.
			if err == nil && res.Outcome == "noop" && lastResAt.After(w.at) {
				r = lastRes
			}
			w.done <- commitOutcome{res: r, err: err}
		}
		if err == nil && m.closed.Load() && m.isClean() {
			m.closeStop()
			m.d.retire(m)
			return
		}
	}
}

// explicit reports whether a caller asked for this commit (API, helper, pull,
// final) rather than the cadence noticing dirty data.
func (o CommitOpts) explicit() bool {
	switch o.Reason {
	case "api", "helper", "pull", "final":
		return true
	}
	return false
}

// activeClean reports whether the active epoch holds nothing to commit. With
// noise set, a lone superblock write (a freeze or thaw) does not count.
func (m *Mount) activeClean(noise bool) bool {
	a := m.ls.Load().active
	return a == nil || a.bm.empty() || (noise && onlyThawNoise(a))
}

// onlyThawNoise reports whether an epoch holds nothing but the bookkeeping
// ext4 writes with no file changing: the superblock (unit 0), rewritten by
// every freeze, thaw and mount, and the journal superblock, which a mount
// rewrites too. Committing that alone would make a commit, and on a volume
// whose head moved a merge, out of every mount and every thaw.
func onlyThawNoise(e *epoch) bool {
	n := e.bm.setUnits.Load()
	if n == 0 || n > 2 {
		return false
	}
	for _, blk := range e.bm.dirtyBlocks() {
		for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u++ {
			switch st := e.bm.state(u); {
			case st == unitNone || u == 0:
			case st != unitWritten || !isJournalSuper(e, u):
				return false
			}
		}
	}
	return true
}

// isJournalSuper reports whether unit u of the epoch holds a jbd2 journal
// superblock (magic c03b3998, block type 3 or 4, big-endian).
func isJournalSuper(e *epoch, u int64) bool {
	var h [8]byte
	if _, err := e.ovl.ReadAt(h[:], u*UnitSize); err != nil {
		return false
	}
	magic := uint32(h[0])<<24 | uint32(h[1])<<16 | uint32(h[2])<<8 | uint32(h[3])
	typ := uint32(h[4])<<24 | uint32(h[5])<<16 | uint32(h[6])<<8 | uint32(h[7])
	return magic == 0xC03B3998 && (typ == 3 || typ == 4)
}

// isClean reports whether nothing is left to commit. The superblock write of
// the last thaw alone does not count: the committed image is the frozen one.
func (m *Mount) isClean() bool {
	ls := m.ls.Load()
	return len(ls.frozen) == 0 && (ls.active == nil || ls.active.bm.empty() || onlyThawNoise(ls.active))
}

// Close stops the device. A clean (or discarded) mount's state is removed;
// a dirty one keeps its overlays and its commit loop until it flushes.
func (m *Mount) Close(ctx context.Context, o CloseOpts) error {
	if m.closed.Swap(true) {
		return nil
	}
	var err error
	if m.dev != nil {
		err = m.dev.Stop()
		m.dev = nil
	}
	if m.device.NodePath != "" {
		_ = os.Remove(m.device.NodePath)
	}
	m.stMu.Lock()
	m.st.Closed = true
	m.st.DevID = -1
	_ = m.saveStateLocked()
	m.stMu.Unlock()
	if o.Discard || m.st.ReadOnly || m.isClean() {
		m.stopLoop()
		m.d.retire(m)
		return err
	}
	log.Printf("[vold] %s closed with uncommitted data; it keeps retrying its commit", m.key())
	return err
}

// retire forgets a mount and removes its state once no reader can reach it.
func (d *Daemon) retire(m *Mount) {
	m.retireOnce.Do(func() { d.retireOnce(m) })
}

func (d *Daemon) retireOnce(m *Mount) {
	d.mu.Lock()
	if d.mounts[m.key()] == m {
		delete(d.mounts, m.key())
	}
	d.mu.Unlock()
	m.lsMu.Lock()
	cur := m.ls.Load()
	m.publish(&layerSet{base: cur.base})
	m.lsMu.Unlock()
	// Out of the way at once, so a new mount of the same generation can take
	// the directory while readers of this one drain.
	dir := m.dir
	gone := fmt.Sprintf("%s.retired.%d", dir, time.Now().UnixNano())
	if err := os.Rename(dir, gone); err != nil {
		gone = ""
	}
	m.drainRetired(func() {
		if cur.active != nil {
			cur.active.close()
		}
		for _, e := range cur.frozen {
			e.close()
		}
		if gone != "" {
			_ = os.RemoveAll(gone)
		}
		if rest, _ := os.ReadDir(filepath.Dir(dir)); len(rest) == 0 {
			_ = os.Remove(filepath.Dir(dir))
		}
	})
}

// Orphan re-labels a dirty closed mount as an orphan: its sandbox is gone,
// and its remaining commit goes through the merge path like any side commit.
func (m *Mount) Orphan() {
	m.stMu.Lock()
	m.st.Orphan = true
	_ = m.saveStateLocked()
	m.stMu.Unlock()
}

func (d *Daemon) setGuest(g Guest) {
	d.mu.Lock()
	if d.cfg.Guest == nil {
		d.cfg.Guest = g
	}
	d.mu.Unlock()
}

func (d *Daemon) guest() Guest {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.cfg.Guest
}

// dirtyExtents are the ranges this epoch changed: its written and zeroed
// units plus whatever a journal replay rewrote.
func (e *epoch) dirtyExtents() []Extent {
	ex := e.bm.dirtyExtents()
	if len(e.replay) == 0 {
		return ex
	}
	seen := map[int64]bool{}
	for _, x := range ex {
		for u := x.Off / UnitSize; u < (x.Off+x.Len)/UnitSize; u++ {
			seen[u] = true
		}
	}
	for u := range e.replay {
		if !seen[u] {
			ex = append(ex, Extent{Off: u * UnitSize, Len: UnitSize})
		}
	}
	sort.Slice(ex, func(i, j int) bool { return ex[i].Off < ex[j].Off })
	return ex
}
