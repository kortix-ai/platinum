//go:build linux

package vold

import (
	"fmt"
	"log"
)

// foldStuck runs while the mount is degraded by a tree too large to index.
// Its oldest frozen epoch can never commit on its own: that image is the tree
// that was too large. Once a newer epoch exists, the old one is folded into
// it (the newer epoch's units win, the older one's fill the rest) and
// dropped, so the next commit indexes the volume as the guest has it now and
// lands once the guest has shrunk the tree. Every reader sees the same bytes
// before and after: a unit is copied up before it is marked. Callers hold
// commitMu.
func (m *Mount) foldStuck() error {
	for {
		if done, err := m.foldOnce(); done || err != nil {
			return err
		}
	}
}

// foldOnce folds the oldest frozen epoch into the next, with the layer set
// pinned so a retire racing it cannot close their files. done: nothing left
// to fold.
func (m *Mount) foldOnce() (done bool, err error) {
	ls := m.acquire()
	defer m.release(ls)
	n := len(ls.frozen)
	if n < 2 {
		return true, nil
	}
	old, next := ls.frozen[n-1], ls.frozen[n-2]
	if old.crash || old.rp() != nil || old.carrier || next.carrier {
		return true, nil
	}
	if err := foldInto(old, next); err != nil {
		return false, err
	}
	m.mergeDown(old, ls.base)
	_ = m.saveState()
	log.Printf("[vold] %s folded epoch %d (a tree too large to save) into epoch %d", m.key(), old.id, next.id)
	return false, nil
}

// foldInto copies into next every unit of old that next does not hold
// itself (next's units win, old's fill the rest), so the image of next over
// the layers below old is the image of next over old. The caller then drops
// old from the stack. Callers hold commitMu and a pin on both.
func foldInto(old, next *epoch) error {
	next.unsure.Store(true) // old's tries and seeds were of these blocks
	buf := make([]byte, UnitSize)
	for _, blk := range old.bm.dirtyBlocks() {
		changed := false
		for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u++ {
			if next.bm.state(u) != unitNone {
				continue
			}
			switch old.bm.state(u) {
			case unitWritten:
				if _, err := old.ovl.ReadAt(buf, u*UnitSize); err != nil {
					return fmt.Errorf("fold epoch %d: %w", old.id, err)
				}
				if _, err := next.ovl.WriteAt(buf, u*UnitSize); err != nil {
					return fmt.Errorf("fold epoch %d: %w", old.id, err)
				}
				if err := next.bm.setWritten(u, u+1); err != nil {
					return fmt.Errorf("fold epoch %d: %w", old.id, err)
				}
				changed = true
			case unitZero:
				if err := next.bm.setZero(u, u+1); err != nil {
					return fmt.Errorf("fold epoch %d: %w", old.id, err)
				}
				changed = true
			}
		}
		if changed {
			next.bm.bump(blk, blk) // what the write-behind stored of it is stale
		}
	}
	if err := next.ovl.Sync(); err != nil {
		return fmt.Errorf("fold epoch %d: %w", old.id, err)
	}
	if err := next.bm.sync(); err != nil {
		return fmt.Errorf("fold epoch %d: %w", old.id, err)
	}
	// The image a failed try of next indexed is not its image any more.
	next.dropIndex()
	return nil
}
