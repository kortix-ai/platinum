package main

import (
	"fmt"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// The rule text and its verification are unit tested in internal/l2iso. What is
// tested here is the glue: the environment it reads, verify-first, the
// fail-closed read-back, and the wiring into the capability gate.

// guestInputTableJSON is `nft -j list table inet platinum_filter` holding
// pt_guest_in exactly as GuestInputRuleset(g) leaves it.
func guestInputTableJSON(g l2iso.GuestInput, prio int) string {
	rules := l2iso.GuestInputRules(g)
	tag := l2iso.GuestInputTag(rules)
	var b strings.Builder
	b.WriteString(`{"nftables":[{"table":{"family":"inet","name":"platinum_filter"}},`)
	fmt.Fprintf(&b, `{"chain":{"family":"inet","name":"pt_guest_in","table":"platinum_filter","type":"filter","hook":"input","prio":%d}}`, prio)
	for i, r := range rules {
		verdict := `{"accept":null}`
		if i == len(rules)-1 {
			verdict = `{"counter":"c_guest_in"}`
			if strings.HasSuffix(r, " drop") {
				verdict += `,{"drop":null}`
			}
		}
		fmt.Fprintf(&b, `,{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","comment":%q,"expr":[%s]}}`, tag, verdict)
	}
	b.WriteString(`]}`)
	return b.String()
}

func clearGuestInputEnv(t *testing.T) {
	t.Setenv("PT_GUEST_INPUT", "")
	t.Setenv("PT_GUEST_HOST_TCP_PORTS", "")
	t.Setenv("PT_TCP_PORT_RANGE", "")
}

func TestGuestInputConfigUsesTheAgentsOwnPorts(t *testing.T) {
	clearGuestInputEnv(t)
	g, skipped := guestInputConfig()
	if g.ProxyPort != proxyPort || g.CellS3Port != cellS3Port {
		t.Fatalf("ports not wired from the agent: %+v", g)
	}
	if g.Mode != l2iso.ModeEnforce {
		t.Fatalf("unset PT_GUEST_INPUT must enforce, got %s", g.Mode)
	}
	if len(g.ExtraTCP) != 0 || len(skipped) != 0 {
		t.Fatalf("no operator ports by default: %+v %v", g, skipped)
	}
	if strings.Join(g.EdgeTCP, ",") != "80,443,20000-29999" {
		t.Fatalf("edge surface %v", g.EdgeTCP)
	}
}

func TestGuestInputConfigReadsTheOperatorSettings(t *testing.T) {
	clearGuestInputEnv(t)
	t.Setenv("PT_GUEST_INPUT", "audit")
	t.Setenv("PT_GUEST_HOST_TCP_PORTS", "7470, 5000,22;reboot")
	t.Setenv("PT_TCP_PORT_RANGE", "30000-30999")
	g, skipped := guestInputConfig()
	if g.Mode != l2iso.ModeAudit {
		t.Fatalf("mode %s", g.Mode)
	}
	if strings.Join(g.ExtraTCP, ",") != "5000,7470" {
		t.Fatalf("extra %v", g.ExtraTCP)
	}
	if len(skipped) != 1 || skipped[0] != "22;reboot" {
		t.Fatalf("skipped %v", skipped)
	}
	if strings.Join(g.EdgeTCP, ",") != "80,443,30000-30999" {
		t.Fatalf("edge %v", g.EdgeTCP)
	}

	t.Setenv("PT_GUEST_INPUT", "off")
	t.Setenv("PT_TCP_PORT_RANGE", "lots")
	g, skipped = guestInputConfig()
	if g.Mode != l2iso.ModeEnforce {
		t.Fatalf("an unknown mode must enforce, got %s", g.Mode)
	}
	if strings.Join(g.EdgeTCP, ",") != "80,443,20000-29999" {
		t.Fatalf("a bad range falls back to the default, got %v", g.EdgeTCP)
	}
	if strings.Join(skipped, "|") != "PT_GUEST_INPUT=off|22;reboot|PT_TCP_PORT_RANGE=lots" {
		t.Fatalf("skipped %v", skipped)
	}
}

func TestEnsureGuestInputInstallsOnAFreshHost(t *testing.T) {
	clearGuestInputEnv(t)
	r := newRecorder()
	r.install(t)
	g, _ := guestInputConfig()
	r.tables["inet platinum_filter"] = preIP6FilterJSON
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		r.tables["inet platinum_filter"] = guestInputTableJSON(g, l2iso.GuestInputPriority)
		return nil, nil
	}
	if err := ensureGuestInput(); err != nil {
		t.Fatalf("fresh host: %v", err)
	}
	if len(r.scripts) != 1 || r.scripts[0] != l2iso.GuestInputRuleset(g) {
		t.Fatalf("want exactly the guest input ruleset applied once, got %q", r.scripts)
	}
	if s := guestInputSnapshot(); s.Mode != "enforce" || s.Error != "" || s.Tag == "" {
		t.Fatalf("status %+v", s)
	}
}

// Verify-first: this runs every 30s on every host forever.
func TestEnsureGuestInputSteadyStateIsReadOnly(t *testing.T) {
	clearGuestInputEnv(t)
	r := newRecorder()
	r.install(t)
	g, _ := guestInputConfig()
	r.tables["inet platinum_filter"] = guestInputTableJSON(g, l2iso.GuestInputPriority)
	if err := ensureGuestInput(); err != nil {
		t.Fatalf("healthy host: %v", err)
	}
	if len(r.scripts) != 0 || len(r.cmds) != 0 {
		t.Fatalf("healthy host must not write: scripts=%q cmds=%q", r.scripts, r.cmds)
	}
}

// Changing the operator port list re-applies the whole chain in one transaction.
func TestEnsureGuestInputFollowsTheOperatorPortList(t *testing.T) {
	clearGuestInputEnv(t)
	r := newRecorder()
	r.install(t)
	g, _ := guestInputConfig()
	r.tables["inet platinum_filter"] = guestInputTableJSON(g, l2iso.GuestInputPriority)
	t.Setenv("PT_GUEST_HOST_TCP_PORTS", "7470")
	want, _ := guestInputConfig()
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		r.tables["inet platinum_filter"] = guestInputTableJSON(want, l2iso.GuestInputPriority)
		return nil, nil
	}
	if err := ensureGuestInput(); err != nil {
		t.Fatal(err)
	}
	if len(r.scripts) != 1 || !strings.Contains(r.scripts[0], "tcp dport 7470 accept") {
		t.Fatalf("scripts %q", r.scripts)
	}
}

// Fail closed: never trust the apply's exit code.
func TestEnsureGuestInputFailsWhenReadbackLacksTheChain(t *testing.T) {
	clearGuestInputEnv(t)
	r := newRecorder()
	r.install(t)
	r.tables["inet platinum_filter"] = preIP6FilterJSON
	if err := ensureGuestInput(); err == nil {
		t.Fatal("an apply that did not land must fail the gate")
	}
	if s := guestInputSnapshot(); s.Error == "" {
		t.Fatalf("the failure must reach the heartbeat: %+v", s)
	}
}

func TestEnsureGuestInputRecreatesADriftedChain(t *testing.T) {
	clearGuestInputEnv(t)
	r := newRecorder()
	r.install(t)
	g, _ := guestInputConfig()
	r.tables["inet platinum_filter"] = guestInputTableJSON(g, 0)
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		r.tables["inet platinum_filter"] = guestInputTableJSON(g, l2iso.GuestInputPriority)
		return nil, nil
	}
	if err := ensureGuestInput(); err != nil {
		t.Fatal(err)
	}
	if len(r.cmds) != 1 || r.cmds[0] != "delete chain inet platinum_filter pt_guest_in" {
		t.Fatalf("cmds %q", r.cmds)
	}
	if len(r.scripts) != 1 {
		t.Fatalf("scripts %q", r.scripts)
	}
}

// The chain gates schedulability, next to the cross-tenant drops.
func TestCapabilityGateInstallsGuestInput(t *testing.T) {
	src := srcOf(t, "capabilities.go")
	fn := src[strings.Index(src, "func verifyRuntimeCapabilities("):]
	fn = fn[:strings.Index(fn, "\n}\n")]
	iso := strings.Index(fn, "ensureL2Isolation()")
	gin := strings.Index(fn, "ensureGuestInput()")
	if iso < 0 || gin < 0 || gin < iso {
		t.Fatal("verifyRuntimeCapabilities must call ensureGuestInput after ensureL2Isolation")
	}
	if !strings.Contains(fn[gin:], "return fmt.Errorf(\"guest-to-host isolation") {
		t.Fatal("a guest input failure must fail the gate")
	}
	if !strings.Contains(srcOf(t, "main.go"), `body["guestInput"] = guestInputSnapshot()`) {
		t.Fatal("heartbeat must carry the guest input status")
	}
	if netPolicyVersion < 3 {
		t.Fatalf("netPolicyV must advertise the guest input contract (>= 3), got %d", netPolicyVersion)
	}
}
