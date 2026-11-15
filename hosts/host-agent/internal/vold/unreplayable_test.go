//go:build linux

package vold

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// scriptedReplay fails the replay of a crash epoch with fail(n) for its
// n-th call (from 1), and replays like replayStub once that returns nil.
type scriptedReplay struct {
	calls atomic.Int32
	fail  func(n int32) error
}

func (r *scriptedReplay) Replay(ctx context.Context, into *Scratch, h string) error {
	if err := r.fail(r.calls.Add(1)); err != nil {
		return err
	}
	return (&replayStub{}).Replay(ctx, into, h)
}

// errHelperRefuses is the helper's own refusal of a journal, as the host's
// replayer classifies it (cmd/host-agent volReplayVerdict).
var errHelperRefuses = fmt.Errorf("%w: pt-volfs replay: Bad magic number in super-block (input/output error)", ErrJournalUnreplayable)

// unitsOf reads units [0, n) through ls (nil: the device the guest reads).
func unitsOf(t *testing.T, m *Mount, ls *layerSet, n int64) []string {
	t.Helper()
	out := make([]string, n)
	for u := int64(0); u < n; u++ {
		out[u] = readUnit(t, m, ls, u)
	}
	return out
}

func sameUnits(t *testing.T, what string, got, want []string) {
	t.Helper()
	for u := range want {
		if got[u] != want[u] {
			t.Fatalf("%s: unit %d = %q, want %q (what the guest's device holds)", what, u, got[u], want[u])
		}
	}
}

// A crash epoch whose journal the helper refuses used to fail its commit
// for good, and every later commit queued behind it: the mount never saved
// again, its stop included. The next frozen cut carries its writes instead
// (a freeze checkpoints the guest's journal, so that image is complete):
// the commit after it lands, holds exactly the guest's device, and the stop
// flushes.
func TestUnreplayableCrashEpochCarriedByNextFrozenCut(t *testing.T) {
	ctx := context.Background()
	const units = 8 * BlockSize / UnitSize
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &scriptedReplay{fail: func(int32) error { return errHelperRefuses }}
	m.d.cfg.Journal = rs
	g := &fakeGuest{caps: []string{GuestCap}}
	m.d.setGuest(g)
	m.caps.Store(&[]string{GuestCap})
	write := func(u int64, s string) {
		t.Helper()
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}

	// A frozen commit.
	write(uSuper, "sb: clean")
	write(2*unitsPerBlock, "first file")
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil || len(cp.reqs) != 1 {
		t.Fatalf("first commit: %v, %d submits", err, len(cp.reqs))
	}
	// The guest goes on and is then cut without a freeze (the no-freeze
	// fallback): a dirty journal, a file only the journal holds yet.
	write(uSuper, "sb: needs recovery")
	write(uJournal, "jsb: start=17")
	write(3*unitsPerBlock, "fsynced before the crash cut")
	crash, err := m.switchEpochAs(true, true)
	if err != nil || crash == nil {
		t.Fatalf("crash epoch: %v %v", crash, err)
	}
	// It keeps writing, and its next freeze checkpoints the journal.
	write(4*unitsPerBlock, "after the crash cut")
	write(uHome, "home: checkpointed")
	write(uJournal, "jsb: empty")
	write(uSuper, "sb: clean again")

	res, err := m.runCommit(ctx, CommitOpts{Reason: "api"})
	if err != nil {
		t.Fatalf("the frozen commit after an unreplayable crash epoch: %v", err)
	}
	if len(cp.reqs) != 2 || cp.reqs[1].Stats.CrashConsistent || res.CommitID != cp.reqs[1].CommitID {
		t.Fatalf("want a second, frozen commit: %d submits, %+v", len(cp.reqs), res)
	}
	if len(m.ls.Load().frozen) != 0 || g.freezes != 2 || rs.calls.Load() != 1 {
		t.Fatalf("frozen %d, freezes %d, replays %d; want 0, 2, 1", len(m.ls.Load().frozen), g.freezes, rs.calls.Load())
	}
	device := unitsOf(t, m, nil, units)
	sameUnits(t, "committed", unitsOf(t, m, &layerSet{base: m.ls.Load().base}, units), device)
	if device[3*unitsPerBlock] != "fsynced before the crash cut" {
		t.Fatalf("the crash epoch's write is gone from the device: %q", device[3*unitsPerBlock])
	}
	// The set-aside epoch is kept for diagnosis.
	kept, _ := filepath.Glob(filepath.Join(m.d.cfg.DataDir, "unreplayable", "*.ovl"))
	if len(kept) != 1 || !strings.Contains(kept[0], fmt.Sprintf("-e%d.ovl", crash.id)) {
		t.Fatalf("kept for diagnosis: %v", kept)
	}
	if _, err := os.Stat(filepath.Join(m.dir, fmt.Sprintf("epoch-%d.ovl", crash.id))); err == nil {
		t.Fatal("the set-aside epoch's overlay is still in the mount's directory")
	}

	// A stop: the pause freezes and cuts, the flush lands it.
	write(5*unitsPerBlock, "written before the stop")
	thaw, frozen, err := m.FreezeForPause(ctx, g)
	if err != nil || !frozen {
		t.Fatalf("pause: %v %v", frozen, err)
	}
	if _, err := m.AwaitFlushed(ctx); err != nil {
		t.Fatalf("stop flush: %v", err)
	}
	thaw(true)
	if len(cp.reqs) != 3 || len(m.ls.Load().frozen) != 0 {
		t.Fatalf("stop: %d submits, %d frozen", len(cp.reqs), len(m.ls.Load().frozen))
	}
	sameUnits(t, "committed at the stop", unitsOf(t, m, &layerSet{base: m.ls.Load().base}, units), unitsOf(t, m, nil, units))
}

// A replay that fails for a reason that can go away (an image read, a
// timeout, a helper that died) is retried on the same epoch as before:
// nothing is set aside and no newer cut is taken in its place.
func TestTransientReplayFailureStillRetried(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &scriptedReplay{fail: func(n int32) error {
		if n < 3 {
			return errors.New("volfs replay: helper stopped by the host: context deadline exceeded")
		}
		return nil
	}}
	m.d.cfg.Journal = rs
	g := &fakeGuest{caps: []string{GuestCap}}
	m.d.setGuest(g)
	m.caps.Store(&[]string{GuestCap})
	for u, s := range map[int64]string{uSuper: "sb: needs recovery", uJournal: "jsb: start=17", uHome: "home: old"} {
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	crash, err := m.switchEpochAs(true, true)
	if err != nil || crash == nil {
		t.Fatal(err)
	}
	if err := m.writeAt(ctx, unitOf("later"), 4*unitsPerBlock*UnitSize); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 2; i++ {
		_, err := m.runCommit(ctx, CommitOpts{Reason: "api"})
		if err == nil || unreplayable(err) || !strings.Contains(err.Error(), "journal replay") {
			t.Fatalf("try %d: err = %v, want the transient replay failure", i, err)
		}
		if crash.unreplayable.Load() != nil || m.oldestFrozen() != crash || len(m.ls.Load().frozen) != 1 || g.freezes != 0 {
			t.Fatalf("try %d: the crash epoch was set aside, or a cut taken past it (freezes %d)", i, g.freezes)
		}
	}
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil {
		t.Fatal(err)
	}
	if rs.calls.Load() != 3 || len(cp.reqs) != 2 || !cp.reqs[0].Stats.CrashConsistent || cp.reqs[1].Stats.CrashConsistent {
		t.Fatalf("replays %d, %d submits; want the crash epoch committed on its third replay, then the frozen one", rs.calls.Load(), len(cp.reqs))
	}
	if got := readUnit(t, m, &layerSet{base: m.ls.Load().base}, 4*unitsPerBlock); got != "later" {
		t.Fatalf("committed %q", got)
	}
}

// The VM died and never came back: no frozen cut can follow the crash epoch
// of its close. The commit fails once, final and named, with an alert and a
// failed end report carrying the code; the writes since the last commit are
// dropped (kept on the host for diagnosis), and the mount settles, so the
// volume's next mount opens at the last commit instead of waiting on it.
func TestUnreplayableCrashEpochWithNoLaterCutEndsTheMount(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &scriptedReplay{fail: func(int32) error { return errHelperRefuses }}
	m.d.cfg.Journal = rs
	var alerts []string
	m.d.cfg.Alert = func(_ error, tags map[string]string) { alerts = append(alerts, tags["where"]) }
	if err := m.writeAt(ctx, unitOf("saved"), 2*unitsPerBlock*UnitSize); err != nil {
		t.Fatal(err)
	}
	takeEpoch(t, m)
	if _, err := m.drainFrozen(ctx); err != nil {
		t.Fatal(err)
	}
	saved := m.BaseRef().CommitID
	for u, s := range map[int64]string{uSuper: "sb: needs recovery", uJournal: "jsb: start=17", 3 * unitsPerBlock: "lost"} {
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	m.closed.Store(true)

	_, err := m.runCommit(ctx, CommitOpts{Reason: "close", NoFreeze: true})
	if !unreplayable(err) || !strings.HasPrefix(err.Error(), JournalUnreplayableCode+":") {
		t.Fatalf("err = %v, want the final %s error", err, JournalUnreplayableCode)
	}
	if len(m.ls.Load().frozen) != 0 || !m.settled() || len(cp.reqs) != 1 || rs.calls.Load() != 1 {
		t.Fatalf("frozen %d, settled %v, %d submits, %d replays", len(m.ls.Load().frozen), m.settled(), len(cp.reqs), rs.calls.Load())
	}
	if len(alerts) == 0 || alerts[len(alerts)-1] != "vold.journal_unreplayable_dropped" {
		t.Fatalf("alerts %v", alerts)
	}
	r, ok := m.endReport()
	if !ok || r.State != "failed" || r.Code != JournalUnreplayableCode || !strings.Contains(r.Error, saved) {
		t.Fatalf("end report %+v %v", r, ok)
	}
	if kept, _ := filepath.Glob(filepath.Join(m.d.cfg.DataDir, "unreplayable", "*.ovl")); len(kept) != 1 {
		t.Fatalf("kept for diagnosis: %v", kept)
	}
	// Nothing is retried: the next try has nothing left to commit.
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "close", NoFreeze: true}); err != nil || rs.calls.Load() != 1 {
		t.Fatalf("after the drop: %v, %d replays", err, rs.calls.Load())
	}
	if got := readUnit(t, m, &layerSet{base: m.ls.Load().base}, 2*unitsPerBlock); got != "saved" || m.BaseRef().CommitID != saved {
		t.Fatalf("the last commit changed: %q %s", got, m.BaseRef().CommitID)
	}
}

// At most unreplayableKeep set-aside epochs stay on the host, the newest.
func TestPruneUnreplayableKeepsNewest(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 4; i++ {
		for _, ext := range []string{".ovl", ".bitmap"} {
			if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("vm-g1-e%d%s", i, ext)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		at := time.Unix(int64(1000+10*i), 0)
		_ = os.Chtimes(filepath.Join(dir, fmt.Sprintf("vm-g1-e%d.ovl", i)), at, at)
	}
	pruneUnreplayable(dir, unreplayableKeep)
	left, _ := filepath.Glob(filepath.Join(dir, "*"))
	if len(left) != 4 || !strings.HasSuffix(left[0], "e2.bitmap") || !strings.HasSuffix(left[3], "e3.ovl") {
		t.Fatalf("left %v", left)
	}
}
