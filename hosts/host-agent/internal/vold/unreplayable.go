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
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A crash epoch (cut without a guest freeze: the VM down at a stop, the
// no-freeze fallback, a bounded RPO's cut) commits only after a journal
// replay makes its image a clean filesystem. A replay the helper refuses
// used to fail the epoch's commit for good, and every later commit queued
// behind it: the mount never flushed again, its stop included.
//
// Only the helper's own statement that the image cannot be replayed counts
// as final (ReplayVerdict). Anything else (an I/O error under it, a
// timeout, a helper that did not start or died, an errno it was not meant to
// return, such as its seccomp filter's EPERM) is the host's fault: retried,
// alerted, never folded or dropped. And when more than unreplayStormVolumes
// volumes of one host get a final verdict within unreplayStormWindow, the
// host stops taking them as final: that is a broken helper, not that many
// bad journals (unreplayTrusted).
//
// An epoch with a final verdict is set aside, and the epoch cut after it
// carries its writes: it is folded into that one (whose own units win), which
// commits in its place. The next cut of a running guest is a frozen one
// (CommitOpts.wantFrozen): FIFREEZE makes ext4 checkpoint its journal and
// clear needs_recovery before it returns, so that image is complete with no
// replay, and nothing the crash epoch held is lost; only its own point in
// time is never a commit. A guest that cannot freeze gets no crash cut in its
// place: the commit fails, named, and waits for a freeze.
//
// A closed mount (its VM is down) gets one more crash cut of whatever its
// device still holds, replayed as a whole. When nothing can follow (its
// device holds nothing newer, or that replay is refused too), the writes
// since the last landed commit cannot be saved: the commit fails once with
// ErrJournalUnreplayable's code, the epoch is dropped and kept on the host
// (keepDropped), an alert goes out, and the mount ends failed with that code
// (endReport), so the volume's next mount opens at the last commit.

// ReplayVerdict is what a JournalReplayer returns for err, the failure of a
// replay of an epoch's image: wrapped in ErrJournalUnreplayable when it is
// the helper's own statement that the image cannot be replayed, err as it
// is otherwise. ioErr is the first error the image gave the helper during
// the replay: the helper then failed on the host's side, whatever it says.
//
// Final: a replay larger than the scratch allows (ErrReplayTooLarge, the
// host's own bound on a guest's journal); the helper's named journal
// verdicts (EUCLEAN, "journal replay: ..."); and libext2fs's named refusals
// of the filesystem's superblock (replayRefusals), from the replay or from
// the open of its result.
func ReplayVerdict(ctx context.Context, err, ioErr error) error {
	if err == nil {
		return nil
	}
	if errors.Is(ioErr, ErrReplayTooLarge) {
		return fmt.Errorf("%w: %w", ErrJournalUnreplayable, ioErr)
	}
	if ioErr != nil || ctx.Err() != nil {
		return err
	}
	var ve *volimg.VolfsError
	if !errors.As(err, &ve) || ve.Op != "replay" && ve.Op != "open" {
		return err
	}
	named := ve.Errno == syscall.EUCLEAN && strings.HasPrefix(ve.Msg, "journal replay: ")
	for _, r := range replayRefusals {
		named = named || ve.Errno == syscall.EIO && ve.Msg == r
	}
	if !named {
		return err
	}
	return fmt.Errorf("%w: %w", ErrJournalUnreplayable, err)
}

// replayRefusals are libext2fs's messages (its com_err table, which the
// helper sends as the reply's text) for a superblock it will not open: what
// the image says, never how it was read.
var replayRefusals = []string{
	"Bad magic number in super-block",
	"Filesystem revision too high",
	"The ext2 superblock is corrupt",
	"Filesystem has unsupported feature(s)",
	"Filesystem has unsupported read-only feature(s)",
	"Superblock checksum does not match superblock",
}

const (
	// unreplayStormVolumes and unreplayStormWindow: more distinct volumes
	// than this with a final verdict within the window is the helper.
	unreplayStormVolumes = 3
	unreplayStormWindow  = time.Hour
)

// unreplayState is a daemon's record of final replay verdicts, by volume.
type unreplayState struct {
	mu        sync.Mutex
	seen      map[string]time.Time
	alertedAt time.Time
	sweepOnce sync.Once
}

// unreplayTrusted records a final verdict for volumeID and reports whether
// the host still takes such verdicts as final.
func (d *Daemon) unreplayTrusted(volumeID string) bool {
	s := &d.unreplay
	s.mu.Lock()
	now := time.Now()
	if s.seen == nil {
		s.seen = map[string]time.Time{}
	}
	if volumeID != "" {
		s.seen[volumeID] = now
	}
	n := s.countLocked(now)
	alert := n > unreplayStormVolumes && now.Sub(s.alertedAt) > unreplayStormWindow
	if alert {
		s.alertedAt = now
	}
	s.mu.Unlock()
	if alert {
		d.alert("vold.journal_replay_storm", fmt.Errorf("%d volumes on this host had their journal replays refused within %s: taken as a fault of the replay helper, not of their journals; their commits are retried and nothing is set aside or dropped", n, unreplayStormWindow), nil)
	}
	return n <= unreplayStormVolumes
}

// unreplayStorm reports whether the host no longer takes final verdicts as
// final, without recording one.
func (d *Daemon) unreplayStorm() bool {
	s := &d.unreplay
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.countLocked(time.Now()) > unreplayStormVolumes
}

func (s *unreplayState) countLocked(now time.Time) int {
	n := 0
	for v, at := range s.seen {
		if now.Sub(at) > unreplayStormWindow {
			delete(s.seen, v)
			continue
		}
		n++
	}
	return n
}

// replayFailed is the commit's error for a failed replay of e (rerr, the
// replayer's answer). A final verdict the host still trusts is kept as the
// epoch's answer: no try replays it again, and an epoch cut after it
// commits its writes instead (drainFrozen). Any other failure is retried,
// and alerted once per mount.
func (m *Mount) replayFailed(e *epoch, rerr error) error {
	if unreplayable(rerr) {
		if m.d.unreplayTrusted(m.st.VolumeID) {
			e.unreplayable.Store(&rerr)
			return rerr // it leads with its code
		}
		rerr = fmt.Errorf("%v (not taken as final: too many volumes on this host had theirs refused)", rerr)
	}
	err := fmt.Errorf("journal replay: %w", rerr)
	if m.replayFaultAlerted.CompareAndSwap(false, true) {
		st := m.snapshotState()
		m.d.alert("vold.journal_replay_failing", fmt.Errorf("the journal replay of a crash-consistent save fails on this host; the save is retried: %w", err),
			map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation), "epoch": fmt.Sprint(e.id)})
	}
	return err
}

// supersedeUnreplayable folds e, the oldest frozen epoch, whose replay
// failed for good, into the epoch cut after it, and drops it from the stack.
// Nothing is lost, so nothing of e is kept. done is false when there is no
// epoch after it to fold into. Callers hold commitMu.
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
	units := e.bm.setUnits.Load()
	if err := foldInto(e, next); err != nil {
		return false, err
	}
	m.mergeDown(e, ls.base)
	_ = m.saveState()
	cause := *e.unreplayable.Load()
	log.Printf("[vold] %s epoch %d (commit %s, crash-consistent, %d units) set aside: its journal cannot be replayed (%v); epoch %d (crash=%v), cut after it, carries its writes",
		m.key(), e.id, e.commitID, units, cause, next.id, next.crash)
	if m.unreplayAlerted.CompareAndSwap(false, true) {
		st := m.snapshotState()
		m.d.alert("vold.journal_unreplayable", fmt.Errorf("a crash-consistent save of a volume mount could not be replayed; the save cut after it carries its writes: %w", cause),
			map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation), "epoch": fmt.Sprint(e.id)})
	}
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
// the last landed commit are dropped (the epoch kept on the host, see
// keepDropped), and the final error says so and where. Callers hold
// commitMu.
func (m *Mount) dropUnreplayable(cause error) error {
	if m.d.unreplayStorm() {
		return fmt.Errorf("journal replay: %v (not dropped: too many volumes on this host had theirs refused)", cause)
	}
	ls := m.acquire()
	if len(ls.frozen) != 1 || ls.frozen[0].unreplayable.Load() == nil || !m.closed.Load() {
		m.release(ls)
		return cause
	}
	e := ls.frozen[0]
	st := m.snapshotState()
	where, kerr := m.keepDropped(e, st, cause)
	m.mergeDown(e, ls.base)
	m.release(ls)
	_ = m.saveState()
	kept := "kept on the host at " + where
	if kerr != nil {
		kept = "not kept: " + kerr.Error()
	}
	err := fmt.Errorf("%w: mount %s generation %d closed with a crash-consistent save no replay can make clean and no later save to carry it; its writes since commit %s are dropped (%s): %w",
		ErrJournalUnreplayable, st.MountID, st.Generation, st.LastCommitID, kept, cause)
	msg := err.Error()
	m.dropped.Store(&msg)
	m.journalLost.Store(true)
	m.noteFailure(err)
	m.d.alert("vold.journal_unreplayable_dropped", err,
		map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation), "lastCommitId": st.LastCommitID, "kept": where})
	return err
}

// A dropped epoch is the only copy of what the guest wrote since the last
// commit, so the host keeps it for an operator to recover: its overlay and
// bitmap (the units it wrote, as the guest wrote them) and a record of where
// it came from, in DataDir/unreplayable/<volume>/<mount>-g<gen>-e<epoch>.
// Copies stay droppedKeepFor, and all of them together at most
// droppedBudget bytes on disk. A new copy that does not fit first displaces
// older copies of its own volume; another volume's copy is never displaced
// within its time, and a copy that still does not fit is not kept (the
// health notice says so). A volume's copies go when the control plane says
// the volume was deleted (sweepDropped, hourly), or once their time is up.
const (
	droppedKeepFor = 7 * 24 * time.Hour
	droppedSweep   = time.Hour
)

// droppedBudget bounds the kept epochs' bytes on disk (a var for tests).
var droppedBudget = int64(16) << 30

// droppedRecord is the record beside a kept epoch.
type droppedRecord struct {
	VolumeID     string `json:"volumeId"`
	OrgID        string `json:"orgId"`
	MountID      string `json:"mountId"`
	Generation   int    `json:"generation"`
	Epoch        int    `json:"epoch"`
	CommitID     string `json:"commitId"`
	LastCommitID string `json:"lastCommitId"`
	Cause        string `json:"cause"`
	DroppedAt    int64  `json:"droppedAt"` // unix ns
}

// droppedCopy is one kept epoch on disk.
type droppedCopy struct {
	dir, name string // name: <mount>-g<gen>-e<epoch>
	rec       droppedRecord
	bytes     int64
}

func (c droppedCopy) path(ext string) string { return filepath.Join(c.dir, c.name+ext) }

func (c droppedCopy) remove() {
	for _, ext := range []string{".ovl", ".bitmap", ".json"} {
		_ = os.Remove(c.path(ext))
	}
	_ = os.Remove(c.dir) // only once empty
}

// keepDropped moves e's overlay and bitmap into the volume's directory of
// kept epochs before the epoch is dropped (its removal then finds nothing at
// its paths), and returns the overlay's new path.
func (m *Mount) keepDropped(e *epoch, st mountState, cause error) (string, error) {
	root := filepath.Join(m.d.cfg.DataDir, "unreplayable")
	m.d.unreplay.sweepOnce.Do(func() { go m.d.sweepDroppedLoop(root) })
	op, bp := epochPaths(m.dir, e.id)
	size := allocated(op) + allocated(bp)
	all := listDropped(root)
	now := time.Now()
	var used int64
	var own []droppedCopy
	for _, c := range all {
		if now.Sub(time.Unix(0, c.rec.DroppedAt)) > droppedKeepFor {
			c.remove()
			continue
		}
		used += c.bytes
		if c.rec.VolumeID == st.VolumeID {
			own = append(own, c)
		}
	}
	var ownBytes int64
	for _, c := range own {
		ownBytes += c.bytes
	}
	if used-ownBytes+size > droppedBudget {
		// Not even in place of its own volume's older copies: those stay.
		return "", fmt.Errorf("%d bytes, past the host's budget of %d for kept epochs", size, droppedBudget)
	}
	sort.Slice(own, func(i, j int) bool { return own[i].rec.DroppedAt < own[j].rec.DroppedAt })
	for len(own) > 0 && used+size > droppedBudget {
		log.Printf("[vold] %s: the kept epoch %s gives way to a newer one of its volume", m.key(), own[0].path(".ovl"))
		own[0].remove()
		used -= own[0].bytes
		own = own[1:]
	}
	c := droppedCopy{dir: filepath.Join(root, st.VolumeID), name: fmt.Sprintf("%s-g%d-e%d", st.MountID, st.Generation, e.id),
		rec: droppedRecord{VolumeID: st.VolumeID, OrgID: st.OrgID, MountID: st.MountID, Generation: st.Generation, Epoch: e.id,
			CommitID: e.commitID, LastCommitID: st.LastCommitID, Cause: cause.Error(), DroppedAt: now.UnixNano()}}
	if err := os.MkdirAll(c.dir, 0o700); err != nil {
		return "", err
	}
	b, _ := json.Marshal(c.rec)
	if err := writeFileDurable(c.path(".json"), b); err != nil {
		return "", err
	}
	if err := os.Rename(op, c.path(".ovl")); err != nil {
		c.remove()
		return "", err
	}
	if err := os.Rename(bp, c.path(".bitmap")); err != nil {
		log.Printf("[vold] %s keep epoch %d: its bitmap: %v", m.key(), e.id, err)
	}
	log.Printf("[vold] %s epoch %d dropped and kept at %s (%d bytes)", m.key(), e.id, c.path(".ovl"), size)
	return c.path(".ovl"), nil
}

// allocated is the bytes path holds on disk (a sparse overlay's written part).
func allocated(path string) int64 {
	var st syscall.Stat_t
	if syscall.Stat(path, &st) != nil {
		return 0
	}
	return st.Blocks * 512
}

// listDropped reads the kept epochs under root. One without a readable
// record is dated by its overlay.
func listDropped(root string) []droppedCopy {
	vols, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var out []droppedCopy
	for _, v := range vols {
		if !v.IsDir() {
			continue
		}
		dir := filepath.Join(root, v.Name())
		ents, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, de := range ents {
			if !strings.HasSuffix(de.Name(), ".ovl") {
				continue
			}
			c := droppedCopy{dir: dir, name: strings.TrimSuffix(de.Name(), ".ovl")}
			if b, err := os.ReadFile(c.path(".json")); err != nil || json.Unmarshal(b, &c.rec) != nil {
				c.rec = droppedRecord{VolumeID: v.Name()}
				if fi, err := de.Info(); err == nil {
					c.rec.DroppedAt = fi.ModTime().UnixNano()
				}
			}
			c.bytes = allocated(c.path(".ovl")) + allocated(c.path(".bitmap"))
			out = append(out, c)
		}
	}
	return out
}

// sweepDroppedLoop runs sweepDropped now and every droppedSweep.
func (d *Daemon) sweepDroppedLoop(root string) {
	t := time.NewTicker(droppedSweep)
	defer t.Stop()
	for {
		d.sweepDropped(root)
		select {
		case <-d.ctx.Done():
			return
		case <-t.C:
		}
	}
}

// sweepDropped removes the kept epochs past their time, and those of
// volumes the control plane says were deleted.
func (d *Daemon) sweepDropped(root string) {
	lc, _ := d.cfg.CP.(CommitLookupCP)
	gone := map[string]bool{}
	for _, c := range listDropped(root) {
		if time.Since(time.Unix(0, c.rec.DroppedAt)) > droppedKeepFor {
			c.remove()
			continue
		}
		if lc == nil || c.rec.MountID == "" {
			continue
		}
		g, ok := gone[c.rec.VolumeID]
		if !ok {
			ctx, cancel := context.WithTimeout(d.ctx, 30*time.Second)
			_, err := lc.LookupCommit(ctx, c.rec.VolumeID, c.rec.MountID, c.rec.LastCommitID, false)
			cancel()
			g = volumeDeleted(err)
			gone[c.rec.VolumeID] = g
		}
		if g {
			log.Printf("[vold] volume %s was deleted: its kept epoch %s goes", c.rec.VolumeID, c.path(".ovl"))
			c.remove()
		}
	}
}
