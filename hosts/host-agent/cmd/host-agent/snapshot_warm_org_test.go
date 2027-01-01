package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// Warm capture per org: the control plane decides by the snapshot's org and
// says so on each command (sandbox.snapshot warmCapture, sandbox.clone
// warmRestore). A command that carries its answer is followed whatever the
// flag says; one without it (a control plane that predates the fields)
// follows the flag. Nothing runs unless the builder address is claimed: the
// flag or the heartbeat's snapshotWarmCaptureAny.

func warmBool(v bool) *bool { return &v }

// awaitWarmRun waits for snapDir's capture, if one was started, to finish.
func awaitWarmRun(t *testing.T, snapDir string) {
	t.Helper()
	warmMu.Lock()
	r := warmRuns[snapDir]
	warmMu.Unlock()
	if r == nil {
		return
	}
	select {
	case <-r.done:
	case <-time.After(5 * time.Second):
		t.Fatal("the capture never finished")
	}
}

func TestWarmCaptureFollowsTheSnapshotOrgsAnswer(t *testing.T) {
	for _, c := range []struct {
		name      string
		flag, any bool
		want      *bool
		captured  bool
	}{
		{"an org without the setting, the flag off", false, true, warmBool(false), false},
		{"an org with it on, the flag off", false, true, warmBool(true), true},
		{"an org with it off, the flag on", true, true, warmBool(false), false},
		{"an org without an override, the flag on", true, true, warmBool(true), true},
		{"a control plane without the field, the flag off", false, true, nil, false},
		{"a control plane without the field, the flag on", true, false, nil, true},
		// The command says yes, but this host has not heard of any org with it: its builder address is not claimed.
		{"an org with it on, before the heartbeat says so", false, false, warmBool(true), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newWarmRig(t)
			snapshotWarmCapture.Store(c.flag)
			snapshotWarmCaptureAny.Store(c.any)
			startWarmCapture(r.src, r.snap, 0, c.want)
			awaitWarmRun(t, r.snapDir)
			got := exists(filepath.Join(r.snapDir, warmDirName, warmDurableName))
			if got != c.captured {
				t.Fatalf("captured=%v, want %v (steps %q)", got, c.captured, r.steps())
			}
			if !c.captured && r.steps() != "" {
				t.Fatalf("a snapshot that is not captured booted a builder: %s", r.steps())
			}
		})
	}
}

func TestWarmCaptureRechecksTheOrgsAnswerWithTheSlot(t *testing.T) {
	r := newWarmRig(t)
	// The flag is off and stays off: an org's capture runs on the any-org claim alone.
	snapshotWarmCapture.Store(false)
	snapshotWarmCaptureAny.Store(false)
	if _, err := runWarmCapture(t.Context(), r.snapDir, "/k/vmlinux", 0, warmBool(true)); !errors.Is(err, errWarmSkip) {
		t.Fatalf("a capture whose every org went off while it queued: %v", err)
	}
	if _, err := runWarmCapture(t.Context(), r.snapDir, "/k/vmlinux", 0, warmBool(false)); !errors.Is(err, errWarmSkip) {
		t.Fatalf("a capture its command said no to: %v", err)
	}
	if r.steps() != "" {
		t.Fatalf("a skipped capture booted: %s", r.steps())
	}
	snapshotWarmCaptureAny.Store(true)
	if _, err := runWarmCapture(t.Context(), r.snapDir, "/k/vmlinux", 0, warmBool(true)); err != nil {
		t.Fatalf("an org's capture with the flag off: %v", err)
	}
	if !exists(filepath.Join(r.snapDir, warmDirName)) {
		t.Fatal("no image")
	}
}

func TestWarmCloneFollowsTheSnapshotOrgsAnswer(t *testing.T) {
	r := newWarmRig(t)
	ip := encodeIP(warmBuilderIPIdx())
	r.publishWarm(warmMeta{V: warmMetaVersion, Cpu: 1, RamMb: 512, Kernel: "/k/vmlinux", GuestIP: ip,
		GuestMac: guestMAC(warmBuilderIPIdx()), FsFrozen: true})
	restored := 0
	warmRestoreFn = func(string, cloneImage, int, int, map[string]string, *egresspolicy.Wire) (string, error) {
		restored++
		return "10.42.9.9", nil
	}
	for _, c := range []struct {
		name      string
		flag, any bool
		want      *bool
		used      bool
		why       string
	}{
		{"an org without the setting, the flag off", false, true, warmBool(false), false, ""},
		{"an org with it off, the flag on", true, true, warmBool(false), false, ""},
		{"an org with it on, the flag off", false, true, warmBool(true), true, ""},
		{"a control plane without the field, the flag off", false, true, nil, false, ""},
		{"a control plane without the field, the flag on", true, false, nil, true, ""},
		{"an org with it on, before the heartbeat says so", false, false, warmBool(true), false, "not claimed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			snapshotWarmCapture.Store(c.flag)
			snapshotWarmCaptureAny.Store(c.any)
			before := restored
			_, used, why, err := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, c.want)
			if used != c.used || err != nil || (c.why == "" && !c.used && why != "") || !strings.Contains(why, c.why) {
				t.Fatalf("used=%v why=%q err=%v, want used=%v why~%q", used, why, err, c.used, c.why)
			}
			if got := restored - before; got != map[bool]int{true: 1, false: 0}[c.used] {
				t.Fatalf("%d warm restores", got)
			}
		})
	}
}

func TestWarmAnyOrgClaimsTheBuilderAddress(t *testing.T) {
	newWarmRig(t)
	idx := warmBuilderIPIdx()
	claimed := func() bool {
		ipMu.Lock()
		defer ipMu.Unlock()
		return templateIPClaims[idx]
	}
	off, on := false, true
	noteSnapshotWarmCapture(&off, &off)
	refreshTemplateIPClaims()
	if claimed() || warmCaptureOn() {
		t.Fatal("no org and no flag: the builder address must stay in the pool")
	}
	// One org has it, the flag stays off.
	noteSnapshotWarmCapture(&off, &on)
	if !claimed() || !warmCaptureOn() {
		t.Fatal("an org with warm capture: the builder address must be claimed from the heartbeat on")
	}
	refreshTemplateIPClaims()
	if !claimed() {
		t.Fatal("the claim refresh dropped the address while an org has warm capture")
	}
	// A control plane that predates the field: kept as it was.
	noteSnapshotWarmCapture(&off, nil)
	if !snapshotWarmCaptureAny.Load() {
		t.Fatal("an absent snapshotWarmCaptureAny turned it off")
	}
	noteSnapshotWarmCapture(&off, &off)
	refreshTemplateIPClaims()
	if claimed() || warmCaptureOn() {
		t.Fatal("the last org's setting went: the builder address must go back to the pool")
	}
}

func TestWarmOrgWiringInTheCommandHandlers(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	for _, want := range []string{
		"WarmCapture *bool `json:\"warmCapture,omitempty\"`",
		"startWarmCapture(p.SandboxID, p.SnapshotID, p.CopyRamMb, p.WarmCapture)",
		"WarmRestore *bool `json:\"warmRestore,omitempty\"`",
		"warmSnapshotCloneWithSnapshotHeld(p.SandboxID, p.SourceSandboxID, p.SnapshotID, p.KernelPath, p.RamMb, p.Egress, p.WarmRestore)",
		"SnapshotWarmCaptureAny *bool `json:\"snapshotWarmCaptureAny\"`",
		"noteSnapshotWarmCapture(resp.SnapshotWarmCapture, resp.SnapshotWarmCaptureAny)",
	} {
		if !strings.Contains(src, want) {
			t.Fatalf("main.go: %s is not wired", want)
		}
	}
}
