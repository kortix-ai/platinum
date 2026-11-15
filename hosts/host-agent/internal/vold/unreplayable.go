//go:build linux

package vold

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// A crash epoch (cut without a guest freeze: the VM down at a stop, the
// no-freeze fallback, a bounded RPO's cut) commits only after a journal
// replay makes its image a clean filesystem. A replay that fails for a
// reason no retry changes (the helper refuses the journal) used to fail the
// epoch's commit for good, and every later commit queued behind it: the
// mount never flushed again, its stop included.
//
// Such an epoch is set aside instead. Any epoch cut after it carries its
// writes: it is folded into the next one (folded units the next one holds
// itself lose), and that one commits in its place. A frozen cut is taken
// with the guest's filesystem frozen (FIFREEZE: ext4 checkpoints its journal
// and clears needs_recovery before the freeze returns), so its image is
// complete and consistent with no replay at all: nothing the crash epoch
// held is lost, only its own point in time is never a commit. A later crash
// cut is the device as it stood then and is replayed as a whole.
//
// With no epoch after it that can ever come (the mount is closed and holds
// nothing newer), the writes since the last landed commit cannot be saved.
// The commit then fails once with ErrJournalUnreplayable's code, final: the
// epoch is dropped, an alert goes out, and the mount ends failed with that
// code (endReport), so the volume's next mount opens at the last commit
// instead of waiting for this one. A set-aside epoch's overlay is kept for
// diagnosis (keepUnreplayable).

// unreplayableKeep is how many set-aside epochs a host keeps for diagnosis,
// in DataDir/unreplayable. Each is an epoch overlay: sparse, as large as
// what the guest wrote into it. The oldest go first.
const unreplayableKeep = 2

// supersedeUnreplayable folds e, the oldest frozen epoch, whose replay
// failed for good, into the epoch cut after it, and drops it from the stack.
// done is false when there is no epoch after it to fold into. Callers hold
// commitMu.
func (m *Mount) supersedeUnreplayable(e *epoch) (done bool, err error) {
	ls := m.acquire()
	defer m.release(ls)
	n := len(ls.frozen)
	if n < 2 || ls.frozen[n-1] != e {
		return false, nil
	}
	next := ls.frozen[n-2]
	if next.carrier || next.rp() != nil {
		// A replay of next was taken without e's units under it.
		return false, nil
	}
	if err := foldInto(e, next); err != nil {
		return false, err
	}
	where := m.keepUnreplayable(e)
	m.mergeDown(e, ls.base)
	_ = m.saveState()
	cause := *e.unreplayable.Load()
	log.Printf("[vold] %s epoch %d (commit %s, crash-consistent) set aside: its journal cannot be replayed (%v); epoch %d, cut after it, carries its writes; kept at %s",
		m.key(), e.id, e.commitID, cause, next.id, where)
	st := m.snapshotState()
	m.d.alert("vold.journal_unreplayable", fmt.Errorf("a crash-consistent save of a volume mount could not be replayed; the save cut after it carries its writes: %w", cause),
		map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation), "epoch": fmt.Sprint(e.id), "kept": where})
	return true, nil
}

// unreplayableFinal is err, unless it is a crash epoch's replay failing for
// good on a closed mount whose device holds nothing newer: nothing can ever
// carry that epoch's writes, and the error is dropUnreplayable's.
func (m *Mount) unreplayableFinal(err error) error {
	if unreplayable(err) && m.closed.Load() && m.activeClean(true) {
		return m.dropUnreplayable(err)
	}
	return err
}

// dropUnreplayable ends a closed mount whose only frozen epoch is a crash
// epoch that cannot be replayed and has nothing after it: its writes since
// the last landed commit are dropped (the epoch's overlay kept for
// diagnosis), and the final error says so. Callers hold commitMu.
func (m *Mount) dropUnreplayable(cause error) error {
	ls := m.acquire()
	if len(ls.frozen) != 1 || ls.frozen[0].unreplayable.Load() == nil || !m.closed.Load() {
		m.release(ls)
		return cause
	}
	e := ls.frozen[0]
	where := m.keepUnreplayable(e)
	m.mergeDown(e, ls.base)
	m.release(ls)
	_ = m.saveState()
	st := m.snapshotState()
	err := fmt.Errorf("%w: mount %s generation %d closed with a crash-consistent save no replay can make clean and no later save to carry it; its writes since commit %s are dropped (the epoch is kept on the host at %s): %w",
		ErrJournalUnreplayable, st.MountID, st.Generation, st.LastCommitID, where, cause)
	msg := err.Error()
	m.dropped.Store(&msg)
	m.journalLost.Store(true)
	m.noteFailure(err)
	m.d.alert("vold.journal_unreplayable_dropped", err,
		map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation), "lastCommitId": st.LastCommitID, "kept": where})
	return err
}

// keepUnreplayable moves e's overlay and bitmap into DataDir/unreplayable
// before the epoch is dropped (its removal then finds nothing at its paths),
// keeping the newest unreplayableKeep, and returns where they went ("" when
// they could not be kept).
func (m *Mount) keepUnreplayable(e *epoch) string {
	dir := filepath.Join(m.d.cfg.DataDir, "unreplayable")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		log.Printf("[vold] %s keep epoch %d for diagnosis: %v", m.key(), e.id, err)
		return ""
	}
	name := fmt.Sprintf("%s-g%d-e%d", m.st.MountID, m.st.Generation, e.id)
	op, bp := epochPaths(m.dir, e.id)
	if err := os.Rename(op, filepath.Join(dir, name+".ovl")); err != nil {
		log.Printf("[vold] %s keep epoch %d for diagnosis: %v", m.key(), e.id, err)
		return ""
	}
	_ = os.Rename(bp, filepath.Join(dir, name+".bitmap"))
	now := time.Now()
	_ = os.Chtimes(filepath.Join(dir, name+".ovl"), now, now) // pruned by when it was set aside
	pruneUnreplayable(dir, unreplayableKeep)
	return filepath.Join(dir, name+".ovl")
}

// pruneUnreplayable removes all but the newest keep epochs in dir.
func pruneUnreplayable(dir string, keep int) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type kept struct {
		name string
		at   int64
	}
	var ovls []kept
	for _, de := range ents {
		if !strings.HasSuffix(de.Name(), ".ovl") {
			continue
		}
		if fi, err := de.Info(); err == nil {
			ovls = append(ovls, kept{strings.TrimSuffix(de.Name(), ".ovl"), fi.ModTime().UnixNano()})
		}
	}
	if len(ovls) <= keep {
		return
	}
	sort.Slice(ovls, func(i, j int) bool { return ovls[i].at > ovls[j].at })
	for _, k := range ovls[keep:] {
		_ = os.Remove(filepath.Join(dir, k.name+".ovl"))
		_ = os.Remove(filepath.Join(dir, k.name+".bitmap"))
	}
}
