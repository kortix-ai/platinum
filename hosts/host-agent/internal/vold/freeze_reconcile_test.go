//go:build linux

package vold

import (
	"context"
	"errors"
	"net"
	"os"
	"slices"
	"testing"
	"time"
)

// lateGuest models the in-VM agent's freeze: one at a time per serial, a
// second refused "already frozen", and a freeze whose answer the host stops
// waiting for still completes in the guest.
type lateGuest struct {
	fakeGuest
	frozen      bool
	lateFreezes int   // freezes that answer with a timeout and freeze anyway
	syncErr     error // what vol_sync answers
	lateThaws   int   // thaws whose answer times out (the guest never got to them)
	thaws       int
	syncs       int
	order       []string
	deadline    time.Duration // time left on the freeze's ctx, last freeze
	freezeCtx   error         // the freeze ctx's Err, last freeze
}

func (g *lateGuest) Freeze(ctx context.Context, _, _ string, _ time.Duration) error {
	g.freezes++
	g.order = append(g.order, "freeze")
	g.deadline = 0
	if dl, ok := ctx.Deadline(); ok {
		g.deadline = time.Until(dl)
	}
	g.freezeCtx = ctx.Err()
	if g.frozen {
		return errors.New("guest vol_freeze: freeze_failed already frozen")
	}
	g.frozen = true
	if g.lateFreezes > 0 {
		g.lateFreezes--
		return vsockTimeout()
	}
	return nil
}

func (g *lateGuest) Thaw(context.Context, string, string) error {
	g.thaws++
	g.order = append(g.order, "thaw")
	if g.lateThaws > 0 {
		g.lateThaws--
		return vsockTimeout()
	}
	g.frozen = false
	return nil
}

func (g *lateGuest) Sync(context.Context, string, string) error {
	g.syncs++
	return g.syncErr
}

func vsockTimeout() error {
	return &net.OpError{Op: "read", Net: "unix", Err: os.ErrDeadlineExceeded}
}

// A freeze that timed out on the host but completed in the guest is thawed
// before the commit gives up, so the guest's writers are not held until its
// watchdog and the retry is not refused "already frozen".
func TestTimedOutFreezeIsThawed(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	g := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}, lateFreezes: 1}
	m.d.cfg.Guest = g
	if err := m.writeAt(context.Background(), []byte("hard writer"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	e, _, err := m.freezeSwitch(context.Background(), CommitOpts{Reason: "background"})
	if err == nil || e != nil {
		t.Fatalf("timed-out freeze: epoch=%v err=%v, want a failed commit and no epoch", e, err)
	}
	if g.frozen {
		t.Fatal("the guest is left frozen after the freeze timed out")
	}
	e, _, err = m.freezeSwitch(context.Background(), CommitOpts{Reason: "background"})
	if err != nil || e == nil || g.frozen {
		t.Fatalf("retry: epoch=%v err=%v frozen=%v, want a frozen epoch and a thawed guest", e, err, g.frozen)
	}
}

// A guest that still holds a freeze of this volume (one the host gave up
// on) is thawed and frozen afresh rather than failing the commit.
func TestLeftoverFreezeIsThawedAndRetaken(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	g := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}, frozen: true}
	m.d.cfg.Guest = g
	if err := m.writeAt(context.Background(), []byte("x"), 9*UnitSize); err != nil {
		t.Fatal(err)
	}
	e, _, err := m.freezeSwitch(context.Background(), CommitOpts{Reason: "api"})
	if err != nil || e == nil || g.frozen || g.freezes != 2 {
		t.Fatalf("epoch=%v err=%v frozen=%v freezes=%d, want thaw then one more freeze", e, err, g.frozen, g.freezes)
	}
	// A pause the same way.
	m2 := newTestMount(t, 4*BlockSize)
	g2 := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}, frozen: true}
	if err := m2.writeAt(context.Background(), []byte("x"), 9*UnitSize); err != nil {
		t.Fatal(err)
	}
	thaw, frozen, err := m2.FreezeForPause(context.Background(), g2)
	if err != nil || !frozen || !g2.frozen {
		t.Fatalf("pause: frozen=%v err=%v guest frozen=%v", frozen, err, g2.frozen)
	}
	thaw(true)
	// A pause whose freeze times out takes no epoch and leaves nothing frozen.
	m3 := newTestMount(t, 4*BlockSize)
	g3 := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}, lateFreezes: 1}
	thaw, frozen, err = m3.FreezeForPause(context.Background(), g3)
	thaw(true)
	if err != nil || frozen || g3.frozen || len(m3.ls.Load().frozen) != 0 {
		t.Fatalf("timed-out pause: frozen=%v err=%v guest frozen=%v", frozen, err, g3.frozen)
	}
}

// A guest sync that runs out of time is a guest writing faster than its
// device takes it: a cadence commit is put off instead of freezing behind
// that backlog, even without a sync budget (a data volume). Past MaxDeferMs
// it still does not freeze (prod 2026-11-04: those freezes held every writer
// for nine minutes): it fails, and a run of failures saves crash-
// consistently (TestCadenceNeverFreezesAGuestWhoseSyncTimedOut). An
// explicit commit still freezes.
func TestSyncTimeoutPutsOffCadenceCommit(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	g := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}, syncErr: vsockTimeout()}
	m.d.cfg.Guest = g
	if err := m.writeAt(context.Background(), []byte("still writing"), 9*UnitSize); err != nil {
		t.Fatal(err)
	}
	e, _, err := m.freezeSwitch(context.Background(), CommitOpts{Reason: "background"})
	if err != nil || e != nil || g.freezes != 0 {
		t.Fatalf("cadence after a sync timeout: epoch=%v err=%v freezes=%d, want put off", e, err, g.freezes)
	}
	m.deferSince = time.Now().Add(-time.Minute)
	if e, _, err = m.freezeSwitch(context.Background(), CommitOpts{Reason: "background"}); err == nil || e != nil || g.freezes != 0 {
		t.Fatalf("cadence past MaxDeferMs: epoch=%v err=%v freezes=%d, want failed without a freeze", e, err, g.freezes)
	}
	if err := m.writeAt(context.Background(), []byte("more"), 9*UnitSize); err != nil {
		t.Fatal(err)
	}
	if e, _, err = m.freezeSwitch(context.Background(), CommitOpts{Reason: "api"}); err != nil || e == nil || g.freezes != 1 {
		t.Fatalf("explicit commit: epoch=%v err=%v freezes=%d, want frozen", e, err, g.freezes)
	}
	// Any other sync failure still freezes without it.
	m2 := newTestMount(t, 4*BlockSize)
	g2 := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}, syncErr: errors.New("guest vol_sync: not_mounted")}
	m2.d.cfg.Guest = g2
	if err := m2.writeAt(context.Background(), []byte("x"), 9*UnitSize); err != nil {
		t.Fatal(err)
	}
	if e, _, err := m2.freezeSwitch(context.Background(), CommitOpts{Reason: "background"}); err != nil || e == nil || g2.freezes != 1 {
		t.Fatalf("sync refused: epoch=%v err=%v freezes=%d, want frozen", e, err, g2.freezes)
	}
}

// A drive sync must hold what the guest wrote up to now (syncsGuest), so a
// guest sync that timed out can neither put it off nor save it crash-
// consistently. It does not freeze either (that would hold every writer of
// /home the way it held main2's, prod 2026-11-04): it fails with
// guest_writing_hard, which the volume sync treats as a stall and retries.
// A drive sync whose guest sync answered freezes as before.
func TestSyncTimeoutFailsDriveSyncWithoutAFreeze(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	g := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}, syncErr: vsockTimeout()}
	m.d.cfg.Guest = g
	if err := m.writeAt(context.Background(), []byte("drive sync"), 9*UnitSize); err != nil {
		t.Fatal(err)
	}
	e, _, err := m.freezeSwitch(context.Background(), CommitOpts{Reason: "sync"})
	var ce *CodedError
	if e != nil || g.freezes != 0 || !errors.As(err, &ce) || ce.Code != ErrCodeGuestWritingHard || !ce.Retryable {
		t.Fatalf("drive sync after a sync timeout: epoch=%v err=%v freezes=%d, want guest_writing_hard and no freeze", e, err, g.freezes)
	}
	if m.activeClean(true) {
		t.Fatal("the drive sync's data left the active epoch")
	}
	g.syncErr = nil
	if e, _, err = m.freezeSwitch(context.Background(), CommitOpts{Reason: "sync"}); err != nil || e == nil || g.freezes != 1 {
		t.Fatalf("drive sync once the guest syncs again: epoch=%v err=%v freezes=%d, want frozen", e, err, g.freezes)
	}
}

// A replica's freeze is the host's FIFREEZE: hostFreezer bounds it and thaws
// a late one itself, and a FITHAW behind a stuck FIFREEZE never returns. No
// thaw follows a failed replica freeze.
func TestReplicaFailedFreezeIsNotThawed(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.st.SandboxID = ReplicaOwnerPrefix + "node"
	g := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}, lateFreezes: 1}
	if err := m.freezeGuest(context.Background(), g, CommitFreezeHold); err == nil {
		t.Fatal("want the freeze's error")
	}
	if g.thaws != 0 {
		t.Fatalf("thaws=%d, want none for a replica", g.thaws)
	}
}

// A thaw after a timed-out freeze that does not answer either may still be
// queued in the guest, where it would end the next freeze mid-switch. The
// next freeze is only sent once a thaw has answered; until then none is.
func TestUnansweredThawGatesNextFreeze(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	g := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}, lateFreezes: 1, lateThaws: 2}
	ctx := context.Background()
	if err := m.freezeGuest(ctx, g, CommitFreezeHold); err == nil {
		t.Fatal("first freeze: want its timeout")
	}
	// The next attempt's thaw does not answer either: no freeze is sent.
	if err := m.freezeGuest(ctx, g, CommitFreezeHold); err == nil || g.freezes != 1 {
		t.Fatalf("second attempt: err=%v freezes=%d, want refused without a freeze", err, g.freezes)
	}
	// This one's thaw answers: then, and only then, the freeze goes out.
	g.order = nil
	if err := m.freezeGuest(ctx, g, CommitFreezeHold); err != nil {
		t.Fatalf("third attempt: %v", err)
	}
	if len(g.order) != 2 || g.order[0] != "thaw" || g.order[1] != "freeze" {
		t.Fatalf("calls=%v, want a thaw answered before the freeze", g.order)
	}
	// Confirmed: the one after goes straight to its freeze.
	_ = g.Thaw(ctx, "", "")
	g.order = nil
	if err := m.freezeGuest(ctx, g, CommitFreezeHold); err != nil || len(g.order) != 1 {
		t.Fatalf("after a confirmed thaw: err=%v calls=%v", err, g.order)
	}
}

// A pause freeze stays inside the stop's budget for it: the guest's answer
// is bounded by PauseFreezeTimeout, and a caller that has given up gets no
// freeze at all.
func TestPauseFreezeBoundedByCaller(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	g := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}}
	thaw, frozen, err := m.FreezeForPause(context.Background(), g)
	if err != nil || !frozen {
		t.Fatalf("pause: frozen=%v err=%v", frozen, err)
	}
	thaw(true)
	if g.deadline <= 0 || g.deadline > PauseFreezeTimeout {
		t.Fatalf("pause freeze deadline %s, want within %s", g.deadline, PauseFreezeTimeout)
	}
	// A caller gone by the time freezeMu is had: nothing is frozen.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	m2 := newTestMount(t, 4*BlockSize)
	g2 := &lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}}
	thaw, frozen, _ = m2.FreezeForPause(ctx, g2)
	thaw(true)
	if frozen || g2.freezes != 0 {
		t.Fatalf("cancelled pause: frozen=%v freezes=%d, want no freeze", frozen, g2.freezes)
	}
	// A leftover freeze is thawed, but not frozen again for a caller gone.
	m3 := newTestMount(t, 4*BlockSize)
	ctx3, cancel3 := context.WithCancel(context.Background())
	g3 := &cancelOnFreeze{lateGuest: lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}, frozen: true}, cancel: cancel3}
	thaw, frozen, _ = m3.FreezeForPause(ctx3, g3)
	thaw(true)
	if frozen || g3.freezes != 1 || g3.frozen {
		t.Fatalf("pause given up mid-freeze: frozen=%v freezes=%d guest frozen=%v, want one freeze, thawed", frozen, g3.freezes, g3.frozen)
	}
}

// cancelOnFreeze is a caller that gives up while its freeze is in the guest.
type cancelOnFreeze struct {
	lateGuest
	cancel func()
}

func (g *cancelOnFreeze) Freeze(ctx context.Context, sb, serial string, hold time.Duration) error {
	defer g.cancel()
	return g.lateGuest.Freeze(ctx, sb, serial, hold)
}

// writebackGuest is a guest with the refreeze op whose freezes may outlast
// the host's wait: FIFREEZE behind a sustained writer's write-back. A freeze
// it answers late still freezes, and a refreeze keeps the freeze the volume
// holds under its id (one queued behind a late freeze answers once it
// lands); a freeze under another id, or none, is refused "already frozen".
type writebackGuest struct {
	lateGuest
	refreezes int
	heldID    string
	ids       []string
	mute      bool // the agent answers nothing, not even its caps
}

func (g *writebackGuest) Freeze(ctx context.Context, sb, serial string, hold time.Duration) error {
	wasFrozen := g.frozen
	err := g.lateGuest.Freeze(ctx, sb, serial, hold)
	if !wasFrozen {
		g.heldID = ""
	}
	return err
}

func (g *writebackGuest) Caps(context.Context, string) ([]string, error) {
	if g.mute {
		return nil, vsockTimeout()
	}
	return g.caps, nil
}

func (g *writebackGuest) Refreeze(ctx context.Context, _, _ string, _ time.Duration, id string) error {
	g.refreezes++
	g.order = append(g.order, "refreeze")
	g.ids = append(g.ids, id)
	g.freezeCtx = ctx.Err()
	if g.frozen && (id == "" || g.heldID != id) {
		return errors.New("guest vol_freeze: freeze_failed already frozen")
	}
	g.frozen, g.heldID = true, id
	if g.lateFreezes > 0 {
		g.lateFreezes--
		return vsockTimeout()
	}
	return nil
}

func newWritebackMount(t *testing.T, late int) (*Mount, *writebackGuest) {
	t.Helper()
	m := newTestMount(t, 4*BlockSize)
	g := &writebackGuest{lateGuest: lateGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, "vol1.refreeze"}}, lateFreezes: late}}
	m.d.cfg.Guest = g
	if err := m.writeAt(context.Background(), []byte("sustained writer"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	return m, g
}

// A freeze slowed past the host's wait by the guest's write-back is not
// thrown away: the commit waits for it (one refreeze, queued behind it in
// the guest) and takes its epoch, and the guest is thawed once, after the
// switch. Before, the late freeze was thawed and the commit failed, so a
// sustained writer's every commit froze, wrote back, timed out and retried.
func TestSlowFreezeUnderWritebackIsWaitedFor(t *testing.T) {
	m, g := newWritebackMount(t, 1)
	e, _, err := m.freezeSwitch(context.Background(), CommitOpts{Reason: "api"})
	if err != nil || e == nil {
		t.Fatalf("slow freeze: epoch=%v err=%v, want the epoch taken with the late freeze", e, err)
	}
	if g.frozen || g.thaws != 1 || g.refreezes != 2 || g.freezes != 0 {
		t.Fatalf("frozen=%v thaws=%d refreezes=%d freezes=%d calls=%v, want refreeze, refreeze, one thaw after the switch",
			g.frozen, g.thaws, g.refreezes, g.freezes, g.order)
	}
	if g.ids[0] == "" || g.ids[0] != g.ids[1] {
		t.Fatalf("refreeze ids %q, want the late freeze's own id named again", g.ids)
	}
	// A freeze the guest holds from anything but this call (a pause, an
	// earlier commit, another vold process) is not kept: a thaw sent to end
	// it may still be queued in the guest, and would end it mid-switch. It
	// is thawed and frozen afresh, as for a guest without the refreeze op.
	m2, g2 := newWritebackMount(t, 0)
	g2.frozen, g2.heldID = true, "pause"
	if e, _, err := m2.freezeSwitch(context.Background(), CommitOpts{Reason: "background"}); err != nil || e == nil {
		t.Fatalf("leftover freeze: epoch=%v err=%v", e, err)
	}
	if want := []string{"refreeze", "thaw", "freeze", "thaw"}; !slices.Equal(g2.order, want) || g2.frozen {
		t.Fatalf("leftover freeze: frozen=%v calls=%v, want %v", g2.frozen, g2.order, want)
	}
	// Each call tags its freezes afresh: the next commit's refreeze does not
	// name the previous one's.
	g.order, g.ids = nil, nil
	g.frozen, g.heldID = true, "stale"
	if err := m.writeAt(context.Background(), []byte("more"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	if e, _, err := m.freezeSwitch(context.Background(), CommitOpts{Reason: "background"}); err != nil || e == nil {
		t.Fatalf("second commit: epoch=%v err=%v", e, err)
	}
	if want := []string{"refreeze", "thaw", "freeze", "thaw"}; !slices.Equal(g.order, want) {
		t.Fatalf("second commit: calls=%v ids=%q, want %v", g.order, g.ids, want)
	}
}

// thawWaitGuest records how long each thaw is given and answers none of them.
type thawWaitGuest struct {
	*writebackGuest
	waits []time.Duration
}

func (g *thawWaitGuest) Thaw(ctx context.Context, sb, serial string) error {
	if dl, ok := ctx.Deadline(); ok {
		g.waits = append(g.waits, time.Until(dl))
	}
	g.writebackGuest.thaws++
	g.writebackGuest.order = append(g.writebackGuest.order, "thaw")
	return vsockTimeout()
}

// The thaws a freeze sends on its own account are bounded by the caller's
// deadline: a pause's gate thaw does not wait GuestFreezeTimeout past the
// stop that asked for it, and a freeze the caller has no time left for is
// not sent, so there is nothing to thaw after it.
func TestFreezeThawsKeepToTheCallersDeadline(t *testing.T) {
	m, wg := newWritebackMount(t, 0)
	g := &thawWaitGuest{writebackGuest: wg}
	m.d.cfg.Guest = g
	m.thawUnconfirmed = true
	_, frozen, err := m.FreezeForPause(context.Background(), g)
	if err != nil || frozen {
		t.Fatalf("pause: frozen=%v err=%v, want no epoch", frozen, err)
	}
	if len(g.waits) != 1 || g.waits[0] > PauseFreezeTimeout || wg.freezes+wg.refreezes != 0 {
		t.Fatalf("thaw waits %v, freezes %d, refreezes %d: want one thaw within the pause's %s and no freeze",
			g.waits, wg.freezes, wg.refreezes, PauseFreezeTimeout)
	}
	if !m.thawUnconfirmed {
		t.Fatal("a thaw cut short must stay unconfirmed")
	}
	// A caller already gone: no freeze, no thaw.
	m2, g2 := newWritebackMount(t, 0)
	if !m2.hasCap(context.Background(), g2) {
		t.Fatal("caps")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := m2.freezeGuest(ctx, g2, CommitFreezeHold); err == nil || len(g2.order) != 0 {
		t.Fatalf("err=%v calls=%v, want the caller's error and nothing sent", err, g2.order)
	}
	// A thaw after a freeze sent just before the deadline still gets its floor.
	m3, wg3 := newWritebackMount(t, 1)
	g3 := &thawWaitGuest{writebackGuest: wg3}
	if !m3.hasCap(context.Background(), wg3) {
		t.Fatal("caps")
	}
	wg3.mute = true
	ctx3, cancel3 := context.WithTimeout(context.Background(), time.Second)
	defer cancel3()
	_ = m3.freezeGuest(ctx3, g3, CommitFreezeHold)
	if len(g3.waits) != 1 || g3.waits[0] < thawTimeout-time.Second || g3.waits[0] > thawTimeout {
		t.Fatalf("thaw waits %v, want the %s floor", g3.waits, thawTimeout)
	}
}

// The wait is bounded: a refreeze that times out as well fails the commit
// and the guest is thawed, as before. A caller that has gone is not waited
// for at all.
func TestSlowFreezeWaitIsBounded(t *testing.T) {
	m, g := newWritebackMount(t, 2)
	e, _, err := m.freezeSwitch(context.Background(), CommitOpts{Reason: "api"})
	if err == nil || e != nil {
		t.Fatalf("epoch=%v err=%v, want a failed commit", e, err)
	}
	if g.frozen || g.refreezes != 2 || g.thaws != 1 {
		t.Fatalf("frozen=%v refreezes=%d thaws=%d, want two refreezes then a thaw", g.frozen, g.refreezes, g.thaws)
	}
	m2, g2 := newWritebackMount(t, 1)
	ctx, cancel := context.WithCancel(context.Background())
	g3 := &cancelOnRefreeze{writebackGuest: g2, cancel: cancel}
	if !m2.hasCap(ctx, g3) {
		t.Fatal("caps")
	}
	if err := m2.freezeGuest(ctx, g3, CommitFreezeHold); err == nil {
		t.Fatal("want the timeout")
	}
	if g2.refreezes != 1 || g2.frozen {
		t.Fatalf("caller gone: refreezes=%d frozen=%v, want no second refreeze and a thaw", g2.refreezes, g2.frozen)
	}
}

type cancelOnRefreeze struct {
	*writebackGuest
	cancel func()
}

func (g *cancelOnRefreeze) Refreeze(ctx context.Context, sb, serial string, hold time.Duration, id string) error {
	defer g.cancel()
	return g.writebackGuest.Refreeze(ctx, sb, serial, hold, id)
}

// A freeze that timed out with the agent not answering at all (a stalled
// guest, not write-back) is not waited for a second time: the commit thaws
// at once, as before the refreeze, instead of holding freezeMu and commitMu
// for another GuestFreezeTimeout.
func TestSlowFreezeNotWaitedForAStalledAgent(t *testing.T) {
	m, g := newWritebackMount(t, 1)
	ctx := context.Background()
	if !m.hasCap(ctx, g) {
		t.Fatal("caps")
	}
	g.mute = true
	if err := m.freezeGuest(ctx, g, CommitFreezeHold); err == nil {
		t.Fatal("want the freeze's timeout")
	}
	if g.refreezes != 1 || g.thaws != 1 || g.frozen {
		t.Fatalf("refreezes=%d thaws=%d frozen=%v calls=%v, want no second refreeze and a thaw", g.refreezes, g.thaws, g.frozen, g.order)
	}
}

// The thaw that ends a commit's freeze (or a pause's) may time out and still
// be queued in the guest, which keeps the freeze meanwhile. The next commit's
// refreeze would keep that freeze and answer at once, and the queued thaw
// would then end it while that commit switches its epoch. A thaw that
// answers comes first.
func TestTimedOutThawAfterSwitchGatesRefreeze(t *testing.T) {
	m, g := newWritebackMount(t, 0)
	g.lateThaws = 1
	ctx := context.Background()
	if e, _, err := m.freezeSwitch(ctx, CommitOpts{Reason: "api"}); err != nil || e == nil {
		t.Fatalf("first commit: epoch=%v err=%v", e, err)
	}
	if !g.frozen {
		t.Fatal("the fake guest should still hold the freeze its late thaw left")
	}
	if err := m.writeAt(ctx, []byte("next"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	g.order = nil
	if e, _, err := m.freezeSwitch(ctx, CommitOpts{Reason: "background"}); err != nil || e == nil {
		t.Fatalf("second commit: epoch=%v err=%v", e, err)
	}
	if len(g.order) != 3 || g.order[0] != "thaw" || g.order[1] != "refreeze" || g.order[2] != "thaw" {
		t.Fatalf("calls=%v, want a thaw answered before the refreeze", g.order)
	}
	// A pause's thaw the same way.
	m2, g2 := newWritebackMount(t, 0)
	g2.lateThaws = 1
	thaw, frozen, err := m2.FreezeForPause(ctx, g2)
	if err != nil || !frozen {
		t.Fatalf("pause: frozen=%v err=%v", frozen, err)
	}
	thaw(true)
	g2.order = nil
	if err := m2.freezeGuest(ctx, g2, CommitFreezeHold); err != nil {
		t.Fatal(err)
	}
	if len(g2.order) != 2 || g2.order[0] != "thaw" || g2.order[1] != "refreeze" {
		t.Fatalf("after a pause's late thaw: calls=%v, want thaw then refreeze", g2.order)
	}
}
