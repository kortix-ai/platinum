//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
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
// replayer classifies it (ReplayVerdict).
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
	// Nothing was lost, so nothing of the set-aside epoch is kept.
	if _, err := os.Stat(filepath.Join(m.d.cfg.DataDir, "unreplayable")); err == nil {
		t.Fatal("a fold that lost nothing kept a copy of the epoch")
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
	var alerts []string
	m.d.cfg.Alert = func(_ error, tags map[string]string) { alerts = append(alerts, tags["where"]) }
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
	if len(alerts) != 1 || alerts[0] != "vold.journal_replay_failing" {
		t.Fatalf("alerts %v, want the replay failure once", alerts)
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
	// The only copy of those writes is kept, named in the notice.
	kept, _ := filepath.Glob(filepath.Join(m.d.cfg.DataDir, "unreplayable", "vol_fast", "*.ovl"))
	if len(kept) != 1 {
		t.Fatalf("kept: %v", kept)
	}
	if _, err := os.Stat(strings.TrimSuffix(kept[0], ".ovl") + ".json"); err != nil {
		t.Fatalf("no record beside the kept epoch: %v", err)
	}
	r, ok := m.endReport()
	if !ok || r.State != "failed" || r.Code != JournalUnreplayableCode || !strings.Contains(r.Error, saved) || !strings.Contains(r.Error, kept[0]) {
		t.Fatalf("end report %+v %v", r, ok)
	}
	// Nothing is retried: the next try has nothing left to commit.
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "close", NoFreeze: true}); err != nil || rs.calls.Load() != 1 {
		t.Fatalf("after the drop: %v, %d replays", err, rs.calls.Load())
	}
	if got := readUnit(t, m, &layerSet{base: m.ls.Load().base}, 2*unitsPerBlock); got != "saved" || m.BaseRef().CommitID != saved {
		t.Fatalf("the last commit changed: %q %s", got, m.BaseRef().CommitID)
	}
}

// Only the helper's own statement about the image is final; anything that
// can be the host's fault is not.
func TestReplayVerdict(t *testing.T) {
	ctx := context.Background()
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	verdict := func(op string, errno syscall.Errno, msg string) error {
		return &volimg.VolfsError{Errno: errno, Op: op, Msg: msg}
	}
	named := verdict("replay", syscall.EUCLEAN, "journal replay: a committed transaction has a bad checksum")
	for _, c := range []struct {
		name  string
		ctx   context.Context
		err   error
		ioErr error
		final bool
	}{
		{"a named journal verdict", ctx, named, nil, true},
		{"wrapped", ctx, fmt.Errorf("start: %w", named), nil, true},
		{"libext2fs refuses the superblock", ctx, verdict("replay", syscall.EIO, "Bad magic number in super-block"), nil, true},
		{"a feature the helper's library lacks", ctx, verdict("open", syscall.EIO, "Filesystem has unsupported feature(s)"), nil, false},
		{"a read-only feature it lacks", ctx, verdict("replay", syscall.EIO, "Filesystem has unsupported read-only feature(s)"), nil, false},
		{"the open of the replayed image refuses it", ctx, verdict("open", syscall.EIO, "The ext2 superblock is corrupt"), nil, true},
		{"too large for the scratch", ctx, named, ErrReplayTooLarge, true},
		{"an image read failed under it", ctx, named, errors.New("s3: 503"), false},
		{"the helper's seccomp filter", ctx, verdict("replay", syscall.EPERM, "Operation not permitted"), nil, false},
		{"a syscall it lacks", ctx, verdict("replay", syscall.ENOSYS, "Function not implemented"), nil, false},
		{"EACCES", ctx, verdict("replay", syscall.EACCES, "journal replay: denied"), nil, false},
		{"an unnamed EIO", ctx, verdict("replay", syscall.EIO, "Attempt to read block from filesystem resulted in short read"), nil, false},
		{"EUCLEAN without a journal verdict", ctx, verdict("replay", syscall.EUCLEAN, "free block count disagrees with the bitmap"), nil, false},
		{"out of memory", ctx, verdict("replay", syscall.ENOMEM, "journal replay: no memory"), nil, false},
		{"another op", ctx, verdict("stat", syscall.EUCLEAN, "journal replay: x"), nil, false},
		{"the helper died", ctx, errors.New("volfs replay: helper gone: EOF"), nil, false},
		{"the helper is missing", ctx, errors.New("volfs: start /usr/local/bin/pt-volfs: no such file or directory"), nil, false},
		{"the commit's deadline", cancelled, named, nil, false},
	} {
		got := ReplayVerdict(c.ctx, c.err, c.ioErr)
		if unreplayable(got) != c.final {
			t.Errorf("%s: %v, final = %v, want %v", c.name, got, !c.final, c.final)
		}
	}
}

// More orgs than unreplayStormOrgs refused within the window is the helper,
// not their journals: the host stops taking the verdict as final, alerts
// once, and neither sets aside nor drops anything. One org refused again and
// again never trips it, and the window ends.
func TestUnreplayStormIsNotFinal(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &scriptedReplay{fail: func(int32) error { return errHelperRefuses }}
	m.d.cfg.Journal = rs
	var alerts []string
	m.d.cfg.Alert = func(_ error, tags map[string]string) { alerts = append(alerts, tags["where"]) }
	for i := 0; i < 50; i++ {
		if !m.d.unreplayTrusted("org_noisy") {
			t.Fatal("one org's verdicts tripped the valve")
		}
	}
	for i := 2; i <= unreplayStormOrgs; i++ {
		if !m.d.unreplayTrusted(fmt.Sprintf("org_%d", i)) {
			t.Fatalf("org %d: not trusted yet", i)
		}
	}
	if err := m.writeAt(ctx, unitOf("data"), 3*unitsPerBlock*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.closed.Store(true)
	_, err := m.runCommit(ctx, CommitOpts{Reason: "close", NoFreeze: true})
	if err == nil || unreplayable(err) {
		t.Fatalf("err = %v, want a retryable failure", err)
	}
	if e := m.oldestFrozen(); e == nil || e.unreplayable.Load() != nil || m.journalLost.Load() || len(cp.reqs) != 0 {
		t.Fatal("the epoch was set aside or dropped during a storm")
	}
	if !slices.Contains(alerts, "vold.journal_replay_storm") {
		t.Fatalf("alerts %v", alerts)
	}
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "close", NoFreeze: true}); err == nil || rs.calls.Load() != 2 {
		t.Fatalf("the retry: %v, %d replays (want it replayed again)", err, rs.calls.Load())
	}
	// The window ends: the orgs it counted age out, re-refusals included.
	m.d.unreplay.mu.Lock()
	for o := range m.d.unreplay.seen {
		m.d.unreplay.seen[o] = time.Now().Add(-unreplayStormWindow - time.Minute)
	}
	m.d.unreplay.mu.Unlock()
	if m.d.unreplayStorm() || !m.d.unreplayTrusted("org") {
		t.Fatal("the valve stayed shut past its window")
	}
}

// A guest that does not freeze (wedged, or past a bounded RPO's cut
// deadline) gets no new crash cut after an unreplayable one: that would only
// meet the same journal, fold, replay and alert on every cadence. The commit
// fails, named, until the guest freezes, and the alert is said once.
func TestUnreplayableWaitsForAFreezeNotAnotherCrashCut(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &scriptedReplay{fail: func(int32) error { return errHelperRefuses }}
	m.d.cfg.Journal = rs
	var alerts []string
	m.d.cfg.Alert = func(_ error, tags map[string]string) { alerts = append(alerts, tags["where"]) }
	g := &wedgedGuest{}
	m.d.setGuest(g)
	m.caps.Store(&[]string{GuestCap})
	write := func(u int64, s string) {
		t.Helper()
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	write(uJournal, "jsb: start=17")
	if _, err := m.switchEpochAs(true, true); err != nil {
		t.Fatal(err)
	}
	// The crash fallback is due: without the fix every try cut again.
	m.noFreezeSince = time.Now().Add(-2 * CrashFallbackAfter)
	m.noFreezeTries = crashFallbackTries + 1
	for i := 0; i < 3; i++ {
		write(int64(4+i)*unitsPerBlock, "still writing")
		_, err := m.runCommit(ctx, CommitOpts{Reason: "background"})
		if !unreplayable(err) || !strings.Contains(err.Error(), "did not freeze") {
			t.Fatalf("try %d: %v", i, err)
		}
		if n := len(m.ls.Load().frozen); n != 1 || rs.calls.Load() != 1 {
			t.Fatalf("try %d: %d frozen, %d replays: a crash cut was taken", i, n, rs.calls.Load())
		}
	}
	g.reachable.Store(true)
	for i := 0; i < 2; i++ {
		if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil {
			t.Fatal(err)
		}
	}
	if len(cp.reqs) != 1 || cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("%d submits", len(cp.reqs))
	}
	n := 0
	for _, a := range alerts {
		if a == "vold.journal_unreplayable" {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("alerts %v", alerts)
	}
	sameUnits(t, "committed", unitsOf(t, m, &layerSet{base: m.ls.Load().base}, 8*BlockSize/UnitSize), unitsOf(t, m, nil, 8*BlockSize/UnitSize))
}

// seeingReplay refuses its first replay and replays the next like
// replayStub, recording what that one read at unit u.
type seeingReplay struct {
	calls atomic.Int32
	u     int64
	saw   string
}

func (r *seeingReplay) Replay(ctx context.Context, into *Scratch, h string) error {
	if r.calls.Add(1) == 1 {
		return errHelperRefuses
	}
	b := make([]byte, UnitSize)
	if err := into.ReadAt(ctx, b, r.u*UnitSize); err != nil {
		return err
	}
	r.saw = strings.TrimRight(string(b), "\x00")
	return (&replayStub{}).Replay(ctx, into, h)
}

// The epoch after an unreplayable one is itself a crash epoch (the VM is
// down and its device held more): it takes the older epoch's writes and is
// replayed over them, as the device stood at its own cut.
func TestUnreplayableFoldsIntoANextCrashEpoch(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &seeingReplay{u: 3 * unitsPerBlock}
	m.d.cfg.Journal = rs
	if err := m.writeAt(ctx, unitOf("only in the first crash epoch"), 3*unitsPerBlock*UnitSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.switchEpoch(true); err != nil {
		t.Fatal(err)
	}
	if err := m.writeAt(ctx, unitOf("written after it"), 4*unitsPerBlock*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.closed.Store(true)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "close", NoFreeze: true}); err != nil {
		t.Fatal(err)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent || rs.calls.Load() != 2 || !m.settled() {
		t.Fatalf("%d submits, %d replays, settled %v", len(cp.reqs), rs.calls.Load(), m.settled())
	}
	if rs.saw != "only in the first crash epoch" {
		t.Fatalf("the second replay read %q: it ran without the first epoch's writes", rs.saw)
	}
	base := &layerSet{base: m.ls.Load().base}
	for u, want := range map[int64]string{3 * unitsPerBlock: "only in the first crash epoch", 4 * unitsPerBlock: "written after it", uHome: "home: replayed"} {
		if got := readUnit(t, m, base, u); got != want {
			t.Fatalf("committed unit %d = %q, want %q", u, got, want)
		}
	}
}

// A daemon restart after the fold copied the epoch's units into the next
// one but before the epoch left the stack: the recovered crash epoch is
// refused again, folded again (the next epoch already holds its units, which
// win), and the next epoch commits the guest's device.
func TestUnreplayableFoldSurvivesARestart(t *testing.T) {
	ctx := context.Background()
	const units = 8 * BlockSize / UnitSize
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &scriptedReplay{fail: func(int32) error { return errHelperRefuses }}
	m.d.cfg.Journal = rs
	m.d.setGuest(&fakeGuest{caps: []string{GuestCap}})
	write := func(u int64, s string) {
		t.Helper()
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	write(uJournal, "jsb: start=17")
	write(3*unitsPerBlock, "fsynced before the crash cut")
	crash, err := m.switchEpochAs(true, true)
	if err != nil {
		t.Fatal(err)
	}
	write(uJournal, "jsb: empty")
	write(4*unitsPerBlock, "after it")
	next := takeEpoch(t, m)
	ls := m.acquire()
	if err := foldInto(crash, next); err != nil { // the daemon dies here
		t.Fatal(err)
	}
	m.release(ls)
	device := unitsOf(t, m, nil, units)

	got := reloadMount(t, m)
	got.caps.Store(&[]string{GuestCap})
	if fz := got.ls.Load().frozen; len(fz) != 2 || !fz[1].crash {
		t.Fatalf("recovered %d frozen epochs", len(fz))
	}
	if _, err := got.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil {
		t.Fatal(err)
	}
	if len(cp.reqs) != 1 || cp.reqs[0].Stats.CrashConsistent || len(got.ls.Load().frozen) != 0 {
		t.Fatalf("%d submits, %d frozen", len(cp.reqs), len(got.ls.Load().frozen))
	}
	sameUnits(t, "committed after the restart", unitsOf(t, got, &layerSet{base: got.ls.Load().base}, units), device)
}

// A dropped epoch's copy: within the host's budget, a newer copy displaces
// only older copies of its own volume, never another volume's, and is not
// kept when even that cannot make room. Copies past their time go.
func TestKeepDroppedBudget(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 8*BlockSize, true)
	root := filepath.Join(m.d.cfg.DataDir, "unreplayable")
	epochOf := func(units int) *epoch {
		t.Helper()
		for i := 0; i < units; i++ {
			if err := m.writeAt(ctx, unitOf("x"), int64(i)*UnitSize); err != nil {
				t.Fatal(err)
			}
		}
		e, err := m.switchEpoch(true)
		if err != nil {
			t.Fatal(err)
		}
		return e
	}
	sizeOf := func(e *epoch) int64 {
		op, bp := epochPaths(m.dir, e.id)
		return allocated(op) + allocated(bp)
	}
	other := func(name string, at time.Time, n int) droppedCopy {
		t.Helper()
		c := droppedCopy{dir: filepath.Join(root, "vol_other"), name: name, rec: droppedRecord{VolumeID: "vol_other", DroppedAt: at.UnixNano()}}
		_ = os.MkdirAll(c.dir, 0o700)
		b, _ := json.Marshal(c.rec)
		if os.WriteFile(c.path(".json"), b, 0o600) != nil || os.WriteFile(c.path(".ovl"), make([]byte, n), 0o600) != nil {
			t.Fatal("write a copy")
		}
		return c
	}
	exists := func(p string) bool { _, err := os.Stat(p); return err == nil }
	old := other("vm_old-g1-e1", time.Now().Add(-droppedKeepFor-time.Hour), 1<<20)
	keep := other("vm_o-g1-e1", time.Now(), 64<<10)
	otherBytes := allocated(keep.path(".ovl"))
	st := m.snapshotState()

	e1, e2 := epochOf(4), epochOf(4)
	defer func(b int64) { droppedBudget = b }(droppedBudget)
	droppedBudget = otherBytes + sizeOf(e1) + sizeOf(e2)/2 // room for one of them
	p1, err := m.keepDropped(e1, st, errHelperRefuses)
	if err != nil || !exists(p1) || exists(old.path(".ovl")) || !exists(keep.path(".ovl")) {
		t.Fatalf("first: %v (expired copy left: %v)", err, exists(old.path(".ovl")))
	}
	p2, err := m.keepDropped(e2, st, errHelperRefuses)
	if err != nil || !exists(p2) || exists(p1) || !exists(keep.path(".ovl")) {
		t.Fatalf("second: %v; own older kept %v, other volume's kept %v", err, exists(p1), exists(keep.path(".ovl")))
	}
	e3 := epochOf(64)
	if _, err := m.keepDropped(e3, st, errHelperRefuses); err == nil || !exists(p2) || !exists(keep.path(".ovl")) {
		t.Fatalf("a copy too large for the budget: %v; it displaced %v / %v", err, !exists(p2), !exists(keep.path(".ovl")))
	}
	bad := st
	bad.VolumeID = "../../m"
	if _, err := m.keepDropped(e3, bad, errHelperRefuses); err == nil {
		t.Fatal("a volume id that is a path was joined into one")
	}
}

// volfsReplay is the host's replayer (cmd/host-agent volJournal) for a test:
// the real helper over the scratch, its failure judged by ReplayVerdict.
type volfsReplay struct {
	helper string
	calls  atomic.Int32
}

type scratchImage struct {
	ctx context.Context
	sc  *Scratch
	mu  sync.Mutex
	err error
}

func (s *scratchImage) Size() int64 { return s.sc.Size() }
func (s *scratchImage) note(err error) error {
	s.mu.Lock()
	if s.err == nil {
		s.err = err
	}
	s.mu.Unlock()
	return err
}
func (s *scratchImage) ReadAt(p []byte, off int64) (int, error) {
	if err := s.sc.ReadAt(s.ctx, p, off); err != nil {
		return 0, s.note(err)
	}
	return len(p), nil
}
func (s *scratchImage) WriteAt(p []byte, off int64) (int, error) {
	if err := s.sc.WriteAt(s.ctx, p, off); err != nil {
		return 0, s.note(err)
	}
	return len(p), nil
}

func (r *volfsReplay) Replay(ctx context.Context, sc *Scratch, _ string) error {
	r.calls.Add(1)
	img := &scratchImage{ctx: ctx, sc: sc}
	fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: r.helper, ReplayJournal: true}, img)
	if err != nil {
		img.mu.Lock()
		ioErr := img.err
		img.mu.Unlock()
		return ReplayVerdict(ctx, err, ioErr)
	}
	return fs.Close()
}

// The real helper, a real ext4 image, a real dirty journal: a guest writes,
// is cut without a freeze with its journal superblock damaged (a checksum
// that no longer matches), writes more and is then frozen. Whatever the
// helper makes of that journal, the commit after the freeze holds
// the guest's filesystem as the freeze left it (byte for byte when the
// frozen cut carried the crash epoch), and that is clean. A helper
// that refuses the journal by name has the crash epoch set aside and carried
// by the frozen cut; one that refuses it otherwise has it retried; one that
// replays it commits it first. Needs root (a loop mount), e2fsprogs and
// PT_VOLFS_TEST_HELPER.
func TestRealHelperUnreplayableCrashEpoch(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" || os.Geteuid() != 0 {
		t.Skip("needs root and PT_VOLFS_TEST_HELPER")
	}
	run := func(name string, args ...string) string {
		t.Helper()
		out, err := exec.Command(name, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s %v: %v\n%s", name, args, err, out)
		}
		return string(out)
	}
	const size = 64 * BlockSize
	dir := t.TempDir()
	img, dirty, mnt := filepath.Join(dir, "img"), filepath.Join(dir, "dirty"), filepath.Join(dir, "mnt")
	run(helper, "mkfs", "--size", fmt.Sprint(size), "--out", img)
	if err := os.Mkdir(mnt, 0o755); err != nil {
		t.Fatal(err)
	}
	mounted := false
	defer func() {
		if mounted {
			_ = exec.Command("umount", mnt).Run()
		}
	}()
	files := func(prefix string, n int) {
		for i := 0; i < n; i++ {
			d := filepath.Join(mnt, fmt.Sprintf("%s%d", prefix, i%7))
			_ = os.MkdirAll(d, 0o755)
			if err := os.WriteFile(filepath.Join(d, fmt.Sprintf("f%d", i)), []byte(strings.Repeat(prefix, 1500)), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	run("mount", "-o", "loop", img, mnt)
	mounted = true
	files("a", 100)
	run("umount", mnt)
	mounted = false
	read := func(p string) []byte {
		b, err := os.ReadFile(p)
		if err != nil || int64(len(b)) != size {
			t.Fatalf("read %s: %v (%d bytes)", p, err, len(b))
		}
		return b
	}
	c0 := read(img)
	run("mount", "-o", "loop", img, mnt)
	mounted = true
	files("b", 200)
	run("sync")
	run("cp", "--sparse=always", img, dirty)
	run("umount", mnt)
	mounted = false
	c1 := read(img)
	if h := run("dumpe2fs", "-h", dirty); !strings.Contains(h, "needs_recovery") {
		t.Fatalf("no journal to replay:\n%s", h)
	}
	bmap := strings.Fields(run("debugfs", "-R", "bmap <8> 0", dirty)) // a banner on stderr, then the block
	jblk, err := strconv.ParseInt(bmap[len(bmap)-1], 10, 64)
	if err != nil || jblk <= 0 {
		t.Fatalf("journal block: %v", err)
	}
	d := read(dirty)
	d[jblk*4096+0x30] ^= 0xff // in the journal superblock's uuid: its checksum no longer matches
	ctx := context.Background()
	m, cp, _ := newFastMount(t, size, true)
	rp := &volfsReplay{helper: helper}
	m.d.cfg.Journal = rp
	g := &fakeGuest{caps: []string{GuestCap}}
	m.d.setGuest(g)
	m.caps.Store(&[]string{GuestCap})
	var prev []byte
	writeImage := func(b []byte) {
		t.Helper()
		for off := int64(0); off < size; off += UnitSize {
			u := b[off : off+UnitSize]
			if prev != nil && bytes.Equal(u, prev[off:off+UnitSize]) || prev == nil && bytes.Count(u, []byte{0}) == UnitSize {
				continue
			}
			if err := m.writeAt(ctx, u, off); err != nil {
				t.Fatal(err)
			}
		}
		prev = b
	}
	writeImage(c0)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil {
		t.Fatal(err)
	}
	writeImage(d)
	crash, err := m.switchEpochAs(true, true)
	if err != nil || crash == nil {
		t.Fatal(err)
	}
	writeImage(c1)
	_, err = m.runCommit(ctx, CommitOpts{Reason: "api"})
	committed := make([]byte, size)
	read2 := func() {
		t.Helper()
		if err := (&layerSet{base: m.ls.Load().base}).readAt(ctx, m, committed, 0, false); err != nil {
			t.Fatal(err)
		}
	}
	switch {
	case err != nil:
		if unreplayable(err) || m.oldestFrozen() != crash || crash.unreplayable.Load() != nil {
			t.Fatalf("a failed commit set the crash epoch aside or failed final: %v", err)
		}
		t.Logf("the helper refused the journal without naming it: retried (%v)", err)
		return
	case crash.unreplayable.Load() != nil:
		t.Logf("the helper refused the journal by name; the frozen cut carried it (%v)", *crash.unreplayable.Load())
		if len(cp.reqs) != 2 || cp.reqs[1].Stats.CrashConsistent || len(m.ls.Load().frozen) != 0 {
			t.Fatalf("%d submits, %d frozen: want the first commit, then the frozen one", len(cp.reqs), len(m.ls.Load().frozen))
		}
		read2()
		if !bytes.Equal(committed, c1) {
			t.Fatal("the committed image is not the guest's filesystem as the freeze left it")
		}
	default:
		// The replay's image is the frozen one up to bookkeeping (the
		// freeze then rewrote only superblocks, which no commit takes).
		t.Logf("the helper replayed the journal: the crash epoch committed (%d submits)", len(cp.reqs))
		read2()
	}
	out := filepath.Join(dir, "committed")
	if err := os.WriteFile(out, committed, 0o600); err != nil {
		t.Fatal(err)
	}
	run("e2fsck", "-fn", out)
}

// A drop whose copy cannot be kept (the budget is spent) does not drop: the
// epoch stays on the mount, unsaved, as it did before any of this, and its
// commit fails, named, alerted once, until a copy fits; then it is dropped
// and kept.
func TestUnkeptEpochIsNeverDropped(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &scriptedReplay{fail: func(int32) error { return errHelperRefuses }}
	m.d.cfg.Journal = rs
	var alerts []string
	m.d.cfg.Alert = func(_ error, tags map[string]string) { alerts = append(alerts, tags["where"]) }
	if err := m.writeAt(ctx, unitOf("the only copy"), 3*unitsPerBlock*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.closed.Store(true)
	defer func(b int64) { droppedVolumeBudget = b }(droppedVolumeBudget)
	droppedVolumeBudget = 0
	for i := 0; i < 2; i++ {
		_, err := m.runCommit(ctx, CommitOpts{Reason: "close", NoFreeze: true})
		if !unreplayable(err) || !strings.Contains(err.Error(), "no copy of them can be kept") {
			t.Fatalf("try %d: %v", i, err)
		}
		if e := m.oldestFrozen(); e == nil || m.journalLost.Load() || m.settled() || len(cp.reqs) != 0 {
			t.Fatalf("try %d: the epoch was dropped without a copy", i)
		}
		if got := readUnit(t, m, nil, 3*unitsPerBlock); got != "the only copy" {
			t.Fatalf("try %d: the mount reads %q", i, got)
		}
	}
	n := 0
	for _, a := range alerts {
		if a == "vold.journal_unreplayable_unkept" {
			n++
		}
	}
	if n != 1 || rs.calls.Load() != 1 {
		t.Fatalf("alerts %v, %d replays", alerts, rs.calls.Load())
	}
	droppedVolumeBudget = 2 << 30
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "close", NoFreeze: true}); !unreplayable(err) || !strings.Contains(err.Error(), "kept on the host at") {
		t.Fatalf("with room: %v", err)
	}
	if !m.journalLost.Load() || !m.settled() {
		t.Fatal("not dropped once a copy fits")
	}
	kept, _ := filepath.Glob(filepath.Join(m.d.cfg.DataDir, "unreplayable", "vol_fast", "*.ovl"))
	if len(kept) != 1 {
		t.Fatalf("kept %v", kept)
	}
	f, err := os.Open(kept[0])
	if err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 13)
	_, _ = f.ReadAt(b, 3*unitsPerBlock*UnitSize)
	f.Close()
	if string(b) != "the only copy" {
		t.Fatalf("the kept copy holds %q", b)
	}
}

// lookupCP answers LookupCommit as the control plane does for a deleted
// volume.
type lookupCP struct {
	*fastCP
	deleted map[string]bool
}

func (c lookupCP) LookupCommit(_ context.Context, volumeID, _, _ string, _ bool) (*CommitRef, error) {
	if c.deleted[volumeID] {
		return nil, errors.New(`lookup commit: status=404 body={"error":"volume was deleted","code":"volume_not_found"}`)
	}
	return nil, nil
}

// The sweep removes kept epochs past their time and those of deleted
// volumes, keeps the rest, and runs from the daemon's start; a volume this
// host learns was deleted loses its copies at once.
func TestSweepDropped(t *testing.T) {
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	m.d.cfg.CP = lookupCP{fastCP: cp, deleted: map[string]bool{"vol_deleted": true}}
	root := droppedRoot(m.d)
	put := func(vol string, at time.Time) droppedCopy {
		t.Helper()
		c := droppedCopy{dir: filepath.Join(root, vol), name: "vm_x-g1-e2", rec: droppedRecord{VolumeID: vol, MountID: "vm_x", DroppedAt: at.UnixNano()}}
		_ = os.MkdirAll(c.dir, 0o700)
		b, _ := json.Marshal(c.rec)
		for ext, body := range map[string][]byte{".json": b, ".ovl": []byte("units"), ".bitmap": []byte("bits")} {
			if err := os.WriteFile(c.path(ext), body, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		return c
	}
	exists := func(c droppedCopy) bool { _, err := os.Stat(c.path(".ovl")); return err == nil }
	// The volume's directory goes last, once it is empty.
	gone := func(c droppedCopy) bool { _, err := os.Stat(c.dir); return errors.Is(err, os.ErrNotExist) }
	expired := put("vol_old", time.Now().Add(-droppedKeepFor-time.Hour))
	deleted := put("vol_deleted", time.Now())
	live := put("vol_live", time.Now())
	if _, err := m.d.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(5 * time.Second); !gone(expired) || !gone(deleted); {
		if time.Now().After(end) {
			t.Fatalf("the sweep did not run from the start: expired gone %v, deleted gone %v", gone(expired), gone(deleted))
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !exists(live) {
		t.Fatal("the sweep removed a live volume's copy")
	}
	m.d.dropKept("vol_live")
	if exists(live) {
		t.Fatal("dropKept left the deleted volume's copy")
	}
	m.d.dropKept("../m") // never a path
	if _, err := os.Stat(m.dir); err != nil {
		t.Fatalf("dropKept reached outside its directory: %v", err)
	}
}
