//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Keeping a `peer` flush chain readable past its L2 pins.
//
// A peer flush puts its blocks and manifest on the L2, pinned for
// fastAckPinFor. A replay needs every manifest of an epoch newer than the
// head commit, and the blocks they name: when commits stall (or the guest
// fsyncs and goes idle before one lands), those can outlive their pins. So
// each manifest whose objects only the L2 took is recorded, and once it is
// flushKeepAfter old (half the pin) and its epoch is still not committed,
// its objects are copied from the L2 to the store, the same objects a flush
// puts there when the L2 is down. A commit of its epoch drops the record:
// a replay over that commit never reads it.
//
// Records live in memory. A Mount that resumes a chain (at its recovery or
// reopen, resumeFlushChainSoon) records the manifests it finds above the
// newest commit and the blocks they name, each due by the time its manifest
// was made, so an idle guest's last fsync is kept all the same.

// flushKeepAfter is how old a record gets before its objects are copied.
var flushKeepAfter atomic.Int64

func init() { flushKeepAfter.Store(int64(fastAckPinFor / 2)) }

// flushKeepRetry is how soon a copy that failed is tried again.
const flushKeepRetry = time.Minute

// flushRecord is one manifest whose objects only the L2 holds.
type flushRecord struct {
	at    time.Time
	epoch int
	shas  []string // the manifest, its parts, and the blocks it put
}

// keepFlushRecord records a manifest made by a flush, when a replay could
// need it: the store keeps chains, and the L2 took some of its objects.
func (m *Mount) keepFlushRecord(f *flushState, r *flushRecord) {
	if len(r.shas) == 0 {
		return
	}
	if _, ok := m.d.cfg.Store.(volimg.FlushChainStore); !ok {
		return
	}
	f.keepMu.Lock()
	f.keep = append(f.keep, r)
	m.armFlushKeepLocked(f, time.Duration(flushKeepAfter.Load()))
	f.keepMu.Unlock()
}

// armFlushKeepLocked has keepFlushes run after the given wait, or sooner
// when it is already due sooner. A run in progress arms itself again when it
// is done, for every record it finds then.
func (m *Mount) armFlushKeepLocked(f *flushState, after time.Duration) {
	if len(f.keep) == 0 {
		return
	}
	after = max(after, 0)
	at := time.Now().Add(after)
	if f.keepArmed {
		if !at.Before(f.keepAt) || f.keepTimer == nil || !f.keepTimer.Stop() {
			return
		}
	}
	f.keepArmed, f.keepAt = true, at
	f.keepTimer = time.AfterFunc(after, func() { m.keepFlushes(f) })
}

// keepFlushes copies the objects of every record that is due to the store,
// after dropping the records a commit holds, and arms itself for the next.
func (m *Mount) keepFlushes(f *flushState) {
	if m.gone.Load() || m.reopened.Load() || m.d.ctx.Err() != nil {
		// Retired, or a reopen's new Mount took the generation (and recalls
		// the chain itself).
		f.keepMu.Lock()
		f.keep, f.keepArmed = nil, false
		f.keepMu.Unlock()
		return
	}
	ctx, cancel := context.WithTimeout(m.d.ctx, 10*time.Minute)
	defer cancel()
	committed, known := m.committedFlushEpoch(ctx)
	after := time.Duration(flushKeepAfter.Load())
	now := time.Now()
	f.keepMu.Lock()
	var due []*flushRecord
	kept := f.keep[:0]
	for _, r := range f.keep {
		if known && r.epoch <= committed {
			continue
		}
		kept = append(kept, r)
		if now.Sub(r.at) >= after {
			due = append(due, r)
		}
	}
	clear(f.keep[len(kept):])
	f.keep = kept
	f.keepMu.Unlock()

	done, failed := map[*flushRecord]bool{}, map[*flushRecord]bool{}
	for _, r := range due {
		err := m.storeFlushRecord(ctx, r)
		if err == nil {
			done[r] = true
			continue
		}
		if now.Sub(r.at) > fastAckPinFor {
			// Past its pin and still not in the store: the L2 lost it.
			done[r] = true
			m.d.alert("vold.flush_unkept", fmt.Errorf("vold: %s: a peer flush of epoch %d is not in the store and its L2 pin ran out: %w", m.key(), r.epoch, err),
				map[string]string{"mountId": m.st.MountID, "volumeId": m.st.VolumeID})
			continue
		}
		failed[r] = true
		log.Printf("[vold] %s keep a peer flush of epoch %d: %v", m.key(), r.epoch, err)
	}

	f.keepMu.Lock()
	defer f.keepMu.Unlock()
	f.keepArmed = false
	next := time.Duration(-1)
	kept = f.keep[:0]
	for _, r := range f.keep {
		if done[r] {
			continue
		}
		kept = append(kept, r)
		// Only a copy that failed waits to be tried again; a record that came
		// due during this pass (or was added during it) runs at once.
		wait := max(after-time.Since(r.at), 0)
		if failed[r] {
			wait = flushKeepRetry
		}
		if next < 0 || wait < next {
			next = wait
		}
	}
	clear(f.keep[len(kept):])
	f.keep = kept
	if next >= 0 {
		m.armFlushKeepLocked(f, next)
	}
}

// committedFlushEpoch is the epoch of the mount's base commit, from its
// commit marker: a replay over it reads no manifest of that epoch or older.
// known is false when the base is no commit of this generation (the one it
// opened on), or the marker cannot be read.
func (m *Mount) committedFlushEpoch(ctx context.Context) (int, bool) {
	cs, ok := m.d.cfg.Store.(volimg.FlushChainStore)
	if !ok {
		return 0, false
	}
	id := m.BaseRef().CommitID
	if id == "" {
		return 0, false
	}
	e, found, err := commitEpochOf(ctx, cs, m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation, id)
	if err != nil || !found {
		return 0, false
	}
	return e, true
}

// storeFlushRecord copies a record's objects from the L2 to the store. One
// the store already has (a flush that fell back to it) is put again fresh:
// nothing references it, and a replay may still need it.
func (m *Mount) storeFlushRecord(ctx context.Context, r *flushRecord) error {
	org := m.org()
	return m.parallel(ctx, len(r.shas), func(i int, _ []byte) error {
		sha := r.shas[i]
		raw, err := m.d.l2.getObject(ctx, org, sha)
		if err != nil {
			b, serr := m.d.cfg.Store.Get(ctx, org, sha)
			if serr != nil {
				return fmt.Errorf("read %s from the L2: %w", sha[:12], err)
			}
			raw = b
		}
		if sum(raw).String() != sha {
			return fmt.Errorf("l2 object %s does not hash to its name", sha[:12])
		}
		if fs, ok := m.d.cfg.Store.(freshPutter); ok {
			_, _, err = fs.PutFresh(ctx, org, raw)
		} else {
			_, _, err = m.d.cfg.Store.Put(ctx, org, raw)
		}
		return err
	})
}

// recallFlushRecords records the manifests of a resumed chain, from head
// back to the newest commit's epoch, and the blocks they name, for
// keepFlushes. A block the newest commit holds is skipped; a manifest
// without its time is due at once.
func (m *Mount) recallFlushRecords(f *flushState, head string) {
	if _, ok := m.d.cfg.Store.(volimg.FlushChainStore); !ok || m.d.l2.c == nil {
		return
	}
	base := m.ls.Load().base
	seen := map[string]bool{}
	ctx, cancel := context.WithTimeout(m.d.ctx, 2*time.Minute)
	defer cancel()
	committed, known := m.committedFlushEpoch(ctx)
	org := m.org()
	var recs []*flushRecord
	for sha := head; sha != ""; {
		raw, err := m.d.l2.getObject(ctx, org, sha)
		if err != nil {
			raw, err = m.d.cfg.Store.Get(ctx, org, sha)
		}
		if err != nil {
			if !errors.Is(err, context.Canceled) {
				log.Printf("[vold] %s recall flush manifest %s: %v", m.key(), sha[:12], err)
			}
			break
		}
		var mf FlushManifest
		if err := json.Unmarshal(raw, &mf); err != nil {
			log.Printf("[vold] %s recall flush manifest %s: %v", m.key(), sha[:12], err)
			break
		}
		if known && mf.Epoch <= committed {
			break
		}
		r := &flushRecord{epoch: mf.Epoch, shas: append([]string{sha}, mf.Parts...)}
		// Without its time (an older daemon's manifest), due now, with the
		// usual retries before it counts as lost.
		r.at = time.Now().Add(-time.Duration(flushKeepAfter.Load()))
		if mf.At > 0 {
			r.at = time.Unix(mf.At, 0)
		}
		blocks := mf.Blocks
		if len(mf.Parts) > 0 {
			blocks = map[int64]string{}
			for _, p := range mf.Parts {
				praw, err := m.d.l2.getObject(ctx, org, p)
				if err != nil {
					praw, err = m.d.cfg.Store.Get(ctx, org, p)
				}
				var part FlushManifest
				if err == nil {
					err = json.Unmarshal(praw, &part)
				}
				if err != nil {
					log.Printf("[vold] %s recall flush manifest part %s: %v", m.key(), p[:12], err)
					continue
				}
				for b, s := range part.Blocks {
					blocks[b] = s
				}
			}
		}
		for blk, s := range blocks {
			if s == "" || seen[s] {
				continue
			}
			if have, ok := base.Peek(blk); ok && blk >= 0 && blk < base.NBlocks() && have.String() == s {
				continue
			}
			seen[s] = true
			r.shas = append(r.shas, s)
		}
		recs = append(recs, r)
		sha = mf.Prev
	}
	if len(recs) == 0 {
		return
	}
	f.keepMu.Lock()
	f.keep = append(f.keep, recs...)
	// Due from the oldest record's time on.
	due := time.Duration(flushKeepAfter.Load())
	for _, r := range recs {
		due = min(due, time.Duration(flushKeepAfter.Load())-time.Since(r.at))
	}
	m.armFlushKeepLocked(f, due)
	f.keepMu.Unlock()
}
