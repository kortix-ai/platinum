//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// wedgedGuest answers its caps (cached before it wedged) but none of its
// syncs, freezes or thaws, the way a guest agent behind a full vsock
// backlog fails, until reachable is set.
type wedgedGuest struct {
	reachable atomic.Bool
	freezes   atomic.Int32
}

var errWedged = errors.New("guest vsock unreachable after 3s: dial unix vsock.sock: connect: resource temporarily unavailable")

func (g *wedgedGuest) Caps(context.Context, string) ([]string, error) {
	return []string{GuestCap}, nil
}
func (g *wedgedGuest) Freeze(context.Context, string, string, time.Duration) error {
	if !g.reachable.Load() {
		return errWedged
	}
	g.freezes.Add(1)
	return nil
}
func (g *wedgedGuest) Thaw(context.Context, string, string) error {
	if !g.reachable.Load() {
		return errWedged
	}
	return nil
}
func (g *wedgedGuest) Mount(context.Context, string, GuestMountReq) (string, error) { return "", nil }
func (g *wedgedGuest) Unmount(context.Context, string, string, string) ([]Holder, error) {
	return nil, nil
}
func (g *wedgedGuest) Busy(context.Context, string, string) ([]Holder, error) { return nil, nil }

// replayStub stands in for the ext4 journal replay: it rewrites the units
// a replay rewrites (the superblock's recovery flag, the journal superblock,
// a metadata block's home), and leaves one it reads unchanged.
type replayStub struct{ calls atomic.Int32 }

const (
	uSuper   = 0
	uJournal = 5
	uHome    = 9
	uSame    = 11
)

func unitOf(s string) []byte {
	b := make([]byte, UnitSize)
	copy(b, s)
	return b
}

func (r *replayStub) Replay(ctx context.Context, into *Scratch, _ string) error {
	r.calls.Add(1)
	for u, s := range map[int64]string{uSuper: "sb: clean", uJournal: "jsb: empty", uHome: "home: replayed"} {
		if err := into.WriteAt(ctx, unitOf(s), u*UnitSize); err != nil {
			return err
		}
	}
	same := make([]byte, UnitSize)
	if err := into.ReadAt(ctx, same, uSame*UnitSize); err != nil {
		return err
	}
	return into.WriteAt(ctx, same, uSame*UnitSize)
}

func readUnit(t *testing.T, m *Mount, ls *layerSet, u int64) string {
	t.Helper()
	b := make([]byte, UnitSize)
	var err error
	if ls == nil {
		err = m.readAt(context.Background(), b, u*UnitSize)
	} else {
		err = ls.readAt(context.Background(), m, b, u*UnitSize, false)
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(bytes.TrimRight(b, "\x00"))
}

// A guest whose agent stops answering (prod 2026-11-02: CH's vsock backlog
// full, 20 minutes of "could not be frozen" and the RPO throttle) still gets
// its writes saved: past CrashFallbackAfter and crashFallbackTries the
// commit takes the device as it stands, crash-consistently. The journal
// replay that makes that image clean goes into the commit, not into the
// device the running guest reads. Every try still asks for the freeze, and
// the first one that answers saves normally again.
func TestCrashFallbackSavesAWedgedGuest(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &replayStub{}
	m.d.cfg.Journal = rs
	g := &wedgedGuest{}
	m.d.setGuest(g)
	m.caps.Store(&[]string{GuestCap})

	write := func(u int64, s string) {
		t.Helper()
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	write(uSuper, "sb: needs recovery")
	write(uJournal, "jsb: start=17")
	write(uHome, "home: old")
	write(uSame, "same either way")
	write(2*unitsPerBlock, "file data")

	// Below the bound: the commit fails and retries, as it always did.
	for i := 0; i < crashFallbackTries-1; i++ {
		_, err := m.runCommit(ctx, CommitOpts{Reason: "background"})
		if err == nil || !strings.Contains(err.Error(), "could not be frozen") {
			t.Fatalf("try %d: err = %v, want the freeze failure", i+1, err)
		}
	}
	if len(cp.reqs) != 0 || len(m.ls.Load().frozen) != 0 {
		t.Fatalf("a commit went ahead within the bound: %d submits, %d frozen", len(cp.reqs), len(m.ls.Load().frozen))
	}
	m.noFreezeSince = m.noFreezeSince.Add(-CrashFallbackAfter) // the bound has passed

	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("crash-consistent fallback: %v", err)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent || rs.calls.Load() != 1 {
		t.Fatalf("want one crash-consistent commit after one replay: %d submits, replays %d", len(cp.reqs), rs.calls.Load())
	}
	if len(m.ls.Load().frozen) != 0 {
		t.Fatal("the crash epoch is still frozen")
	}
	// The commit holds the replayed image ...
	base := &layerSet{base: m.ls.Load().base}
	for u, want := range map[int64]string{uSuper: "sb: clean", uJournal: "jsb: empty", uHome: "home: replayed", uSame: "same either way", 2 * unitsPerBlock: "file data"} {
		if got := readUnit(t, m, base, u); got != want {
			t.Fatalf("committed unit %d = %q, want %q", u, got, want)
		}
	}
	// ... and the running guest still reads exactly what it wrote.
	for u, want := range map[int64]string{uSuper: "sb: needs recovery", uJournal: "jsb: start=17", uHome: "home: old", uSame: "same either way"} {
		if got := readUnit(t, m, nil, u); got != want {
			t.Fatalf("device unit %d = %q after the replay, want %q (what the guest wrote)", u, got, want)
		}
	}
	// Only the units the replay changed were copied up, and an active
	// epoch with nothing else is neither committed again nor unsaved.
	if a := m.ls.Load().active; a.bm.setUnits.Load() != 3 || !m.onlyShield(a) {
		t.Fatalf("active epoch: %d units, onlyShield=%v; want the 3 changed units only", a.bm.setUnits.Load(), m.onlyShield(a))
	}
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil || len(cp.reqs) != 1 {
		t.Fatalf("a commit with no guest write since: err=%v, %d submits", err, len(cp.reqs))
	}
	if !m.UnsavedSince().IsZero() {
		t.Fatalf("the copied-up units count as unsaved since %s", m.UnsavedSince())
	}

	// Still wedged, the guest writes again: saved crash-consistently at once.
	write(3*unitsPerBlock, "more data")
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("second fallback: %v", err)
	}
	if len(cp.reqs) != 2 || !cp.reqs[1].Stats.CrashConsistent {
		t.Fatalf("want a second crash-consistent commit, have %d submits", len(cp.reqs))
	}
	if got := readUnit(t, m, nil, uJournal); got != "jsb: start=17" {
		t.Fatalf("device journal superblock after the second replay = %q", got)
	}

	// The guest answers again: a normal, frozen commit, and the run ends.
	g.reachable.Store(true)
	write(4*unitsPerBlock, "after recovery")
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil {
		t.Fatalf("commit after the guest came back: %v", err)
	}
	last := cp.reqs[len(cp.reqs)-1]
	if len(cp.reqs) != 3 || last.Stats.CrashConsistent || g.freezes.Load() != 1 {
		t.Fatalf("want a normal frozen commit: %d submits, crash=%v, freezes=%d", len(cp.reqs), last.Stats.CrashConsistent, g.freezes.Load())
	}
	if !m.noFreezeSince.IsZero() || m.noFreezeTries != 0 {
		t.Fatal("the run of commits without a freeze did not end")
	}
	// That commit's image is the device the guest had: its own journal,
	// not the replayed one.
	base = &layerSet{base: m.ls.Load().base}
	if got := readUnit(t, m, base, uJournal); got != "jsb: start=17" {
		t.Fatalf("committed journal superblock after the frozen commit = %q", got)
	}
}

// A crash epoch can have a newer frozen epoch above it when its replay
// runs (its first try failed after the switch). The replay's copies then go
// into that epoch, so its commit's image is the device at its own cut.
func TestShieldReplayIntoNewerFrozenEpoch(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	m.d.cfg.Journal = &replayStub{}
	for u, s := range map[int64]string{uSuper: "sb: needs recovery", uJournal: "jsb: start=17", uHome: "home: old"} {
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	e, err := m.switchEpochAs(true, true)
	if err != nil || e == nil || !e.live.Load() {
		t.Fatalf("live crash epoch: %v %v", e, err)
	}
	if err := m.writeAt(ctx, unitOf("home: newer"), uHome*UnitSize); err != nil {
		t.Fatal(err)
	}
	next := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("%d submits", len(cp.reqs))
	}
	// The newer epoch kept its own home unit and took the other two.
	if next.bm.state(uSuper) != unitWritten || next.bm.state(uJournal) != unitWritten {
		t.Fatal("the replay's copies did not go into the epoch above the crash epoch")
	}
	if a := m.ls.Load().active; !a.bm.empty() {
		t.Fatalf("the active epoch took %d units meant for the frozen one", a.bm.setUnits.Load())
	}
	for u, want := range map[int64]string{uSuper: "sb: needs recovery", uJournal: "jsb: start=17", uHome: "home: newer"} {
		if got := readUnit(t, m, nil, u); got != want {
			t.Fatalf("device unit %d = %q, want %q", u, got, want)
		}
	}
	if _, err := m.commitEpoch(ctx, next); err != nil {
		t.Fatal(err)
	}
	base := &layerSet{base: m.ls.Load().base}
	if got := readUnit(t, m, base, uJournal); got != "jsb: start=17" {
		t.Fatalf("the newer epoch's image has journal superblock %q, want the device's", got)
	}
}

// A host whose guests all stop answering at once is stalled, not one wedged
// guest (prod node-5: 58 guests for 6 minutes, all back after): the
// fallback waits for it, up to crashFallbackCeiling. A failure more than
// CrashFallbackAfter after the last one starts a new run.
func TestCrashFallbackWaitsOutAHostStall(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	m.d.cfg.Journal = &replayStub{}
	m.d.setGuest(&wedgedGuest{})
	m.caps.Store(&[]string{GuestCap})
	if err := m.writeAt(ctx, unitOf("data"), 2*unitsPerBlock*UnitSize); err != nil {
		t.Fatal(err)
	}
	others := func() {
		for i := 0; i < hostStallMounts-1; i++ {
			m.d.noteNoFreeze(&Mount{}, time.Now())
		}
	}
	others()
	for i := 0; i < crashFallbackTries; i++ {
		if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err == nil {
			t.Fatal("want the freeze failure")
		}
	}
	m.noFreezeSince = m.noFreezeSince.Add(-CrashFallbackAfter)
	others()
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err == nil || len(cp.reqs) != 0 {
		t.Fatalf("fell back during a host-wide stall: err=%v, %d submits", err, len(cp.reqs))
	}
	m.noFreezeSince = m.noFreezeSince.Add(-crashFallbackCeiling)
	others()
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil || len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("past the ceiling: err=%v, %d submits", err, len(cp.reqs))
	}

	// A failure long after the last one is a new run.
	if err := m.writeAt(ctx, unitOf("more"), 3*unitsPerBlock*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.noFreezeLast = m.noFreezeLast.Add(-2 * CrashFallbackAfter)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err == nil || len(cp.reqs) != 1 || m.noFreezeTries != 1 {
		t.Fatalf("a failure after a gap: err=%v, %d submits, tries %d", err, len(cp.reqs), m.noFreezeTries)
	}
}

// A live crash epoch is recorded with Crash false: a build that does not
// know LiveCrash commits its image unreplayed instead of replaying it into
// the base under the running guest. This build still knows what it is.
func TestLiveCrashEpochRecord(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	if err := m.writeAt(context.Background(), unitOf("x"), 0); err != nil {
		t.Fatal(err)
	}
	e, err := m.switchEpochAs(true, true)
	if err != nil || e == nil || !e.crash || !e.live.Load() {
		t.Fatalf("switch: %+v %v", e, err)
	}
	for _, r := range m.st.Epochs {
		if r.E == e.id && (r.Crash || !r.LiveCrash) {
			t.Fatalf("record %+v: want Crash=false LiveCrash=true", r)
		}
	}
	if m.restorable() {
		t.Fatal("a mount with a live crash epoch pending is restorable")
	}
}
