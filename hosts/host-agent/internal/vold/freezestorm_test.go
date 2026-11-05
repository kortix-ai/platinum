//go:build linux

package vold

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

// timeoutSyncGuest is a guest writing faster than its device takes it: every
// sync runs out of time (the host's read deadline on the vsock), and every
// freeze would have to write all of that back with the guest's writers held.
type timeoutSyncGuest struct {
	fakeGuest
	syncs int
}

func (g *timeoutSyncGuest) Sync(context.Context, string, string) error {
	g.syncs++
	return fmt.Errorf("read unix @->vsock.sock: %w", os.ErrDeadlineExceeded)
}

// Prod 2026-11-04 03:49-03:58, main2: a pnpm install wrote to /, /home and
// /work at once faster than their devices took it. Every cadence commit's
// sync timed out; past MaxDeferMs vold froze anyway ("committed 30s late",
// then "freezing without it"), each freeze wrote back with every writer
// held and outran its 30 s deadline, its thaw queued behind it, and the next
// cycle froze again. The guest was frozen end to end for nine minutes.
//
// A cadence commit never freezes a guest whose sync timed out, however long
// it has been put off: it fails and retries, and a run of those saves the
// device crash-consistently, so the RPO stays bounded without the freeze.
// An explicit commit (the API's, a stop's final one) still freezes.
func TestCadenceNeverFreezesAGuestWhoseSyncTimedOut(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	rs := &replayStub{}
	m.d.cfg.Journal = rs
	g := &timeoutSyncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m.d.setGuest(g)
	m.caps.Store(&[]string{GuestCap, GuestSyncCap})
	m.st.Policy.SyncBudgetMs = 1
	m.st.Policy.MaxDeferMs = 200

	write := func(u int64, s string) {
		t.Helper()
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	write(uSuper, "sb: needs recovery")
	write(2*unitsPerBlock, "pnpm install")

	// Within MaxDeferMs: put off, as before.
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("first cadence: %v, want put off", err)
	}
	if g.freezes != 0 || len(cp.reqs) != 0 {
		t.Fatalf("put-off cadence: %d freezes, %d submits", g.freezes, len(cp.reqs))
	}
	// The put-off try counts toward the crash fallback, and the RPO alerts
	// say why nothing was saved.
	if m.noFreezeTries != 1 || m.noFreezeSince.IsZero() {
		t.Fatalf("put-off cadence: %d crash-fallback tries, want 1", m.noFreezeTries)
	}
	if s := m.lastErrText(); !strings.Contains(s, "put off: guest writing hard (sync timed out") {
		t.Fatalf("put-off cadence reads as %q", s)
	}

	// Past MaxDeferMs, with the sync still timing out: no freeze. The
	// commit fails (it retries) until the crash fallback's bound.
	for _, reason := range []string{"background", "flush", "retry"} {
		m.deferSince = time.Now().Add(-time.Minute) // put off well past MaxDeferMs
		_, err := m.runCommit(ctx, CommitOpts{Reason: reason})
		if err == nil || !strings.Contains(err.Error(), "own sync timed out") {
			t.Fatalf("%s commit past the deferral: err = %v, want the sync timeout", reason, err)
		}
	}
	if g.freezes != 0 {
		t.Fatalf("froze a guest whose sync timed out %d times: every writer held while it writes back", g.freezes)
	}
	if len(cp.reqs) != 0 {
		t.Fatalf("%d commits before the crash fallback's bound", len(cp.reqs))
	}

	// Past the bound: saved crash-consistently, still without a freeze.
	m.noFreezeSince = m.noFreezeSince.Add(-CrashFallbackAfter)
	for m.noFreezeTries < crashFallbackTries {
		m.noFreezeTries++
	}
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("crash-consistent save of a hard writer: %v", err)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent || g.freezes != 0 {
		t.Fatalf("want one crash-consistent commit and no freeze: %d submits, %d freezes", len(cp.reqs), g.freezes)
	}

	// An explicit commit still asks for the freeze it needs.
	write(3*unitsPerBlock, "more")
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil {
		t.Fatalf("explicit commit: %v", err)
	}
	if g.freezes != 1 {
		t.Fatalf("explicit commit: %d freezes, want 1", g.freezes)
	}
}
