//go:build linux

package vold

import (
	"context"
	"errors"
	"net"
	"os"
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
	thaws       int
	syncs       int
}

func (g *lateGuest) Freeze(context.Context, string, string, time.Duration) error {
	g.freezes++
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
// that backlog, even without a sync budget (a data volume), and only up to
// MaxDeferMs. An explicit commit still freezes.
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
	if e, _, err = m.freezeSwitch(context.Background(), CommitOpts{Reason: "background"}); err != nil || e == nil || g.freezes != 1 {
		t.Fatalf("cadence past MaxDeferMs: epoch=%v err=%v freezes=%d, want committed", e, err, g.freezes)
	}
	if err := m.writeAt(context.Background(), []byte("more"), 9*UnitSize); err != nil {
		t.Fatal(err)
	}
	if e, _, err = m.freezeSwitch(context.Background(), CommitOpts{Reason: "api"}); err != nil || e == nil || g.freezes != 2 {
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
