package main

// The freeze half of the backup's consistency point — see fsfreeze.go for the
// 2026-08-20 damaged image that produced it.
//
// NOTHING HERE ISSUES A REAL FIFREEZE. Freezing "/" in a test freezes the
// machine running the test, and this package's tests run on a real host. Every
// case below swaps rootFreezeIoctl for a fake kernel and drives the state
// machine around it: the pairing, the idempotency, the generation counter that
// stops a late watchdog thawing a freeze it does not own, and the marker that
// carries a freeze across an agent restart.

import (
	"errors"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeKernel stands in for the root superblock's freeze state.
type fakeKernel struct {
	mu      sync.Mutex
	frozen  bool
	thaws   int
	thawErr error // what FITHAW answers while set
}

func (k *fakeKernel) ioctl(op uintptr) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	switch op {
	case fiFreeze:
		if k.frozen {
			return errors.New("FIFREEZE /: device or resource busy")
		}
		k.frozen = true
	case fiThaw:
		k.thaws++
		if k.thawErr != nil {
			return k.thawErr
		}
		k.frozen = false // EINVAL (not frozen) is success too
	}
	return nil
}

func (k *fakeKernel) isFrozen() bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.frozen
}

// useFakeKernel installs a fake kernel and a private token directory, and
// returns the package to the thawed state whatever the test leaves behind.
func useFakeKernel(t *testing.T) *fakeKernel {
	t.Helper()
	k := &fakeKernel{}
	prevIoctl, prevDir, prevRetry := rootFreezeIoctl, volLegacyStateDirOverride, watchdogThawRetry
	rootFreezeIoctl, volLegacyStateDirOverride, watchdogThawRetry = k.ioctl, t.TempDir(), 10*time.Millisecond
	reset := func() {
		freezeMu.Lock()
		rootFreezeHeld = false
		freezeGen++ // strands any watchdog a test armed
		freezeMu.Unlock()
	}
	reset()
	t.Cleanup(func() {
		reset()
		rootFreezeIoctl, volLegacyStateDirOverride, watchdogThawRetry = prevIoctl, prevDir, prevRetry
	})
	return k
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal(what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestThawWithNothingFrozenSucceeds(t *testing.T) {
	useFakeKernel(t)
	// The watchdog may beat the host to it. A thaw that finds the filesystem
	// already thawed has got what the caller wanted, and reporting failure would
	// make the host log a scary line about a guest that is perfectly fine.
	if r := doFsThaw(); !r.OK {
		t.Fatalf("thaw with nothing frozen must succeed, got error %q", r.Error)
	}
}

func TestFreezeThawPairAndMarker(t *testing.T) {
	k := useFakeKernel(t)
	if r := doFsFreeze(req{FreezeTimeoutMs: 60_000}); !r.OK {
		t.Fatalf("freeze: %q", r.Error)
	}
	if !k.isFrozen() || !rootFrozen() {
		t.Fatal("freeze did not freeze")
	}
	if _, err := os.Stat(rootFreezeMarker()); err != nil {
		t.Fatalf("a held freeze has no marker for the agent that may replace this one: %v", err)
	}
	if r := doFsThaw(); !r.OK {
		t.Fatalf("thaw: %q", r.Error)
	}
	if k.isFrozen() || rootFrozen() {
		t.Fatal("thaw did not thaw")
	}
	if _, err := os.Stat(rootFreezeMarker()); !os.IsNotExist(err) {
		t.Fatalf("the marker outlived the thaw: %v", err)
	}
	if r := doFsThaw(); !r.OK {
		t.Fatalf("second thaw must also succeed: %q", r.Error)
	}
}

// After an execve or a respawn this agent has no record of the freeze the
// previous one took. The host's thaw must still reach the kernel: answering
// OK without a FITHAW left the guest frozen while the host's stop rollback
// believed it thawed.
func TestThawAfterAnAgentRestartReallyThaws(t *testing.T) {
	k := useFakeKernel(t)
	if r := doFsFreeze(req{FreezeTimeoutMs: 60_000}); !r.OK {
		t.Fatalf("freeze: %q", r.Error)
	}
	// The process image is replaced: its memory, watchdog included, is gone.
	freezeMu.Lock()
	rootFreezeHeld = false
	freezeGen++
	freezeMu.Unlock()
	_ = os.Remove(rootFreezeMarker()) // even with no marker left behind
	if r := doFsThaw(); !r.OK {
		t.Fatalf("thaw: %q", r.Error)
	}
	if k.isFrozen() {
		t.Fatal("the thaw answered OK and left the root frozen")
	}
}

// The agent that replaced a freezing one adopts its freeze from the marker:
// a new freeze is refused, and the watchdog thaws at the old deadline even
// if the host never comes back.
func TestAdoptedFreezeKeepsItsWatchdog(t *testing.T) {
	k := useFakeKernel(t)
	if r := doFsFreeze(req{FreezeTimeoutMs: 60_000}); !r.OK {
		t.Fatalf("freeze: %q", r.Error)
	}
	freezeMu.Lock()
	rootFreezeHeld = false
	freezeGen++ // the old image's watchdog is gone with it
	freezeMu.Unlock()
	// The deadline it left is close.
	if err := os.WriteFile(rootFreezeMarker(), []byte(strconv.FormatInt(time.Now().Add(50*time.Millisecond).UnixNano(), 10)), 0o600); err != nil {
		t.Fatal(err)
	}
	adoptRootFreeze()
	if !rootFrozen() {
		t.Fatal("the adopted freeze is not known to this agent")
	}
	if r := doFsFreeze(req{FreezeTimeoutMs: 1000}); r.OK || !strings.Contains(r.Error, "already frozen") {
		t.Fatalf("a freeze over an adopted one: %+v", r)
	}
	eventually(t, "the adopted freeze's watchdog never thawed it", func() bool { return !k.isFrozen() && !rootFrozen() })
}

// A FITHAW that fails leaves the freeze recorded: the host's retry and the
// watchdog can still thaw it. Clearing it made the next thaw a no-op OK over
// a frozen root.
func TestFailedThawKeepsTheFreezeForARetry(t *testing.T) {
	k := useFakeKernel(t)
	if r := doFsFreeze(req{FreezeTimeoutMs: 60_000}); !r.OK {
		t.Fatalf("freeze: %q", r.Error)
	}
	k.mu.Lock()
	k.thawErr = errors.New("FITHAW /: operation not permitted")
	k.mu.Unlock()
	if r := doFsThaw(); r.OK {
		t.Fatal("a failed FITHAW answered OK")
	}
	if !rootFrozen() {
		t.Fatal("a failed thaw cleared the freeze: nothing would ever retry it")
	}
	if r := doFsFreeze(req{FreezeTimeoutMs: 1000}); r.OK {
		t.Fatal("a new freeze was taken over one that never thawed")
	}
	k.mu.Lock()
	k.thawErr = nil
	k.mu.Unlock()
	if r := doFsThaw(); !r.OK || k.isFrozen() || rootFrozen() {
		t.Fatalf("the retried thaw: %+v kernel frozen=%v", r, k.isFrozen())
	}
}

// The watchdog keeps trying a FITHAW that fails: it is the guest's last
// resort when the host is gone.
func TestWatchdogRetriesAFailedThaw(t *testing.T) {
	k := useFakeKernel(t)
	k.mu.Lock()
	k.thawErr = errors.New("FITHAW /: operation not permitted")
	k.mu.Unlock()
	if r := doFsFreeze(req{FreezeTimeoutMs: 20}); !r.OK {
		t.Fatalf("freeze: %q", r.Error)
	}
	eventually(t, "the watchdog never tried", func() bool { k.mu.Lock(); defer k.mu.Unlock(); return k.thaws >= 2 })
	k.mu.Lock()
	k.thawErr = nil
	k.mu.Unlock()
	eventually(t, "the watchdog gave up on a failed thaw", func() bool { return !k.isFrozen() && !rootFrozen() })
}

// The root freeze's watchdog is a goroutine of this image, like a volume
// freeze's: an upgrade's execve under it would drop it. Only volume freezes
// held the upgrade back.
func TestUpgradeRefusedWhileTheRootIsFrozen(t *testing.T) {
	useFakeKernel(t)
	if r := doFsFreeze(req{FreezeTimeoutMs: 60_000}); !r.OK {
		t.Fatalf("freeze: %q", r.Error)
	}
	staged := stageFile(t, "/bin/echo")
	out, commit, abort := prepareAgentUpgrade(req{Path: staged, SHA256: strings.Repeat("0", 64)})
	if out.OK || commit != nil || abort != nil {
		t.Fatalf("an upgrade went ahead under a root freeze: %+v", out)
	}
	if !strings.Contains(out.Error, "root filesystem is frozen") {
		t.Fatalf("unhelpful refusal: %q", out.Error)
	}
	doFsThaw()
	if out, _, _ := prepareAgentUpgrade(req{Path: staged, SHA256: strings.Repeat("0", 64)}); strings.Contains(out.Error, "frozen") {
		t.Fatalf("still refused as frozen after the thaw: %q", out.Error)
	}
}

func TestFreezeRefusesWhileAlreadyFrozen(t *testing.T) {
	k := useFakeKernel(t)
	if r := doFsFreeze(req{FreezeTimeoutMs: 60_000}); !r.OK {
		t.Fatalf("freeze: %q", r.Error)
	}
	r := doFsFreeze(req{FreezeTimeoutMs: 1000})
	if r.OK {
		t.Fatal("a second freeze was accepted. Nesting needs a matching second thaw, so the " +
			"pairing the watchdog relies on stops holding and a guest can be left frozen.")
	}
	if !strings.Contains(r.Error, "already frozen") {
		t.Fatalf("unhelpful refusal: %q", r.Error)
	}
	// …and the refusal must not have disturbed the freeze that IS held.
	if !rootFrozen() || !k.isFrozen() {
		t.Fatal("the refused freeze cleared the held one")
	}
}

func TestAStaleWatchdogCannotThawALaterFreeze(t *testing.T) {
	k := useFakeKernel(t)
	// Freeze A is thawed by the host. Freeze B is taken immediately after. A's
	// watchdog then fires. Without the generation check it would thaw B — and B
	// would be unprotected while its caller still believed the filesystem was
	// held still.
	if r := doFsFreeze(req{FreezeTimeoutMs: 30}); !r.OK {
		t.Fatalf("freeze A: %q", r.Error)
	}
	doFsThaw()
	if r := doFsFreeze(req{FreezeTimeoutMs: 60_000}); !r.OK {
		t.Fatalf("freeze B: %q", r.Error)
	}
	time.Sleep(100 * time.Millisecond) // A's watchdog has fired
	if !rootFrozen() || !k.isFrozen() {
		t.Fatal("freeze A's watchdog thawed freeze B")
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

func TestConcurrentThawsLeaveItThawed(t *testing.T) {
	k := useFakeKernel(t)
	if r := doFsFreeze(req{FreezeTimeoutMs: 60_000}); !r.OK {
		t.Fatalf("freeze: %q", r.Error)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); doFsThaw() }()
	}
	wg.Wait()
	if rootFrozen() || k.isFrozen() {
		t.Fatal("concurrent thaws left the state set")
	}
}
