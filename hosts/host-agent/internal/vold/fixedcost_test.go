package vold

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// deadlineSyncGuest syncs (or times out) and records how long it was given.
type deadlineSyncGuest struct {
	fakeGuest
	syncs   int
	gave    time.Duration
	timeout bool
}

func (g *deadlineSyncGuest) Sync(ctx context.Context, _, _ string) error {
	g.syncs++
	if d, ok := ctx.Deadline(); ok {
		g.gave = time.Until(d)
	}
	if g.timeout {
		return fmt.Errorf("read unix @->vsock.sock: %w", os.ErrDeadlineExceeded)
	}
	return nil
}

// Prod 2026-12-03, main2's root disk: each crash-consistent save spent ~48 s
// replaying the journal, so the next cadence commit began with its oldest
// write ~50 s old, past the cut deadline again, and was cut without asking
// the guest again: 22 minutes of ~50 s saves of a guest that froze at once
// when it finally was asked. A mount whose replays cost that much gives the
// guest a short sync past the deadline; a guest that answers is frozen and
// saved without a replay.
func TestRpoExpensiveReplayTriesTheGuestPastTheDeadline(t *testing.T) {
	ctx := context.Background()
	g := &deadlineSyncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m, cp := rpoMount(t, g, GuestCap, GuestSyncCap)
	m.replays.note(48 * time.Second)
	rpoWrite(t, m, uSuper, "sb: needs recovery")
	rpoWrite(t, m, 2*unitsPerBlock, "agent transcript")
	age(m, 51*time.Second)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("cadence commit past the deadline: %v", err)
	}
	if g.syncs != 1 || g.freezes != 1 {
		t.Fatalf("%d syncs, %d freezes; want the guest asked once and frozen", g.syncs, g.freezes)
	}
	if g.gave <= 0 || g.gave > crashSyncMax {
		t.Fatalf("the sync was given %s; want at most %s", g.gave, crashSyncMax)
	}
	if len(cp.reqs) != 1 || cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("want one consistent commit, got %d (crash %v)", len(cp.reqs), len(cp.reqs) == 1 && cp.reqs[0].Stats.CrashConsistent)
	}
	if m.rpoCuts.Load() != 0 {
		t.Fatalf("rpoCuts = %d, want 0", m.rpoCuts.Load())
	}
}

// The same mount with a guest that does not sync in time is cut at once,
// having cost the bound only the sync's short budget; with cheap replays
// the guest is not asked at all (TestRpoCutDeadlineSavesWithoutTheGuest).
func TestRpoExpensiveReplayCutsAGuestThatDoesNotSync(t *testing.T) {
	ctx := context.Background()
	g := &deadlineSyncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}, timeout: true}
	m, cp := rpoMount(t, g, GuestCap, GuestSyncCap)
	m.replays.note(48 * time.Second)
	rpoWrite(t, m, uSuper, "sb: needs recovery")
	rpoWrite(t, m, 2*unitsPerBlock, "pnpm install")
	age(m, 51*time.Second)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("cadence commit past the deadline: %v", err)
	}
	if g.syncs != 1 || g.freezes != 0 {
		t.Fatalf("%d syncs, %d freezes; want one sync and no freeze", g.syncs, g.freezes)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent || m.rpoCuts.Load() != 1 {
		t.Fatalf("want one crash-consistent commit, got %d", len(cp.reqs))
	}

	cheap := &deadlineSyncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m2, cp2 := rpoMount(t, cheap, GuestCap, GuestSyncCap)
	m2.replays.note(crashSyncWorth / 2)
	rpoWrite(t, m2, uSuper, "sb: needs recovery")
	rpoWrite(t, m2, 2*unitsPerBlock, "x")
	age(m2, 20*time.Second)
	if _, err := m2.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatal(err)
	}
	if cheap.syncs != 0 || len(cp2.reqs) != 1 || !cp2.reqs[0].Stats.CrashConsistent {
		t.Fatalf("cheap replays: %d syncs, %d commits; want the cut at once", cheap.syncs, len(cp2.reqs))
	}
}

// slowReplay is replayStub taking d.
type slowReplay struct {
	replayStub
	d time.Duration
}

func (r *slowReplay) Replay(ctx context.Context, into *Scratch, h string) error {
	time.Sleep(r.d)
	return r.replayStub.Replay(ctx, into, h)
}

// A crash-consistent commit records what its replay cost and when it ran.
func TestCrashCommitRecordsItsReplay(t *testing.T) {
	ctx := context.Background()
	g := &timeoutSyncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m, cp := rpoMount(t, g, GuestCap, GuestSyncCap)
	m.d.cfg.Journal = &slowReplay{d: 60 * time.Millisecond}
	rpoWrite(t, m, uSuper, "sb: needs recovery")
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	t0 := monoclock.Now()
	age(m, 16*time.Second)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatal(err)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("want one crash-consistent commit, got %d", len(cp.reqs))
	}
	if c := m.replays.cost(); c < 60*time.Millisecond || c > 10*time.Second {
		t.Fatalf("replay cost %s, want about 60 ms", c)
	}
	if w := m.fixed.within(t0, monoclock.Now()); w < 60*time.Millisecond {
		t.Fatalf("replay stage %s recorded, want at least 60 ms", w)
	}
	if !m.replays.lastCrash.Load() || m.pendingReplay() != m.replays.cost() {
		t.Fatal("the last commit was crash-consistent: its replay is the next save's expected cost")
	}
}

// The brake leaves out the replay time the oldest unsaved write waited
// through: 50 s unsaved, 45 s of them a journal replay, is not braked (the
// guest's writes cannot shorten a replay), where 50 s of upload is. The
// breach alert still goes by the whole age.
func TestRpoBrakeLeavesTheReplayOut(t *testing.T) {
	var mu sync.Mutex
	alerts := map[string][]string{}
	mount := func() *Mount {
		m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
		m.d.cfg.Alert = func(err error, tags map[string]string) {
			mu.Lock()
			alerts[tags["where"]] = append(alerts[tags["where"]], err.Error())
			mu.Unlock()
		}
		rpoWrite(t, m, 2*unitsPerBlock, "x")
		return m
	}
	now := time.Now()
	plain := mount()
	age(plain, 50*time.Second)
	plain.rpoCheck(now)
	if plain.bpRate.Load() == 0 {
		t.Fatal("50 s unsaved, no replay: want the brake")
	}

	m := mount()
	age(m, 50*time.Second)
	n := monoclock.Now()
	m.fixed.begin(n - int64(46*time.Second))
	m.fixed.end(n - int64(time.Second))
	m.rpoCheck(now)
	if r := m.bpRate.Load(); r != 0 {
		t.Fatalf("50 s unsaved, 45 s of it a replay: rate %d, want no brake", r)
	}
	// A replay in progress counts as it runs.
	m2 := mount()
	age(m2, 50*time.Second)
	m2.fixed.begin(monoclock.Now() - int64(40*time.Second))
	m2.rpoCheck(now)
	if r := m2.bpRate.Load(); r != 0 {
		t.Fatalf("a 40 s replay in progress: rate %d, want no brake", r)
	}
	// Past the target the breach is alerted whatever the replay.
	age(m, 70*time.Second)
	m.fixed.begin(monoclock.Now() - int64(65*time.Second))
	m.fixed.end(monoclock.Now())
	m.rpoCheck(now.Add(time.Second))
	mu.Lock()
	defer mu.Unlock()
	if len(alerts["vold.rpo_breach"]) == 0 {
		t.Fatalf("70 s unsaved: no breach alert (%v)", alerts)
	}
}

// After a crash-consistent save whose replay cost 40 s, a 10 s old write is
// already heading past three quarters of the target: the warning says so,
// and why.
func TestRpoAtRiskCountsTheNextReplay(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	var mu sync.Mutex
	var risk []string
	m.d.cfg.Alert = func(err error, tags map[string]string) {
		if tags["where"] == "vold.rpo_at_risk" {
			mu.Lock()
			risk = append(risk, err.Error())
			mu.Unlock()
		}
	}
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	age(m, 10*time.Second)
	m.rpoCheck(time.Now())
	if len(risk) != 0 {
		t.Fatalf("10 s unsaved, no replay: %v", risk)
	}
	m.replays.note(40 * time.Second)
	m.replays.lastCrash.Store(true)
	m.riskWarned.Store(false)
	m.rpoCheck(time.Now())
	mu.Lock()
	defer mu.Unlock()
	if len(risk) != 1 || !strings.Contains(risk[0], "journal replay") {
		t.Fatalf("want the at-risk warning naming the replay, got %v", risk)
	}
	if m.bpRate.Load() != 0 {
		t.Fatalf("the expected replay braked the writes: rate %d", m.bpRate.Load())
	}
}

func TestFixedStagesWithin(t *testing.T) {
	var f fixedStages
	f.begin(100)
	f.end(200)
	f.begin(300)
	f.end(350)
	f.begin(400)
	cases := []struct{ since, now, want int64 }{
		{0, 1000, 100 + 50 + 600},
		{150, 1000, 50 + 50 + 600},
		{360, 450, 50},
		{210, 290, 0},
	}
	for _, c := range cases {
		if got := f.within(c.since, c.now); got != time.Duration(c.want) {
			t.Fatalf("within(%d, %d) = %d, want %d", c.since, c.now, got, c.want)
		}
	}
	f.end(500)
	for i := 0; i < fixedRing; i++ {
		f.begin(int64(1000 + 10*i))
		f.end(int64(1005 + 10*i))
	}
	if got := f.within(0, 5000); got != time.Duration(5*fixedRing) {
		t.Fatalf("the ring keeps the last %d stages: %d, want %d", fixedRing, got, 5*fixedRing)
	}
}
