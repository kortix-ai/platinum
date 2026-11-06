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
// Records live in memory. A Mount that resumes a chain (resumeFlushChain)
// records the manifests it finds above the newest commit; their blocks need
// no copy, as its first flush puts every uncommitted block again.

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

func (m *Mount) armFlushKeepLocked(f *flushState, after time.Duration) {
	if f.keepArmed || len(f.keep) == 0 {
		return
	}
	f.keepArmed = true
	time.AfterFunc(max(after, 0), func() { m.keepFlushes(f) })
}

// keepFlushes copies the objects of every record that is due to the store,
// after dropping the records a commit holds, and arms itself for the next.
func (m *Mount) keepFlushes(f *flushState) {
	if m.gone.Load() || m.d.ctx.Err() != nil {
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

	done := map[*flushRecord]bool{}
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
		wait := max(after-time.Since(r.at), 0)
		if wait == 0 {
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

// storeFlushRecord copies a record's objects from the L2 to the store.
func (m *Mount) storeFlushRecord(ctx context.Context, r *flushRecord) error {
	org := m.org()
	return m.parallel(ctx, len(r.shas), func(i int, _ []byte) error {
		sha := r.shas[i]
		raw, err := m.d.l2.getObject(ctx, org, sha)
		if err != nil {
			if _, serr := m.d.cfg.Store.Get(ctx, org, sha); serr == nil {
				return nil // already there (a flush that fell back to it)
			}
			return fmt.Errorf("read %s from the L2: %w", sha[:12], err)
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
// back to the newest commit's epoch, for keepFlushes. Their blocks are left
// out: the resuming flush took every uncommitted block again.
func (m *Mount) recallFlushRecords(f *flushState, head string) {
	if _, ok := m.d.cfg.Store.(volimg.FlushChainStore); !ok || m.d.l2.c == nil {
		return
	}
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
		recs = append(recs, &flushRecord{epoch: mf.Epoch, shas: append([]string{sha}, mf.Parts...)})
		sha = mf.Prev
	}
	if len(recs) == 0 {
		return
	}
	f.keepMu.Lock()
	f.keep = append(f.keep, recs...)
	m.armFlushKeepLocked(f, 0)
	f.keepMu.Unlock()
}
