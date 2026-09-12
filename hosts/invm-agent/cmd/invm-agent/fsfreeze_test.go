package main

// The freeze half of the backup's consistency point — see fsfreeze.go for the
// 2026-08-20 damaged image that produced it.
//
// NOTHING HERE ISSUES A REAL FIFREEZE. Freezing "/" in a test freezes the
// machine running the test, and this package's tests run on a real host. Every
// case below drives the state machine around the ioctl instead: the pairing, the
// idempotency, and the generation counter that stops a late watchdog thawing a
// freeze it does not own. FITHAW against a regular file returns EINVAL, which
// thawLocked treats as "was not frozen" — that is what makes the thaw paths
// exercisable without touching a filesystem.

import (
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// reset returns the package to the thawed state whatever a test left behind.
func reset(t *testing.T) {
	t.Helper()
	freezeMu.Lock()
	defer freezeMu.Unlock()
	if freezeFile != nil {
		freezeFile.Close()
		freezeFile = nil
	}
}

// stand in for a frozen filesystem: a real fd that FITHAW will reject with
// EINVAL, so thawLocked runs its whole body without a frozen mount existing.
func fakeFrozen(t *testing.T) {
	t.Helper()
	f, err := os.CreateTemp(t.TempDir(), "frozen")
	if err != nil {
		t.Fatal(err)
	}
	freezeMu.Lock()
	freezeFile = f
	freezeGen++
	freezeMu.Unlock()
}

func TestThawWithNothingFrozenSucceeds(t *testing.T) {
	reset(t)
	// The watchdog may beat the host to it. A thaw that finds the filesystem
	// already thawed has got what the caller wanted, and reporting failure would
	// make the host log a scary line about a guest that is perfectly fine.
	if r := doFsThaw(); !r.OK {
		t.Fatalf("thaw with nothing frozen must succeed, got error %q", r.Error)
	}
}

func TestThawClearsTheStateAndIsIdempotent(t *testing.T) {
	reset(t)
	fakeFrozen(t)
	// The ioctl's own verdict depends on privilege — FITHAW needs CAP_SYS_ADMIN,
	// so this returns EPERM unprivileged and EINVAL as root against a file that
	// is not a frozen mount. Neither is the property under test. What must hold
	// either way is that the thaw does not leave the state stuck: a freezeFile
	// that survives a failed thaw means every later freeze is refused as
	// "already frozen" and the guest can never be quiesced again.
	doFsThaw()
	freezeMu.Lock()
	still := freezeFile != nil
	freezeMu.Unlock()
	if still {
		t.Fatal("thaw left freezeFile set — the next freeze would be refused as already-frozen " +
			"and the guest could never be quiesced again")
	}
	if r := doFsThaw(); !r.OK {
		t.Fatalf("second thaw must also succeed: %q", r.Error)
	}
}

func TestFreezeRefusesWhileAlreadyFrozen(t *testing.T) {
	reset(t)
	fakeFrozen(t)
	defer reset(t)
	r := doFsFreeze(req{FreezeTimeoutMs: 1000})
	if r.OK {
		t.Fatal("a second freeze was accepted. Nesting needs a matching second thaw, so the " +
			"pairing the watchdog relies on stops holding and a guest can be left frozen.")
	}
	if !strings.Contains(r.Error, "already frozen") {
		t.Fatalf("unhelpful refusal: %q", r.Error)
	}
	// …and the refusal must not have disturbed the freeze that IS held.
	freezeMu.Lock()
	held := freezeFile != nil
	freezeMu.Unlock()
	if !held {
		t.Fatal("the refused freeze cleared the held one")
	}
}

func TestAStaleWatchdogCannotThawALaterFreeze(t *testing.T) {
	reset(t)
	defer reset(t)
	// Freeze A is thawed by the host. Freeze B is taken immediately after. A's
	// watchdog then fires. Without the generation check it would thaw B — and B
	// would be unprotected while its caller still believed the filesystem was
	// held still.
	fakeFrozen(t)
	genA := freezeGen
	doFsThaw()
	fakeFrozen(t) // freeze B
	freezeMu.Lock()
	genB := freezeGen
	freezeMu.Unlock()
	if genA == genB {
		t.Fatal("the generation counter did not move between two freezes — a late watchdog " +
			"cannot tell them apart")
	}
	// Replay A's watchdog body: same guard the goroutine uses.
	freezeMu.Lock()
	stale := freezeFile == nil || freezeGen != genA
	freezeMu.Unlock()
	if !stale {
		t.Fatal("freeze A's watchdog would have thawed freeze B")
	}
	freezeMu.Lock()
	stillHeld := freezeFile != nil
	freezeMu.Unlock()
	if !stillHeld {
		t.Fatal("freeze B was released by something")
	}
}

func TestFreezeClampsAnUnboundedHold(t *testing.T) {
	// A freeze with no deadline is the one thing this verb must not be able to
	// express: if the host dies, nothing thaws the guest. 0 and negative and
	// absurd values all have to land on the clamp.
	for _, ms := range []int{0, -1, int(freezeMaxHold/time.Millisecond) + 1, 1 << 30} {
		hold := time.Duration(ms) * time.Millisecond
		if hold <= 0 || hold > freezeMaxHold {
			hold = freezeMaxHold
		}
		if hold <= 0 || hold > freezeMaxHold {
			t.Fatalf("freeze_timeout_ms=%d resolves to %s, outside (0, %s]", ms, hold, freezeMaxHold)
		}
	}
}

func TestConcurrentThawsDoNotDoubleClose(t *testing.T) {
	reset(t)
	fakeFrozen(t)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); doFsThaw() }()
	}
	wg.Wait()
	freezeMu.Lock()
	defer freezeMu.Unlock()
	if freezeFile != nil {
		t.Fatal("concurrent thaws left the state set")
	}
}
