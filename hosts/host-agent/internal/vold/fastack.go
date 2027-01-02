//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Fast ack (policy.fastAck): a commit is acknowledged once each new block
// sits durably on this host's L1 and on the regional L2, and the S3 PUTs
// follow behind. Until a block's PUT lands, those two copies are the only
// ones, so:
//   - the L1 file is fsynced and pinned (eviction and disk-pressure reclaim
//     skip it), and the L2 node is asked to pin its copy too;
//   - before the control plane hears of the commit, one fsynced marker
//     (s3pending/c.<commitId>, one per try: markerKey) lists the pending blocks, so a
//     daemon restart or handoff picks the PUTs up again;
//   - the commit tells the control plane which blocks are pending (and on
//     which node), and the host reports them flushed as they land, so a
//     host that dies before then has its blocks copied from the L2 to S3 by
//     another host (volume.flush_l2).

// fastAckPinFor is how long the L2 node keeps a fast-acked block from
// eviction when nobody unpins it.
const fastAckPinFor = time.Hour

// fastAckSet collects the blocks one commit fast-acked.
// Each block records the node it was written to: on a multi-node L2 the
// blocks of one commit land on different nodes.
type fastAckSet struct {
	mu    sync.Mutex
	shas  []string
	nodes []string
	// m, for a format 1 commit's set: each block takes room under the
	// unsaved bounds as it is asked to pin (admit), gives it back when it
	// goes to S3 instead (unadmit), and the rest at the try's end
	// (releaseRoom), once trackFastAck counts what was pinned.
	m      *Mount
	held   atomic.Int64 // blocks of room taken and not given back
	noRoom atomic.Int64 // blocks stored before the ack for want of room
	// refused counts the blocks L1 or the L2 would not take (refusedErr
	// the first reason): stored to S3 before the ack instead.
	refused    atomic.Int64
	refusedErr atomic.Pointer[error]
	// slow counts the blocks pinned only after more than fastAckSlowPin:
	// a node that keeps up takes one far sooner.
	slow   atomic.Int64
	pinned atomic.Int64 // blocks added
	gaveUp atomic.Bool
}

// fastAckSlowPin: a block that took longer than this to pin waited out a
// busy node for longer than its S3 PUT would have taken.
const fastAckSlowPin = time.Second

// refuse records one block a tier would not take.
func (f *fastAckSet) refuse(err error) {
	f.refused.Add(1)
	f.refusedErr.CompareAndSwap(nil, &err)
}

// done records how one asked block went: pinned on node after took, or
// refused (err).
func (f *fastAckSet) done(sha, node string, took time.Duration, err error) {
	if err != nil {
		f.refuse(err)
		return
	}
	if took > fastAckSlowPin {
		f.slow.Add(1)
	}
	f.add(sha, node)
}

// giveUp reports whether the rest of the wave should go to S3 without
// asking L1 and the L2: once behindRefuseMax blocks went badly (refused,
// or pinned only after a wait past fastAckSlowPin) and more went badly than
// well. A node that is down, refusing or slow costs the wave a few blocks'
// budgets, not one per block; S3 at full width is faster. Once true it
// stays true.
func (f *fastAckSet) giveUp(refused int64) bool {
	if f.gaveUp.Load() {
		return true
	}
	slow := f.slow.Load()
	bad, good := refused+slow, f.pinned.Load()-slow
	if bad < behindRefuseMax || bad <= good {
		return false
	}
	f.gaveUp.Store(true)
	return true
}

// refusal is the count of refused blocks and the first reason.
func (f *fastAckSet) refusal() (int64, error) {
	n := f.refused.Load()
	if p := f.refusedErr.Load(); p != nil {
		return n, *p
	}
	return n, nil
}

// admit takes one block's room: false sends the block to S3 before the
// ack instead. Only a block about to be pinned takes room (a reused or
// duplicate one never does).
func (f *fastAckSet) admit() bool {
	if f.m == nil {
		return true
	}
	if f.held.Add(1) > int64(behindMaxBlocks) {
		f.held.Add(-1)
		f.noRoom.Add(1)
		return false
	}
	if f.m.behindReserveBlocks(1) == 0 {
		f.held.Add(-1)
		f.noRoom.Add(1)
		return false
	}
	return true
}

// unadmit gives back the room of one admitted block that went to S3.
func (f *fastAckSet) unadmit() {
	if f.m != nil {
		f.held.Add(-1)
		f.m.behindUnreserveBlocks(1)
	}
}

// releaseRoom gives back the room still held: the try's end.
func (f *fastAckSet) releaseRoom() {
	if f.m != nil {
		f.m.behindUnreserveBlocks(int(f.held.Swap(0)))
	}
}

func (f *fastAckSet) add(sha, node string) {
	f.mu.Lock()
	f.shas = append(f.shas, sha)
	f.nodes = append(f.nodes, node)
	f.mu.Unlock()
	f.pinned.Add(1)
}

// list returns the blocks, the node of each, and the most common node.
func (f *fastAckSet) list() ([]string, []string, string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count, top := map[string]int{}, ""
	for _, n := range f.nodes {
		if count[n]++; count[n] > count[top] {
			top = n
		}
	}
	return append([]string(nil), f.shas...), append([]string(nil), f.nodes...), top
}

type fastAckPut struct {
	org    string
	sha    string
	commit string    // "" for a marker of the per-block format
	key    string    // the commit's marker key (markerKey); "" as commit
	at     time.Time // when it was queued (the test delay counts from here)
}

// fastAckS3Delay holds each fast-acked block's S3 PUT back this long after
// it was queued. Tests only (PT_VOL_FAST_ACK_S3_DELAY_MS): it widens the
// window in which L1 and L2 are the only copies.
var fastAckS3Delay = func() time.Duration {
	v, err := strconv.Atoi(os.Getenv("PT_VOL_FAST_ACK_S3_DELAY_MS"))
	if err != nil || v <= 0 {
		return 0
	}
	return time.Duration(v) * time.Millisecond
}()

// faCommit is one commit's blocks still waiting for S3.
type faCommit struct {
	org  string
	left map[string]int
	// m is the mount whose unsaved bytes they count in (nil after a
	// restart: the host's only).
	m *Mount
}

// fastAckMarker is the s3pending/c.<commitId> file.
type fastAckMarker struct {
	Org  string   `json:"org"`
	Shas []string `json:"shas"`
	// Behind: a format 2 commit whose chunk write follows its ack; a job
	// file beside it (chunkbehind.go) says what to write. A daemon that
	// predates the field ignores it and stores the blocks whole.
	Behind bool `json:"behind,omitempty"`
}

func (d *Daemon) pendingPath(org, sha string) string {
	return filepath.Join(d.cfg.DataDir, "s3pending", org+"."+sha)
}

// markerPath is the marker of one recorded try of a commit, by its key.
func (d *Daemon) markerPath(key string) string {
	return filepath.Join(d.cfg.DataDir, "s3pending", "c."+key)
}

// Marker keys. Each try of a commit that records pending blocks gets a
// marker (and, behind the ack, a job file) of its own: the commit id when
// no other try of it holds one, else <commit>.<n>. A try whose submit
// failed may leave a job running while the next try records its own; with
// one key for both, the first job's end removed the second's marker, and
// a restart in between found nothing to pin or run again. A key is in use
// from markerKey until its files are gone.

// markerCommit is the commit id of a marker key; ok=false for a key that
// is not one.
func markerCommit(key string) (string, bool) {
	id, n, dotted := strings.Cut(key, ".")
	if validID(id) != nil {
		return "", false
	}
	if dotted {
		if v, err := strconv.Atoi(n); err != nil || v <= 0 || strconv.Itoa(v) != n {
			return "", false
		}
	}
	return id, true
}

// markerKey takes a key that no marker of this process, or on disk, holds.
func (d *Daemon) markerKey(commitID string) string {
	d.markerMu.Lock()
	defer d.markerMu.Unlock()
	if d.markerKeys == nil {
		d.markerKeys = map[string]bool{}
	}
	for n := 0; ; n++ {
		key := commitID
		if n > 0 {
			key += "." + strconv.Itoa(n)
		}
		if d.markerKeys[key] {
			continue
		}
		if _, err := os.Stat(d.markerPath(key)); !errors.Is(err, os.ErrNotExist) {
			continue
		}
		d.markerKeys[key] = true
		return key
	}
}

// claimMarkerKey marks a key a previous daemon left in use, and reports
// whether it was free in this process.
func (d *Daemon) claimMarkerKey(key string) bool {
	d.markerMu.Lock()
	defer d.markerMu.Unlock()
	if d.markerKeys == nil {
		d.markerKeys = map[string]bool{}
	}
	free := !d.markerKeys[key]
	d.markerKeys[key] = true
	return free
}

// dropMarkerKey frees a key whose files are gone.
func (d *Daemon) dropMarkerKey(key string) {
	d.markerMu.Lock()
	defer d.markerMu.Unlock()
	delete(d.markerKeys, key)
}

// fastAckL2Budget bounds one block's pinned L2 write, waits included: a
// busy node is waited out within the client's queue budget (2 s;
// regionalcache.Client.PutPinned paces and asks again) plus the write
// itself, a node that is down or full fails at once.
const fastAckL2Budget = 5 * time.Second

// fastAckBlock stores one block durably on L1 and on the L2 at the same
// time. An error leaves nothing pinned (the caller PUTs to S3 instead) and
// says which tier refused and why.
func (d *Daemon) fastAckBlock(ctx context.Context, org, sha string, raw []byte) (string, error) {
	return d.fastAckBlockUntil(ctx, org, sha, raw, time.Now().Add(fastAckPinFor))
}

// fastAckBlockUntil is fastAckBlock with the L2 pin held until until.
func (d *Daemon) fastAckBlockUntil(ctx context.Context, org, sha string, raw []byte, until time.Time) (string, error) {
	d.l1.Pin(org, sha)
	var l1err error
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		l1err = d.l1.InsertDurable(org, sha, raw)
	}()
	lctx, cancel := context.WithTimeout(ctx, fastAckL2Budget)
	node, l2err := d.l2.putPinnedHold(lctx, org, sha, raw, until)
	cancel()
	wg.Wait()
	if l1err != nil || l2err != nil {
		d.l1.Unpin(org, sha)
		if l2err == nil {
			go d.releaseL2(org, sha, false, until)
		}
		if l1err != nil {
			return "", fmt.Errorf("%w: L1: %v", errBehindPin, l1err)
		}
		return "", fmt.Errorf("%w: L2: %v", errBehindPin, l2err)
	}
	return node, nil
}

// recordFastAck makes a commit's fast-acked blocks durable as pending, under
// a marker key of the try's own. The caller queues their S3 PUTs
// (trackFastAck) once the control plane has answered the commit: a PUT that
// landed (a block already in S3 answers at once) and was reported flushed
// before the commit recorded its pending rows would leave those rows behind
// for good.
func (d *Daemon) recordFastAck(commitID, org string, shas []string) (string, error) {
	b, err := json.Marshal(fastAckMarker{Org: org, Shas: shas})
	if err != nil {
		return "", err
	}
	key := d.markerKey(commitID)
	if err := writeFileSynced(d.markerPath(key), b); err != nil {
		_ = os.Remove(d.markerPath(key))
		d.dropMarkerKey(key)
		return "", err
	}
	return key, nil
}

// trackFastAck queues the S3 PUTs of one recorded try (key) of commitID,
// and counts its blocks in the host's (and m's) unsaved bytes until each
// one's PUT lands (fastDone). The PUTs wait in faBacklog, not in a sender
// per commit: under a long S3 outage, s3Queue stays full.
func (d *Daemon) trackFastAck(key, commitID, org string, shas []string, m *Mount) {
	c := &faCommit{org: org, left: map[string]int{}, m: m}
	for _, s := range shas {
		c.left[s]++
	}
	b := int64(len(shas)) * BlockSize
	d.faUnsaved.Add(b)
	if m != nil {
		m.faUnsaved.Add(b)
	}
	now := time.Now()
	d.faMu.Lock()
	if d.fa == nil {
		d.fa = map[string]*faCommit{}
	}
	d.fa[key] = c
	for _, s := range shas {
		d.faBacklog = append(d.faBacklog, fastAckPut{org: org, sha: s, commit: commitID, key: key, at: now})
	}
	if d.faWake == nil {
		d.faWake = make(chan struct{}, 1)
	}
	wake := d.faWake
	d.faMu.Unlock()
	select {
	case wake <- struct{}{}:
	default:
	}
	if d.faFeedOn.CompareAndSwap(false, true) {
		go d.feedFastAck(wake)
	}
	d.startFastAckPins()
}

// feedFastAck moves the tracked PUTs from faBacklog into s3Queue, in order:
// the one goroutine that waits on a full queue.
func (d *Daemon) feedFastAck(wake chan struct{}) {
	for {
		d.faMu.Lock()
		if len(d.faBacklog) == 0 {
			d.faBacklog = nil
			d.faMu.Unlock()
			select {
			case <-wake:
				continue
			case <-d.ctx.Done():
				return
			}
		}
		p := d.faBacklog[0]
		d.faBacklog[0] = fastAckPut{}
		d.faBacklog = d.faBacklog[1:]
		d.faMu.Unlock()
		select {
		case d.s3Queue <- p:
		case <-d.ctx.Done():
			return
		}
	}
}

// startFastAckPins starts keepFastAckPinned once per daemon, with the
// interval as it is now (0, or no L2: not started).
func (d *Daemon) startFastAckPins() {
	every := behindRepinEvery
	if every <= 0 || d.l2 == nil || d.l2.c == nil || !d.faPinsOn.CompareAndSwap(false, true) {
		return
	}
	go d.keepFastAckPinned(every)
}

// keepFastAckPinned extends, every interval, the L2 pins of every block of
// every fast-acked try still waiting for S3: queued behind a full s3Queue,
// held by a sender, or retrying alike. An S3 outage longer than
// fastAckPinFor must not let the pins run out: a host that dies then would
// find its blocks gone from the L2 (flush_l2 Missing) and its acknowledged
// commits rewound. A block the node lost is written to it again from L1.
func (d *Daemon) keepFastAckPinned(every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-d.ctx.Done():
			return
		case <-t.C:
		}
		byOrg := map[string][]string{}
		d.faMu.Lock()
		for _, c := range d.fa {
			for s := range c.left {
				byOrg[c.org] = append(byOrg[c.org], s)
			}
		}
		d.faMu.Unlock()
		for org, shas := range byOrg {
			sort.Strings(shas)
			shas = slices.Compact(shas)
			if n := d.repinShas(d.ctx, org, shas, true); n > 0 {
				log.Printf("[vold] fast-ack: %d of %d pending blocks of %s not pinned again on the L2", n, len(shas), org)
			}
		}
	}
}

// abandonFastAck lets go of a recorded try the control plane never heard of
// (its submit was never sent): nothing references its blocks, so the pins
// and the marker go. A later try pins them again.
func (d *Daemon) abandonFastAck(key, org string, shas []string) {
	_ = os.Remove(d.markerPath(key))
	d.dropMarkerKey(key)
	until := time.Now().Add(fastAckPinFor)
	for _, s := range shas {
		d.l1.Unpin(org, s)
		go d.releaseL2(org, s, false, until)
	}
}

// putPendingNow stores fast-acked blocks in S3 before the commit goes on,
// when their marker could not be written. The pins go either way: a retry of
// the commit pins them again.
func (d *Daemon) putPendingNow(ctx context.Context, org string, shas []string) (err error) {
	defer func() {
		for _, s := range shas {
			d.l1.Unpin(org, s)
			go d.releaseL2(org, s, err == nil, time.Now().Add(fastAckPinFor))
		}
	}()
	var wg sync.WaitGroup
	errc := make(chan error, len(shas))
	sem := make(chan struct{}, max(d.cfg.Parallelism, 1))
	for _, s := range shas {
		wg.Add(1)
		go func(s string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			if err := d.putFromL1(ctx, org, s); err != nil {
				errc <- err
			}
		}(s)
	}
	wg.Wait()
	close(errc)
	return <-errc
}

// putFromL1 PUTs one block to S3 from its L1 copy (else the L2), checking
// that the bytes still hash to sha.
func (d *Daemon) putFromL1(ctx context.Context, org, sha string) error {
	buf := make([]byte, BlockSize)
	if _, err := d.l1.ReadAt(ctx, org, sha, buf, 0, func(c context.Context) ([]byte, error) {
		return d.l2.get(c, org, sha)
	}); err != nil {
		return fmt.Errorf("block %s: %w", sha, err)
	}
	if got := sum(buf).String(); got != sha {
		return fmt.Errorf("block %s: the local copy hashes to %s", sha, got)
	}
	var err error
	if fs, ok := d.cfg.Store.(freshPutter); ok {
		_, _, err = fs.PutFresh(ctx, org, buf)
	} else {
		_, _, err = d.cfg.Store.Put(ctx, org, buf)
	}
	return err
}

// fastAckLoop finishes the S3 PUTs of fast-acked blocks.
func (d *Daemon) fastAckLoop() {
	for {
		select {
		case <-d.ctx.Done():
			return
		case p := <-d.s3Queue:
			if wait := time.Until(p.at.Add(fastAckS3Delay)); fastAckS3Delay > 0 && wait > 0 {
				select {
				case <-d.ctx.Done():
					return
				case <-time.After(wait):
				}
			}
			// Until the PUT lands, L1 and the L2 hold the only copies. A
			// commit's blocks have their L2 pins extended by keepFastAckPinned
			// (queued or retrying alike); a per-block one, which no commit
			// tracks, is extended here while its PUT keeps failing.
			pinnedAt := p.at
			for attempt := 0; ; attempt++ {
				if every := behindRepinEvery; p.key == "" && every > 0 && d.l2.c != nil && time.Since(pinnedAt) >= every {
					d.repinShas(d.ctx, p.org, []string{p.sha}, true)
					pinnedAt = time.Now()
				}
				ctx, cancel := context.WithTimeout(d.lane(d.ctx, "fastack"), time.Minute)
				err := d.putFromL1(ctx, p.org, p.sha)
				cancel()
				if err == nil {
					d.fastDone(p)
					break
				}
				if d.ctx.Err() != nil {
					return
				}
				if attempt == 5 || attempt%60 == 59 {
					log.Printf("[vold] fast-ack S3 put %s/%s: %v (still retrying)", p.org, p.sha, err)
				}
				if attempt == 30 && !d.l1.Has(p.org, p.sha) {
					// A head commit references this block and no copy of it
					// is left that this host can reach. The marker stays (a
					// later restart tries again), and an operator must know.
					d.alert("vold.fast_ack_block_lost", fmt.Errorf("a fast-acked volume block is on neither L1 nor L2 and never reached S3: %w", err),
						map[string]string{"org": p.org, "sha": p.sha, "commitId": p.commit})
				}
				select {
				case <-d.ctx.Done():
					return
				case <-time.After(min(time.Duration(attempt+1)*time.Second, 30*time.Second)):
				}
			}
		}
	}
}

// fastDone records one fast-acked block's S3 copy.
func (d *Daemon) fastDone(p fastAckPut) {
	d.l1.Unpin(p.org, p.sha)
	go d.releaseL2(p.org, p.sha, true, time.Time{})
	d.noteFlushed(p.commit, p.sha)
	if p.key == "" {
		_ = os.Remove(d.pendingPath(p.org, p.sha))
		return
	}
	d.faMu.Lock()
	c := d.fa[p.key]
	done := false
	if c != nil {
		d.faUnsaved.Add(-BlockSize)
		if c.m != nil {
			c.m.faUnsaved.Add(-BlockSize)
		}
		if c.left[p.sha]--; c.left[p.sha] <= 0 {
			delete(c.left, p.sha)
		}
		if len(c.left) == 0 {
			delete(d.fa, p.key)
			done = true
		}
	}
	d.faMu.Unlock()
	if done {
		// This try's marker only: another try of the commit has its own.
		_ = os.Remove(d.markerPath(p.key))
		d.dropMarkerKey(p.key)
	}
}

// pendingPins lists every block a previous daemon left pending, for L1 to
// pin before its first eviction. The blocks of a marker that cannot be read
// in time are pinned once it can be (requeueFastAck).
func pendingPins(dataDir string) [][2]string {
	var pins [][2]string
	until := time.Now().Add(readAgainFor)
	ents, _ := readAgain(until, func() ([]os.DirEntry, error) { return os.ReadDir(filepath.Join(dataDir, "s3pending")) })
	for _, e := range ents {
		name := e.Name()
		if key, ok := strings.CutPrefix(name, "c."); ok {
			if _, ok := markerCommit(key); !ok {
				continue
			}
			var mk fastAckMarker
			b, err := readAgain(until, func() ([]byte, error) { return os.ReadFile(filepath.Join(dataDir, "s3pending", name)) })
			if err != nil || json.Unmarshal(b, &mk) != nil {
				continue
			}
			for _, s := range mk.Shas {
				if validSha(s) == nil {
					pins = append(pins, [2]string{mk.Org, s})
				}
			}
			continue
		}
		if org, sha, ok := strings.Cut(name, "."); ok && validSha(sha) == nil {
			pins = append(pins, [2]string{org, sha})
		}
	}
	return pins
}

// requeueFastAck resumes the S3 PUTs a previous daemon left pending. A
// marker that cannot be read stays, and is read again until it can be: its
// commit was acknowledged, and the blocks it names may be nowhere but here.
func (d *Daemon) requeueFastAck() {
	left, err := d.requeueMarkers(nil, false)
	d.pruneBehindFiles()
	paged, since := false, time.Now()
	for pause := readAgainPause; err != nil; pause = min(2*pause, 30*time.Second) {
		if !paged && time.Since(since) >= readAgainFor {
			paged = true
			d.alert("vold.fastack_marker_unreadable", fmt.Errorf("blocks of acknowledged commits wait on this host for their upload, and their record cannot be read (%w); it is read again until it can be", err), nil)
		}
		select {
		case <-d.ctx.Done():
			return
		case <-time.After(pause):
		}
		left, err = d.requeueMarkers(left, true)
	}
}

// requeueMarkers resumes what the markers called names hold (nil: every one
// there is). It returns those it cannot read, and why: nil with an error is
// all of them. again: a commit of this process may have written one since.
func (d *Daemon) requeueMarkers(names []string, again bool) (left []string, why error) {
	dir := filepath.Join(d.cfg.DataDir, "s3pending")
	if names == nil {
		ents, err := os.ReadDir(dir)
		if err != nil {
			return nil, err
		}
		for _, e := range ents {
			names = append(names, e.Name())
		}
	}
	for _, name := range names {
		if key, ok := strings.CutPrefix(name, "c."); ok {
			id, ok := markerCommit(key)
			if !ok {
				continue
			}
			var mk fastAckMarker
			b, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					left, why = append(left, name), err
				}
				continue
			}
			if err := json.Unmarshal(b, &mk); err != nil {
				// Written with an fsync before the ack: a torn one was never
				// acknowledged, so its blocks are not referenced.
				log.Printf("[vold] fast-ack marker %s is torn (%v); dropped", name, err)
				_ = os.Remove(filepath.Join(dir, name))
				continue
			}
			var shas []string
			for _, s := range mk.Shas {
				if validSha(s) == nil {
					shas = append(shas, s)
				}
			}
			if len(shas) == 0 {
				_ = os.Remove(filepath.Join(dir, name))
				continue
			}
			if free := d.claimMarkerKey(key); !free && again {
				continue // this process's own
			}
			// The earlier process's L2 pins: held here until stored, as
			// many times as they will be let go.
			for _, s := range shas {
				d.l2.hold(mk.Org, s)
				d.l1.TakePin(mk.Org, s)
			}
			if mk.Behind {
				if d.recoverBehind(key, id, mk, shas) {
					continue
				}
				// No usable job: the blocks go whole, and the files with them.
				d.dropBehindFiles(key)
			}
			d.trackFastAck(key, id, mk.Org, shas, nil)
			continue
		}
		org, sha, ok := strings.Cut(name, ".")
		if !ok || validSha(sha) != nil {
			continue
		}
		d.l2.hold(org, sha)
		d.l1.TakePin(org, sha)
		select {
		case d.s3Queue <- fastAckPut{org: org, sha: sha, at: time.Now()}:
		case <-d.ctx.Done():
			return nil, nil
		}
	}
	return left, why
}

// hasRecipe reports whether the store holds a recipe for block sha (format
// 2 stores a block that way, never whole). A store that keeps no recipes
// answers false.
func (d *Daemon) hasRecipe(ctx context.Context, org, sha string) (bool, error) {
	var err error
	switch st := d.cfg.Store.(type) {
	case interface {
		GetRecipeFresh(context.Context, string, string) (*volimg.Recipe, error)
	}:
		_, err = st.GetRecipeFresh(ctx, org, sha)
	case interface {
		GetRecipe(context.Context, string, string) (*volimg.Recipe, error)
	}:
		_, err = st.GetRecipe(ctx, org, sha)
	default:
		return false, nil
	}
	if errors.Is(err, volimg.ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}

// ---- blocks-flushed reports ----

const (
	flushedBatch = 1000
	flushedMax   = 200_000
)

type flushedBlock struct {
	commit string
	sha    string
	stored *int64 // FlushedReport.StoredBytes
}

func (d *Daemon) noteFlushed(commit, sha string) { d.noteFlushedStored(commit, sha, nil) }

func (d *Daemon) noteFlushedStored(commit, sha string, stored *int64) {
	if _, ok := d.cfg.CP.(BlocksCP); !ok {
		return
	}
	d.flushedMu.Lock()
	if len(d.flushed) >= flushedMax {
		// The control plane is unreachable for long: it copies what it never
		// heard about from the L2 itself (volume.flush_l2).
		d.flushed = d.flushed[len(d.flushed)/2:]
	}
	d.flushed = append(d.flushed, flushedBlock{commit: commit, sha: sha, stored: stored})
	d.flushedMu.Unlock()
}

// Bounds of one batched report (the control plane's VOL_REPORT_ITEMS_MAX and
// VOL_REPORT_SHAS_MAX allow more: the rest of a tick waits for the next send).
const (
	flushedBatchCommits = 64
	flushedBatchShas    = 16_000
)

// flushedLoop reports fast-acked blocks that reached S3: every commit's in
// one batched report per tick when the control plane takes them
// (reportFlushedBatch), else in batches of one commit's blocks.
func (d *Daemon) flushedLoop() {
	t := time.NewTicker(500 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-d.ctx.Done():
			return
		case <-t.C:
		}
		bc, ok := d.cfg.CP.(BlocksCP)
		if !ok {
			continue
		}
		if bb, ok := d.cfg.CP.(BlocksBatchCP); ok && CPTakesReports() {
			for d.reportFlushedBatch(bb) {
			}
			continue
		}
		for {
			d.flushedMu.Lock()
			if len(d.flushed) == 0 {
				d.flushedMu.Unlock()
				break
			}
			commit := d.flushed[0].commit
			var shas []string
			var rest []flushedBlock
			for _, f := range d.flushed {
				if f.commit == commit && len(shas) < flushedBatch {
					shas = append(shas, f.sha)
				} else {
					rest = append(rest, f)
				}
			}
			d.flushedMu.Unlock()
			ctx, cancel := context.WithTimeout(d.ctx, 15*time.Second)
			err := bc.BlocksFlushed(ctx, commit, shas)
			cancel()
			if err != nil && httpStatus(err) != 404 && httpStatus(err) != 400 {
				log.Printf("[vold] report %d flushed blocks of %s: %v (retrying)", len(shas), commit, err)
				break
			}
			d.flushedMu.Lock()
			// Reports noted meanwhile stay, after the ones not sent.
			if n := len(shas) + len(rest); len(d.flushed) >= n {
				d.flushed = append(rest, d.flushed[n:]...)
			} else {
				d.flushed = rest
			}
			d.flushedMu.Unlock()
		}
	}
}

// reportFlushedBatch sends one batched report of the blocks noted flushed,
// up to flushedBatchCommits commits and flushedBatchShas blocks, oldest
// first. A block whose report was answered (or refused for good: 400, 404)
// leaves the queue; the rest stay, ahead of the ones noted meanwhile. It
// reports whether it sent a full batch with nothing left unanswered, so the
// caller sends the next one at once.
func (d *Daemon) reportFlushedBatch(bb BlocksBatchCP) bool {
	d.flushedMu.Lock()
	n := len(d.flushed)
	if n == 0 {
		d.flushedMu.Unlock()
		return false
	}
	idx := map[string]int{}
	var reports []FlushedReport
	var owner []int // owner[i]: the report d.flushed[i] went in, -1 for none
	total := 0
	for _, f := range d.flushed[:n] {
		i, ok := idx[f.commit]
		if !ok && len(reports) < flushedBatchCommits && total < flushedBatchShas {
			i, ok = len(reports), true
			idx[f.commit] = i
			reports = append(reports, FlushedReport{CommitID: f.commit, StoredBytes: f.stored})
		}
		if !ok || total >= flushedBatchShas || len(reports[i].Shas) >= flushedBatch {
			owner = append(owner, -1)
			continue
		}
		reports[i].Shas = append(reports[i].Shas, f.sha)
		owner = append(owner, i)
		total++
	}
	d.flushedMu.Unlock()
	ctx, cancel := context.WithTimeout(d.ctx, 15*time.Second)
	errs, err := bb.BlocksFlushedBatch(ctx, reports)
	cancel()
	if err != nil {
		log.Printf("[vold] report flushed blocks of %d commits: %v (retrying)", len(reports), err)
		return false
	}
	done := make([]bool, len(reports))
	retry := 0
	for i := range reports {
		var e error
		if i < len(errs) {
			e = errs[i]
		}
		if e == nil || httpStatus(e) == 404 || httpStatus(e) == 400 {
			done[i] = true
			continue
		}
		retry++
		if retry == 1 {
			log.Printf("[vold] report %d flushed blocks of %s: %v (retrying)", len(reports[i].Shas), reports[i].CommitID, e)
		}
	}
	d.flushedMu.Lock()
	if len(d.flushed) < n {
		// noteFlushed dropped the oldest half meanwhile (the queue overran):
		// what was sent is no longer where it was. Kept as it is; a block
		// reported twice is answered as cleared.
		d.flushedMu.Unlock()
		return false
	}
	keep := make([]flushedBlock, 0, len(d.flushed)-n+len(owner))
	for j, f := range d.flushed[:n] {
		if owner[j] < 0 || !done[owner[j]] {
			keep = append(keep, f)
		}
	}
	if len(d.flushed) > n {
		keep = append(keep, d.flushed[n:]...)
	}
	d.flushed = keep
	left := len(d.flushed)
	d.flushedMu.Unlock()
	return retry == 0 && left > 0 && left < n
}

// ---- volume.flush_l2 ----

// FlushL2Result is the volume.flush_l2 command result. Failed blocks (the
// L2 or S3 erred) are neither: they stay pending, and the control plane
// sends them again.
type FlushL2Result struct {
	Flushed []string `json:"flushed"`
	Missing []string `json:"missing"`
	Failed  []string `json:"failed"`
}

// FlushL2 copies blocks another host fast-acked (and died before storing in
// S3) from the L2 to S3: each is read back verified (the frame must name
// this org and decode to the sha) from node, where the writer put it, or any
// node of the ring, then stored and reported flushed. A block is Missing
// only when node answered a definite 404 and S3 answered that it does not
// have it: the control plane rewinds the volume on a missing block, so
// anything short of that proof (a node down or not in this host's ring, a
// failed HEAD) is Failed and sent again.
func (d *Daemon) FlushL2(ctx context.Context, org, node string, shas []string) (FlushL2Result, error) {
	res := FlushL2Result{Flushed: []string{}, Missing: []string{}, Failed: []string{}}
	if d.cfg.Store == nil {
		return res, ErrStoreDisabled
	}
	if d.l2.c == nil {
		return res, &CodedError{Code: "unavailable", Msg: "no regional cache on this host", Retryable: true}
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 16)
	var firstErr error
	fail := func(s string, err error) {
		mu.Lock()
		defer mu.Unlock()
		res.Failed = append(res.Failed, s)
		if firstErr == nil {
			firstErr = err
		}
	}
	for _, s := range shas {
		if validSha(s) != nil {
			continue
		}
		wg.Add(1)
		go func(s string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			raw, err := d.l2.getAt(ctx, org, s, node)
			if err == nil && sum(raw).String() != s {
				err = fmt.Errorf("l2 copy of %s hashes to %s", s, sum(raw).String())
			}
			if err != nil {
				// The writer may have stored it and died before it said so:
				// a block already in S3 is flushed, never missing.
				ok, herr := d.cfg.Store.Has(ctx, org, s)
				if herr == nil && !ok {
					// A format 2 block is stored as a recipe, not whole: the
					// writer's behind job may have stored it and died.
					ok, herr = d.hasRecipe(ctx, org, s)
				}
				switch {
				case herr == nil && ok:
					mu.Lock()
					res.Flushed = append(res.Flushed, s)
					mu.Unlock()
				case herr == nil && errors.Is(err, os.ErrNotExist):
					mu.Lock()
					res.Missing = append(res.Missing, s)
					mu.Unlock()
				case herr != nil:
					fail(s, herr)
				default:
					fail(s, err)
				}
				return
			}
			if fs, ok := d.cfg.Store.(freshPutter); ok {
				_, _, err = fs.PutFresh(ctx, org, raw)
			} else {
				_, _, err = d.cfg.Store.Put(ctx, org, raw)
			}
			if err != nil {
				fail(s, err)
				return
			}
			mu.Lock()
			res.Flushed = append(res.Flushed, s)
			mu.Unlock()
		}(s)
	}
	wg.Wait()
	// The control plane takes the result as the report: these rows belong
	// to the host that wrote them, not to this one.
	for _, s := range res.Flushed {
		go d.l2.unpinForeign(org, s)
	}
	if firstErr != nil {
		log.Printf("[vold] flush_l2 for %s: %d flushed, %d missing, %d failed (first: %v)", org, len(res.Flushed), len(res.Missing), len(res.Failed), firstErr)
	}
	return res, nil
}
