package main

// The duplicate-guest-IP guard could not see a RESUMED VM.
//
// reserveIPsFromLiveCH exists because usedIPs lives in memory: a host-agent
// restart starts with an empty pool, so before recovery it re-reserves every
// address a live hypervisor is already using, read from /proc. Its docblock
// stated the premise plainly — "if a hypervisor is alive, its --cmdline still
// carries the pt_ip it booted with".
//
// That is only true of a COLD BOOT. `--cmdline` is the GUEST KERNEL command
// line; a VM restored from a snapshot never gets one, because its kernel is
// already running inside the restored memory image. So every resumed VM was
// invisible to the scan — and on this fleet resume is the common path.
//
// MEASURED on prod 2026-08-17, right after a host roll:
//
//	host    live CH procs   IPs the scan reserved
//	.121         42                  36
//	.124         40                  36
//	.125          6                   1
//
// and read straight off .125's /proc: 5 hypervisors alive, 2 carrying pt_ip, 3
// with no --cmdline at all. It then logged "reserved 1 in-use guest IP(s)" — a
// number that reads exactly like success. A guard that reports what it found
// and never what it missed.
//
// WHY IT IS THE DUPLICATE-IP BUG, not a cosmetic gap: this scan also populates
// liveHeldIP, the ONLY thing stopping reserveIPsFromStoppedSnaps from recording
// a stopped owner for an address a live VM sits on. Miss a resumed VM and the
// chain completes: stoppedIPOwner gains a claim on a live address,
// reclaimGuestIP takes its "held FOR me" branch, finds holder == "" because
// recovery could not rebuild that VM either, and hands out an address already
// in use. Two VMs, one address — DNS resolves, TCP dies, the user reads it as
// "no internet", and the control plane's healer resolves it by STOPPING a live
// customer sandbox. 2026-08-04 (10.42.1.2) and 2026-08-11 (10.42.1.188), both
// "after a host roll". The tell is in the log: .125 ignored ZERO stale claims
// on live addresses, because it knew of only one live address to ignore them
// against.
//
// Run this file on its own (CI: go test -run).

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// argv builds a NUL-separated /proc cmdline the way the scan reads one.
func argv(parts ...string) []string { return parts }

func TestAResumedHypervisorIsIdentifiedByItsApiSocket(t *testing.T) {
	// The one identifier a restored VM still carries: --api-socket is a HOST
	// path CH was launched with, not anything handed to the guest, so it
	// survives a resume exactly as it survives a cold boot.
	got := chSandboxIDFromArgv(argv(
		"/usr/local/bin/cloud-hypervisor",
		"--api-socket", "/var/platinum/data/vms/sbx_01KY6DGQJP8NND92WDACBTQBHK/api.sock",
	))
	if got != "sbx_01KY6DGQJP8NND92WDACBTQBHK" {
		t.Fatalf("sandbox id = %q, want sbx_01KY6DGQJP8NND92WDACBTQBHK — a resumed VM cannot be "+
			"identified and its address stays allocatable", got)
	}
}

func TestAMalformedOrAbsentApiSocketYieldsNothingRatherThanGarbage(t *testing.T) {
	// A wrong sandbox id would read some OTHER box's stop-meta and reserve the
	// WRONG address — worse than reserving none, because it leaves the real one
	// free while looking like it worked.
	for _, a := range [][]string{
		argv("/usr/local/bin/cloud-hypervisor", "--api-socket"),         // flag with no value
		argv("/usr/local/bin/cloud-hypervisor"),                         // no flag at all
		argv("/usr/local/bin/cloud-hypervisor", "--api-socket", "sock"), // no directory
		argv("/usr/local/bin/cloud-hypervisor", "--api-socket", ""),     // empty
	} {
		if got := chSandboxIDFromArgv(a); got != "" {
			t.Fatalf("argv %v produced sandbox id %q; a bad id reserves the WRONG address", a, got)
		}
	}
}

func TestTheAddressComesFromTheSAMEFileTheResumeUsed(t *testing.T) {
	// pause.go's resume does `reclaimGuestIP(sandboxID, meta.IP)` — it reclaims
	// the stop-meta address verbatim rather than allocating a new one. So this
	// file IS the resumed VM's live address, which is the whole reason the
	// fallback is trustworthy and not a guess.
	root := t.TempDir()
	writeStopMeta(t, root, "sbx_resumed", "10.42.1.60")
	if got := ipFromStopMeta(filepath.Join(root, "vms", "sbx_resumed")); got != "10.42.1.60" {
		t.Fatalf("ipFromStopMeta = %q, want 10.42.1.60", got)
	}
}

func TestAnUnreadableOrEmptyStopMetaResolvesToNothing(t *testing.T) {
	// Must not invent an address. "" routes the caller to the loud unresolved
	// branch, which is the honest outcome.
	if got := ipFromStopMeta(t.TempDir()); got != "" {
		t.Fatalf("missing stop-meta produced %q", got)
	}

	bad := t.TempDir()
	if err := os.MkdirAll(filepath.Join(bad, "stop-snap"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bad, "stop-snap", "stop-meta.json"), []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := ipFromStopMeta(bad); got != "" {
		t.Fatalf("corrupt stop-meta produced %q", got)
	}

	empty := t.TempDir()
	writeStopMeta(t, empty, "sbx_noip", "")
	if got := ipFromStopMeta(filepath.Join(empty, "vms", "sbx_noip")); got != "" {
		t.Fatalf("stop-meta with no ip produced %q", got)
	}
}

// ── source contract ─────────────────────────────────────────────────────────
//
// Every test above calls the helpers directly, so all of them pass even if
// reserveIPsFromLiveCH never uses them — which is precisely the shape of the
// bug being fixed (#667's e2fsck existed and went uncalled). Assert the wiring.

func liveCHSource(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	src := code.String()
	i := strings.Index(src, "func reserveIPsFromLiveCH()")
	if i < 0 {
		t.Fatal("reserveIPsFromLiveCH is gone")
	}
	end := strings.Index(src[i:], "\nfunc chSandboxIDFromArgv")
	if end < 0 {
		t.Fatal("could not bound reserveIPsFromLiveCH")
	}
	return src[i : i+end]
}

func TestSourceGuardTheScanActuallyFallsBackForResumedVMs(t *testing.T) {
	src := liveCHSource(t)
	if !strings.Contains(src, "chSandboxIDFromArgv(fields)") || !strings.Contains(src, "ipFromStopMeta(") {
		t.Fatal("reserveIPsFromLiveCH no longer resolves a resumed VM's address from its vmdir — every " +
			"resumed VM is invisible again and its address is allocatable while it runs")
	}
}

func TestSourceGuardAnUnresolvedLiveHypervisorIsLOUD(t *testing.T) {
	// The original defect was not only the miss, it was that the miss was
	// SILENT: "reserved 1 in-use guest IP(s)" while five hypervisors ran. A
	// live VM whose address we cannot determine is the exact precondition for a
	// duplicate, so it must escape the host, not just the loop.
	src := liveCHSource(t)
	if !strings.Contains(src, "unresolved++") {
		t.Fatal("nothing counts live hypervisors whose address could not be resolved")
	}
	if !strings.Contains(src, `"ip-reserve-unresolved"`) || !strings.Contains(src, "captureErr(") {
		t.Fatal("an unresolved live hypervisor no longer alerts — the pool may hand its address to a " +
			"second VM and the only warning would be a log line on one host")
	}
}

func TestSourceGuardTheScanStillPopulatesLiveHeldIP(t *testing.T) {
	// liveHeldIP is why this matters: it is the ONLY thing that stops
	// reserveIPsFromStoppedSnaps recording a stopped owner for a live address.
	// Reserving without it re-opens the 2026-08-11 duplicate even with the
	// fallback in place.
	src := liveCHSource(t)
	if !strings.Contains(src, "liveHeldIP[oct] = struct{}{}") {
		t.Fatal("the scan no longer records liveHeldIP — reserveIPsFromStoppedSnaps will hand a stopped " +
			"sandbox ownership of an address a live VM is running on")
	}
}
