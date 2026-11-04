package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	newSHA  = "1111111111111111111111111111111111111111111111111111111111111111"
	oldSHA  = "2222222222222222222222222222222222222222222222222222222222222222"
	newVer  = "1793800000-abcdef123456"
	oldVer  = "1793000000-0123456789ab"
	agentAt = "/usr/local/bin/invm-agent"
)

func TestAgentOrderAndDecisionNeverDowngrade(t *testing.T) {
	if agentOrder("1793800000-abcdef123456") != 1793800000 || agentOrder("dev") != 0 || agentOrder("") != 0 || agentOrder("x-y") != 0 {
		t.Fatal("agentOrder")
	}
	cases := []struct {
		hostV, hostS, guestV, guestS string
		want                         bool
	}{
		{newVer, newSHA, oldVer, oldSHA, true},  // older stamped guest
		{newVer, newSHA, "dev", oldSHA, true},   // unstamped guest (main2's): older than any stamped build
		{newVer, newSHA, "", oldSHA, true},      // an agent that does not report a version
		{newVer, newSHA, newVer, newSHA, false}, // the same build
		{oldVer, oldSHA, newVer, newSHA, false}, // a host behind in a roll: never a downgrade
		{newVer, newSHA, newVer, oldSHA, false}, // same version, other bytes: not newer
		{"dev", newSHA, oldVer, oldSHA, false},  // an unstamped host never pushes
	}
	for _, c := range cases {
		if got, why := guestAgentDecision(c.hostV, c.hostS, c.guestV, c.guestS); got != c.want {
			t.Fatalf("decision(%+v) = %v (%s), want %v", c, got, why, c.want)
		}
	}
}

// fakeAgentGuest models one guest's agent across a swap.
type fakeAgentGuest struct {
	mu        sync.Mutex
	running   guestAgentInfo // the image answering now
	answers   bool
	pings     bool
	swapErr   error
	afterSwap guestAgentInfo // what answers after a successful swap
	scripts   []string
	swapsTo   []string
}

func stubGuestAgent(t *testing.T, g *fakeAgentGuest) *[]string {
	t.Helper()
	alerts := &[]string{}
	pb, pp, pping, psh, psw, pst, pal := hostAgentBuild, guestAgentProbe, guestAgentPing, guestAgentShell, guestAgentSwap, guestAgentSwapTo, guestAgentAlert
	ph, pr := guestAgentHealthWait, guestAgentRetryAfter
	guestAgentHealthWait, guestAgentRetryAfter = 300*time.Millisecond, time.Hour
	hostAgentBuild = func() (string, string, error) { return newVer, newSHA, nil }
	guestAgentProbe = func(context.Context, string) (guestAgentInfo, error) {
		g.mu.Lock()
		defer g.mu.Unlock()
		if !g.answers {
			return guestAgentInfo{}, errors.New("dial: i/o timeout")
		}
		return g.running, nil
	}
	guestAgentPing = func(context.Context, string) bool { g.mu.Lock(); defer g.mu.Unlock(); return g.answers && g.pings }
	guestAgentShell = func(_ string, script string) (string, error) {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.scripts = append(g.scripts, script)
		if strings.Contains(script, "readlink /proc/") {
			return agentAt + " " + oldSHA + "\n", nil
		}
		return "", nil
	}
	guestAgentSwap = func(context.Context, string) error {
		g.mu.Lock()
		defer g.mu.Unlock()
		if g.swapErr != nil {
			return g.swapErr
		}
		g.running = g.afterSwap
		return nil
	}
	guestAgentSwapTo = func(_ context.Context, _ string, path, sha string) error {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.swapsTo = append(g.swapsTo, path+"@"+sha)
		g.running = guestAgentInfo{ok: true, version: oldVer, sha: sha, pid: 1}
		g.pings = true
		return nil
	}
	guestAgentAlert = func(_ string, what string, _ error) { *alerts = append(*alerts, what) }
	t.Cleanup(func() {
		hostAgentBuild, guestAgentProbe, guestAgentPing, guestAgentShell, guestAgentSwap, guestAgentSwapTo, guestAgentAlert = pb, pp, pping, psh, psw, pst, pal
		guestAgentHealthWait, guestAgentRetryAfter = ph, pr
	})
	return alerts
}

func oldGuest() *fakeAgentGuest {
	return &fakeAgentGuest{answers: true, pings: true, running: guestAgentInfo{ok: true, version: "dev", sha: oldSHA, pid: 1},
		afterSwap: guestAgentInfo{ok: true, version: newVer, sha: newSHA, pid: 1}}
}

func forgetAgentBox(t *testing.T, id string) {
	t.Cleanup(func() {
		guestAgentAttempts.Delete(id)
		guestAgentStops.Delete(id)
		platformAgentUpgradeLocks.Delete(id)
	})
}

func TestAnOlderGuestAgentIsUpgradedKeepingThePreviousForRollback(t *testing.T) {
	const id = "sbx_agent_up"
	forgetAgentBox(t, id)
	g := oldGuest()
	alerts := stubGuestAgent(t, g)
	got := keepGuestAgentCurrent(context.Background(), id)
	if !strings.HasPrefix(got, "upgraded dev → "+newVer) {
		t.Fatalf("got %q", got)
	}
	if len(g.scripts) != 1 || !strings.Contains(g.scripts[0], `"$p.prev"`) {
		t.Fatalf("the previous agent was not kept first: %v", g.scripts)
	}
	if len(*alerts) != 0 {
		t.Fatalf("alerts %v", *alerts)
	}
}

func TestTheSameOrANewerGuestAgentIsLeftAlone(t *testing.T) {
	const id = "sbx_agent_same"
	forgetAgentBox(t, id)
	g := oldGuest()
	g.running = guestAgentInfo{ok: true, version: newVer, sha: newSHA}
	stubGuestAgent(t, g)
	if got := keepGuestAgentCurrent(context.Background(), id); got != "skipped: current" {
		t.Fatalf("got %q", got)
	}
	g.running = guestAgentInfo{ok: true, version: "1799999999-ffffffffffff", sha: oldSHA}
	if got := keepGuestAgentCurrent(context.Background(), id); !strings.Contains(got, "never a downgrade") {
		t.Fatalf("got %q", got)
	}
	if len(g.scripts) != 0 {
		t.Fatal("touched a guest it should leave")
	}
}

func TestANewAgentThatFailsItsHealthCheckIsRolledBack(t *testing.T) {
	const id = "sbx_agent_unhealthy"
	forgetAgentBox(t, id)
	g := oldGuest()
	g.afterSwap = guestAgentInfo{ok: true, version: newVer, sha: newSHA}
	alerts := stubGuestAgent(t, g)
	// The new image answers agent_info but never a ping: unhealthy.
	g.pings = false
	got := keepGuestAgentCurrent(context.Background(), id)
	if !strings.HasPrefix(got, "rolled back: failed; swapped back to the previous agent") {
		t.Fatalf("got %q", got)
	}
	if len(g.swapsTo) != 1 || g.swapsTo[0] != agentAt+".prev@"+oldSHA {
		t.Fatalf("swap back = %v", g.swapsTo)
	}
	if len(*alerts) != 1 {
		t.Fatalf("alerts %v", *alerts)
	}
	// Not tried again soon.
	if got := keepGuestAgentCurrent(context.Background(), id); got != "skipped: a recent try failed" {
		t.Fatalf("retry: %q", got)
	}
}

func TestAFailedSwapWithTheOldAgentStillRunningRestoresItsFile(t *testing.T) {
	const id = "sbx_agent_swapfail"
	forgetAgentBox(t, id)
	g := oldGuest()
	g.swapErr = errors.New("guest did not come back on the new agent")
	alerts := stubGuestAgent(t, g)
	got := keepGuestAgentCurrent(context.Background(), id)
	if !strings.Contains(got, "the old agent still runs and its file is restored") {
		t.Fatalf("got %q", got)
	}
	if last := g.scripts[len(g.scripts)-1]; !strings.Contains(last, agentAt+".prev") || !strings.Contains(last, "mv -f") {
		t.Fatalf("restore script %q", last)
	}
	if len(*alerts) != 1 {
		t.Fatal("no alert")
	}
}

func TestNoUpdateDuringAStopABusyGuestOrAnotherBox(t *testing.T) {
	const id = "sbx_agent_busy"
	forgetAgentBox(t, id)
	g := oldGuest()
	stubGuestAgent(t, g)
	done := noteStopForAgentUpdate(id)
	if got := keepGuestAgentCurrent(context.Background(), id); got != "skipped: a stop is going on" {
		t.Fatalf("stop: %q", got)
	}
	done()
	g.swapErr = errGuestBusy
	if got := keepGuestAgentCurrent(context.Background(), id); got != "skipped: the guest is busy (a later pass)" {
		t.Fatalf("busy: %q", got)
	}
	if _, tried := guestAgentAttempts.Load(id); tried {
		t.Fatal("a busy guest counted as a failed try")
	}
	g.swapErr = nil
	guestAgentHostMu.Lock()
	got := keepGuestAgentCurrent(context.Background(), id)
	guestAgentHostMu.Unlock()
	if got != "skipped: another box is being updated" {
		t.Fatalf("one at a time: %q", got)
	}
}

func TestAnAgentThatPredatesAgentInfoIsLeftToAPlatformBoot(t *testing.T) {
	const id = "sbx_agent_ancient"
	forgetAgentBox(t, id)
	g := oldGuest()
	g.running = guestAgentInfo{ok: false}
	stubGuestAgent(t, g)
	if got := keepGuestAgentCurrent(context.Background(), id); !strings.Contains(got, "predates agent_info") {
		t.Fatalf("got %q", got)
	}
	if len(g.scripts) != 0 {
		t.Fatal("touched it")
	}
}

func TestOffMeansOff(t *testing.T) {
	t.Setenv("PT_GUEST_AGENT_CURRENT", "0")
	if got := keepGuestAgentCurrent(context.Background(), "sbx_agent_off"); got != "skipped: off" {
		t.Fatalf("got %q", got)
	}
}

// With real binaries: PT_OLD_AGENT_BIN is an invm-agent built from before
// #1973 (unstamped, as every fleet build was), PT_NEW_AGENT_BIN one built
// with build-host-binaries.sh's stamp. The old one answers --version "dev",
// the new one its stamp, and the decision upgrades the old to the new and
// never the reverse.
func TestRealOldAndNewAgentBinariesOrder(t *testing.T) {
	oldBin, newBin := os.Getenv("PT_OLD_AGENT_BIN"), os.Getenv("PT_NEW_AGENT_BIN")
	if oldBin == "" || newBin == "" {
		t.Skip("set PT_OLD_AGENT_BIN and PT_NEW_AGENT_BIN")
	}
	ver := func(bin string) string {
		out, err := exec.Command(bin, "--version").Output()
		if err != nil {
			t.Fatalf("%s --version: %v", bin, err)
		}
		return strings.TrimSpace(string(out))
	}
	ov, nv := ver(oldBin), ver(newBin)
	t.Logf("old agent --version=%q new agent --version=%q", ov, nv)
	if agentOrder(nv) == 0 {
		t.Fatalf("the new build is unstamped: %q", nv)
	}
	if do, why := guestAgentDecision(nv, newSHA, ov, oldSHA); !do {
		t.Fatalf("old → new refused: %s", why)
	}
	if do, _ := guestAgentDecision(ov, oldSHA, nv, newSHA); do {
		t.Fatal("new → old allowed")
	}
}
