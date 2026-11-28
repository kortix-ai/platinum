package metad

import (
	"bytes"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A land's scan (child change set, parent log since the fork, the
// both-sides comparison) is the same for a dry run and the apply that
// follows it unless either volume changed in between. A dry run whose scan
// saw both volumes' heads (the log head moves in every transaction that
// changes a row) unchanged from before to after keeps its result for
// landMemoTTL; the apply, after taking its leases, reuses it if both heads
// still have those values, and otherwise scans again.

const landMemoTTL = 60 * time.Second

type landScanRes struct {
	changes   []landChange
	pc        *parentChanges
	conflicts []wire2.Conflict
	skip      map[landKey]bool
	ph, ch    []byte // heads the scan was valid at
	at        time.Time
}

var (
	landMemos    sync.Map // parent prefix + child name → *landScanRes
	landMemoHits atomic.Int64
)

func (v *Volume) landHeads(cv *Volume) ([]byte, []byte, error) {
	r, err := v.srv.kv.Read(func(tx Tx) (any, error) {
		a, b := tx.SnapGet(v.k.head()), tx.SnapGet(cv.k.head())
		return [2][]byte{must(a), must(b)}, nil
	})
	if err != nil {
		return nil, nil, err
	}
	h := r.([2][]byte)
	return h[0], h[1], nil
}

func (v *Volume) landScan(cv *Volume, fork []byte, mode string) (*landScanRes, error) {
	key := string(v.k.p) + "\x00" + cv.name
	ph, ch, err := v.landHeads(cv)
	if err != nil {
		return nil, fmt.Errorf("read heads: %w", err)
	}
	if mode == wire2.LandApply {
		if m, ok := landMemos.LoadAndDelete(key); ok {
			m := m.(*landScanRes)
			if time.Since(m.at) < landMemoTTL && bytes.Equal(m.ph, ph) && bytes.Equal(m.ch, ch) {
				landMemoHits.Add(1)
				return m, nil
			}
		}
	}
	sc := &landScanRes{ph: ph, ch: ch}
	if sc.changes, err = cv.childChanges(); err != nil {
		return nil, fmt.Errorf("scan child: %w", err)
	}
	remapped := true
	if !cv.famIno && !testNoRemap {
		if sc.changes, remapped, err = v.landRemap(cv, fork, sc.changes, mode == wire2.LandApply); err != nil {
			return nil, fmt.Errorf("renumber: %w", err)
		}
	}
	if sc.pc, err = v.parentChanges(fork, cv.name); err != nil {
		return nil, fmt.Errorf("scan parent log: %w", err)
	}
	if sc.conflicts, sc.skip, err = v.landConflicts(cv, fork, sc.changes, sc.pc); err != nil {
		return nil, fmt.Errorf("conflicts: %w", err)
	}
	if mode == wire2.LandCheck && remapped {
		if ph2, ch2, err := v.landHeads(cv); err == nil && bytes.Equal(ph, ph2) && bytes.Equal(ch, ch2) {
			sc.at = time.Now()
			landMemos.Store(key, sc)
		}
	}
	return sc, nil
}
