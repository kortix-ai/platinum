package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// hostSRSO points the host's SRSO state at a file holding state ("" = no file).
func hostSRSO(t *testing.T, state string) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "spec_rstack_overflow")
	if state != "" {
		if err := os.WriteFile(p, []byte(state+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	old := hostSRSOStatePath
	hostSRSOStatePath = p
	t.Cleanup(func() { hostSRSOStatePath = old })
}

func noteSRSO(t *testing.T, op, fallback, payload string) {
	t.Helper()
	noteSandboxGuestSRSO(op, fallback, json.RawMessage(payload))
	t.Cleanup(func() { forgetSandboxGuestSRSO(fallback) })
}

// Nothing asked, nothing added: a sandbox the control plane sent no guestSrso
// for cold-boots with its kernel's default, on any host.
func TestGuestSRSONotAskedAddsNothing(t *testing.T) {
	hostSRSO(t, "Mitigation: Safe RET")
	noteSRSO(t, "sandbox.create", "sbx_plain", `{"sandboxId":"sbx_plain","cpu":2}`)
	for _, v := range []string{`"off"`, `"true"`, `true`, `"Microcode"`, `""`} {
		noteSRSO(t, "sandbox.create", "sbx_other", `{"sandboxId":"sbx_other","guestSrso":`+v+`}`)
		if got := guestSRSOArgFor("sbx_other"); got != "" {
			t.Fatalf("guestSrso %s must add nothing, got %q", v, got)
		}
	}
	if got := guestSRSOArgFor("sbx_plain"); got != "" {
		t.Fatalf("no guestSrso: want no token, got %q", got)
	}
}

// Asked: the token on a host with the microcode (or not affected, where it is a
// no-op), never where it would leave the guest with no SRSO defence.
func TestGuestSRSOAskedNeedsTheMicrocode(t *testing.T) {
	noteSRSO(t, "sandbox.create", "sbx_a", `{"sandboxId":"sbx_a","guestSrso":"microcode"}`)
	for _, state := range []string{"Mitigation: Safe RET", "Mitigation: IBPB on VMEXIT only", "Not affected"} {
		hostSRSO(t, state)
		if got := guestSRSOArgFor("sbx_a"); got != " spec_rstack_overflow=microcode" {
			t.Fatalf("host %q: want the token, got %q", state, got)
		}
	}
	for _, state := range []string{"Vulnerable: Safe RET, no microcode", "Vulnerable: No microcode", "Vulnerable", ""} {
		hostSRSO(t, state)
		if got := guestSRSOArgFor("sbx_a"); got != "" {
			t.Fatalf("host %q: the token must not be added, got %q", state, got)
		}
	}
	if got := guestSRSOArgFor("sbx_b"); got != "" {
		t.Fatalf("another sandbox must not get sbx_a's mode, got %q", got)
	}
}

// The mode is the latest lifecycle command's: one without it forgets it, and so
// does a delete. A payload without a sandboxId uses the command's.
func TestGuestSRSOFollowsTheLatestCommand(t *testing.T) {
	hostSRSO(t, "Mitigation: Safe RET")
	noteSRSO(t, "sandbox.create", "sbx_c", `{"guestSrso":"microcode"}`)
	if guestSRSOArgFor("sbx_c") == "" {
		t.Fatal("a payload without sandboxId must be keyed by the command's sandbox")
	}
	noteSRSO(t, "sandbox.start", "sbx_c", `{"sandboxId":"sbx_c"}`)
	if got := guestSRSOArgFor("sbx_c"); got != "" {
		t.Fatalf("a later boot without guestSrso must forget it, got %q", got)
	}
	noteSRSO(t, "sandbox.start", "sbx_c", `{"sandboxId":"sbx_c","guestSrso":"microcode"}`)
	forgetSandboxGuestSRSO("sbx_c")
	if got := guestSRSOArgFor("sbx_c"); got != "" {
		t.Fatalf("a deleted sandbox must keep nothing, got %q", got)
	}
}

// Wired where it acts: every lifecycle command is noted at dispatch, a delete
// forgets, and the cold boot appends the sandbox's token to its command line,
// before the sysctls and an operator's PT_GUEST_CMDLINE_EXTRA (which still wins).
func TestGuestSRSOIsWiredIntoDispatchAndTheColdBoot(t *testing.T) {
	src := srcOf(t, "main.go")
	boot := funcBody(t, src, "func startVMAt(")
	at := strings.Index(boot, "netCmdline += guestSRSOArgFor(sandboxID)")
	if at < 0 || at > strings.Index(boot, "guestKernelCmdline(netCmdline, rateLimits)") {
		t.Fatal("startVMAt must append guestSRSOArgFor(sandboxID) to netCmdline before building the command line")
	}
	if !strings.Contains(src, "if vmLifecycleOps[c.Op] {\n\t\tnoteSandboxDiskLimits(c.Op, sbxLabel, c.Payload)") ||
		!strings.Contains(src, "noteSandboxGuestSRSO(c.Op, sbxLabel, c.Payload)") ||
		!strings.Contains(src, "defer forgetSandboxGuestSRSO(sbxLabel)") {
		t.Fatal("dispatch must note the guest SRSO mode on every lifecycle command and forget it on delete")
	}
	t.Setenv("PT_GUEST_CMDLINE_EXTRA", "spec_rstack_overflow=safe-ret")
	line := guestKernelCmdline("pt_ip=10.42.0.9 spec_rstack_overflow=microcode", vmRateLimitsFromEnv())
	if lastSRSOToken(line) != "spec_rstack_overflow=safe-ret" {
		t.Fatalf("an operator's PT_GUEST_CMDLINE_EXTRA must come last: %q", line)
	}
}

// A capture says what its guest booted with: read off the snapshot's own
// config.json (the last token is the kernel's), marked, and reported by the scan.
func TestSnapshotTemplateRecordsTheGuestSRSOMode(t *testing.T) {
	dir := t.TempDir()
	write := func(cmdline string) {
		b, _ := json.Marshal(map[string]any{"payload": map[string]any{"kernel": "/k", "cmdline": cmdline}})
		if err := os.WriteFile(filepath.Join(dir, "config.json"), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("console=ttyS0 init=/sbin/pt-init pt_ip=10.42.0.9 spec_rstack_overflow=microcode sysctl.vm.dirty_bytes=1")
	if !snapshotBootedSRSO(dir) {
		t.Fatal("a capture booted with the token must say so")
	}
	write("console=ttyS0 pt_ip=10.42.0.9 spec_rstack_overflow=microcode spec_rstack_overflow=safe-ret")
	if snapshotBootedSRSO(dir) {
		t.Fatal("the last token is the kernel's: safe-ret after microcode is Safe RET")
	}
	write("console=ttyS0 pt_ip=10.42.0.9")
	if snapshotBootedSRSO(dir) {
		t.Fatal("no token, no mode")
	}
	if snapshotBootedSRSO(filepath.Join(dir, "missing")) {
		t.Fatal("no config.json, no mode")
	}

	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	for _, name := range []string{"stateful-srso", "stateful-plain"} {
		d := filepath.Join(dataRoot, "snapshot-templates", name)
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, f := range []string{"meta.json", "config.json", "state.json", "memory-ranges", "rootfs-template.ext4"} {
			if err := os.WriteFile(filepath.Join(d, f), []byte("{}"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if name == "stateful-srso" {
			if err := markGuestSRSO(d); err != nil {
				t.Fatal(err)
			}
		}
	}
	got := map[string]string{}
	for _, e := range scanSnapshotTemplates() {
		got[e.Name] = e.GuestSRSO
	}
	if got["stateful-srso"] != "microcode" || got["stateful-plain"] != "" || len(got) != 2 {
		t.Fatalf("scan = %v, want stateful-srso marked microcode and stateful-plain unmarked", got)
	}
	b, _ := json.Marshal(snapshotTemplateEntry{Name: "stateful-plain"})
	if string(b) != `{"name":"stateful-plain"}` {
		t.Fatalf("an unmarked entry must marshal as an older agent's: %s", b)
	}
	// And the capture writes it: snapshotTemplate reads the mode, marks it before meta.json, and reports it.
	snap := funcBody(t, srcOf(t, "snapshot.go"), "func snapshotTemplate(")
	mark, meta := strings.Index(snap, "markGuestSRSO(snapDir)"), strings.Index(snap, `"meta.json"), mb`)
	if mark < 0 || meta < 0 || mark > meta || !strings.Contains(snap, `res["guestSrso"] = guestSRSO`) || !strings.Contains(snap, "meta.GuestSRSO = guestSRSO") {
		t.Fatal("snapshotTemplate must mark the mode before meta.json, write it into meta.json and return it")
	}
}
