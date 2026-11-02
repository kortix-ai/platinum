//go:build linux

package vold

import (
	"context"
	"log"
	"math/rand/v2"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// Write-behind: a mount that holds a lot of uncommitted data uploads the
// blocks the guest has stopped writing before any commit asks for them, so
// a large commit mostly finds its blocks stored already.
//
// Every write bumps its block's write sequence (wseq) after the bytes are in
// the overlay. The scanner composes an idle block (base plus the active
// epoch), reading the sequence before it starts; the upload is recorded
// against that sequence. A commit takes the recorded sha only when the
// block's sequence has not moved since, the epoch is the same and nothing
// was replayed into it, and the base block under it is unchanged: any write
// that could have torn the scanner's read bumps the sequence afterwards and
// voids the record.
//
// It runs for mounts whose policy allows it (the control plane allows it for
// every host with the capability). PT_VOL_WRITE_BEHIND=0 turns it off on a
// host, and PT_VOL_WB_VERIFY (a percent, default 1) recomposes that share of
// reused blocks at commit and refuses a record that no longer matches.
// TestWriteBehindFuzz is what keeps it on.

const (
	wbMinDirty  = 32          // dirty blocks in the active epoch before it runs
	wbIdle      = time.Second // a block unwritten this long is taken
	wbScanEvery = 500 * time.Millisecond
	wbMaxAge    = 12 * time.Hour // a record older than this is not reused
)

type wbRec struct {
	sha   Sha
	wseq  uint64
	base  Sha
	epoch int
	at    time.Time
}

type wbSeen struct {
	wseq uint64
	at   time.Time
}

// mountWB is one mount's write-behind state.
type mountWB struct {
	mu    sync.Mutex
	recs  map[int64]wbRec
	seen  map[int64]wbSeen
	epoch int
	busy  map[int64]bool
}

type writeBehind struct {
	d         *Daemon
	enabled   bool
	verifyPct int
	sem       chan struct{}
	idle      time.Duration

	uploaded, reused, refused, torn atomic.Int64
}

// writeBehindOn: PT_VOL_WRITE_BEHIND=0 turns the write-behind off.
func writeBehindOn() bool { return os.Getenv("PT_VOL_WRITE_BEHIND") != "0" }

func newWriteBehind(d *Daemon) *writeBehind {
	wb := &writeBehind{d: d, enabled: writeBehindOn(), verifyPct: 1, idle: wbIdle}
	if v, err := strconv.Atoi(os.Getenv("PT_VOL_WB_VERIFY")); err == nil && v >= 0 && v <= 100 {
		wb.verifyPct = v
	}
	// A quarter of the store's slots at most: commits and guest reads keep
	// the rest.
	wb.sem = make(chan struct{}, max(1, d.cfg.Parallelism/4))
	if wb.enabled {
		log.Printf("[vold] write-behind on (verify %d%%)", wb.verifyPct)
		go wb.loop()
	}
	return wb
}

func (w *writeBehind) on() bool { return w != nil && w.enabled }

func (w *writeBehind) loop() {
	t := time.NewTicker(wbScanEvery)
	defer t.Stop()
	for {
		select {
		case <-w.d.ctx.Done():
			return
		case <-t.C:
		}
		if w.d.commitUploads.Load() > 0 {
			continue // a commit's own uploads come first
		}
		for _, m := range w.d.All() {
			if m.st.ReadOnly || m.closed.Load() || !m.st.Policy.WriteBehind || m.st.Policy.Format >= FormatChunked {
				continue
			}
			w.scanGuarded(m)
		}
	}
}

// scanGuarded is scan for the loop: a fault reading the epoch files ends
// this scan (and fences a live epoch), never the daemon.
func (w *writeBehind) scanGuarded(m *Mount) {
	defer faultsAsPanics()()
	defer m.recoverFault("write-behind scan")
	w.scan(m)
}

// scan uploads the active epoch's idle blocks.
func (w *writeBehind) scan(m *Mount) {
	ls := m.acquire()
	handed := false // the upload goroutine releases ls once it took it over
	defer func() {
		if !handed {
			m.release(ls)
		}
	}()
	a := ls.active
	if a == nil || len(ls.frozen) > 0 || a.bm.wseq == nil {
		// With an epoch waiting for its commit, the layers under the active
		// one are not the base the commit will compose on.
		return
	}
	dirty := a.bm.dirtyBlocks()
	if len(dirty) < wbMinDirty {
		return
	}
	s := &m.wb
	todo := w.idleBlocks(s, a, dirty, time.Now())
	if len(todo) == 0 {
		return
	}
	handed = true
	go func() {
		defer m.release(ls)
		var wg sync.WaitGroup
		for _, blk := range todo {
			if w.d.commitUploads.Load() > 0 || w.d.ctx.Err() != nil {
				s.mu.Lock()
				delete(s.busy, blk)
				s.mu.Unlock()
				continue
			}
			w.sem <- struct{}{}
			wg.Add(1)
			go func(blk int64) {
				defer wg.Done()
				defer func() { <-w.sem }()
				w.upload(m, ls, a, blk)
			}(blk)
		}
		wg.Wait()
	}()
}

// idleBlocks marks busy, and returns, the dirty blocks of a that no write
// touched for w.idle. The lock is released by a defer, so a fault reading
// the epoch cannot leave it held.
func (w *writeBehind) idleBlocks(s *mountWB, a *epoch, dirty []int64, now time.Time) []int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.epoch != a.id || s.recs == nil {
		s.recs, s.seen, s.busy, s.epoch = map[int64]wbRec{}, map[int64]wbSeen{}, map[int64]bool{}, a.id
	}
	var todo []int64
	for _, blk := range dirty {
		q := a.bm.wseqOf(blk)
		if r, ok := s.recs[blk]; ok && r.wseq == q {
			continue
		}
		if s.busy[blk] {
			continue
		}
		if sn, ok := s.seen[blk]; ok && sn.wseq == q {
			if now.Sub(sn.at) >= w.idle {
				todo = append(todo, blk)
			}
			continue
		}
		s.seen[blk] = wbSeen{wseq: q, at: now}
	}
	for _, blk := range todo {
		s.busy[blk] = true
	}
	return todo
}

// upload composes one block of the active epoch a and stores it. A fault
// reading the epoch fails this block (and fences a live epoch), never the
// daemon.
func (w *writeBehind) upload(m *Mount, ls *layerSet, a *epoch, blk int64) {
	s := &m.wb
	defer func() {
		s.mu.Lock()
		delete(s.busy, blk)
		s.mu.Unlock()
	}()
	defer faultsAsPanics()()
	defer m.recoverFault("write-behind upload")
	ctx, cancel := context.WithTimeout(m.d.lane(m.d.ctx, "wb/"+m.key()), time.Minute)
	defer cancel()
	q := a.bm.wseqOf(blk)
	base := ls.base.Blocks[blk]
	buf := make([]byte, BlockSize)
	sha, err := m.composeBlock(ctx, a, ls.base, blk, buf)
	if err != nil {
		return
	}
	if a.bm.wseqOf(blk) != q {
		w.torn.Add(1)
		return // written while composed: the next scan tries again
	}
	if !sha.IsZero() {
		var up bool
		if fs, ok := m.d.cfg.Store.(freshPutter); ok {
			_, up, err = fs.PutFresh(ctx, m.org(), buf)
		} else {
			_, up, err = m.d.cfg.Store.Put(ctx, m.org(), buf)
		}
		if err != nil {
			return
		}
		if up {
			w.uploaded.Add(1)
		}
	}
	s.mu.Lock()
	if s.epoch == a.id && s.recs != nil {
		s.recs[blk] = wbRec{sha: sha, wseq: q, base: base, epoch: a.id, at: time.Now()}
	}
	s.mu.Unlock()
}

// wbReuse returns the stored sha of block blk of the frozen epoch e when the
// write-behind stored exactly what a compose would produce now.
func (m *Mount) wbReuse(ctx context.Context, e *epoch, base *ImageMap, blk int64, buf []byte) (Sha, bool) {
	w := m.d.wb
	if !w.on() || e.replay != nil || e.bm.wseq == nil {
		return Sha{}, false
	}
	s := &m.wb
	s.mu.Lock()
	r, ok := s.recs[blk]
	s.mu.Unlock()
	if !ok || r.epoch != e.id || r.wseq != e.bm.wseqOf(blk) || r.base != base.Blocks[blk] || time.Since(r.at) > wbMaxAge {
		return Sha{}, false
	}
	if w.verifyPct > 0 && rand.IntN(100) < w.verifyPct {
		got, err := m.composeBlock(ctx, e, base, blk, buf)
		if err != nil || got != r.sha {
			w.refused.Add(1)
			m.d.alert("vold.write_behind_mismatch", errWBMismatch, map[string]string{"mountId": m.st.MountID, "block": strconv.FormatInt(blk, 10)})
			return Sha{}, false
		}
	}
	w.reused.Add(1)
	return r.sha, true
}

// wbForget drops the records of epochs up to id once they are committed.
func (m *Mount) wbForget(id int) {
	s := &m.wb
	s.mu.Lock()
	if s.epoch <= id {
		s.recs, s.seen, s.busy = nil, nil, nil
	}
	s.mu.Unlock()
}

var errWBMismatch = &CodedError{Code: "write_behind_mismatch", Msg: "a block stored behind the guest no longer matches its epoch"}
