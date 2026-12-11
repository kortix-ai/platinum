package main

// The guest kernel's SRSO mode, chosen per boot by the control plane.
//
// On SRSO-affected AMD CPUs (Zen 3 and Zen 4; measured on the Zen 4c EPYC
// 8434P and 8534P of the EU general hosts) the guest kernel defends itself
// against SRSO ("Inception", CVE-2023-20569) with Safe RET: every return in
// the guest kernel goes through a thunk, and kernel entries untrain the return
// predictor. Each syscall, page fault and context switch pays it, and a
// sandbox's work is made of those: a shell spawning `head` and `sync`, a
// page-cache write, a fork.
//
// Measured 2026-12-11, read only on Prod and in bench-lab sandboxes:
//   - EU guest (node-7, EPYC 8534P): a 512 B read+write pair 882 ns, 1M pairs;
//     a us-east guest on a Ryzen 9950X3D (Zen 5, not affected, no thunk)
//     132 ns. A pure Python loop is 2.15x slower on the EPYC, so the clock and
//     core explain 284 ns of the 882.
//   - The same Ubuntu 6.8.0-88-generic kernel booted nested under QEMU/KVM on
//     an EPYC 8434P (2 vCPU; not Cloud Hypervisor), 2 rounds each: getppid
//     340 -> 86 ns, read+write pair 880 -> 298 ns (the 284 above), fork+exit
//     163 -> 79-112 us, 256 MiB of 8 KiB writes to tmpfs 164-214 -> 84-98 ms,
//     and the rootfs bench's `head -c 64K > f && sync` loop 2.87 -> 2.14-2.29
//     ms per file with spec_rstack_overflow=microcode.
//
// The control plane decides (apps/api hostCommandPolicy.ts withGuestSrso): an
// org's guestSrsoMicrocode override or flags.guest_srso_microcode, never for a
// browser (Chromium runs as an unprivileged guest user in front of root-only
// secrets, so a browser's guest keeps Safe RET). It sends `guestSrso:
// "microcode"` on the command that brings a VM up; noteSandboxGuestSRSO keeps
// that for the sandbox, and a command without it forgets it. When that VM
// cold-boots, startVMAt adds spec_rstack_overflow=microcode to its command
// line: the guest keeps the IBPB-extending microcode (an IBPB the kernel
// issues also flushes return predictions) and drops Safe RET; it reports
// "Vulnerable: Microcode, no safe RET".
//
// Only on a host whose own SRSO state is a mitigation ("Mitigation: ...",
// which in Linux 6.8 means affected AND the microcode present) or "Not
// affected" (the token is then a no-op). A host that reports "Vulnerable..."
// (no microcode, or its own mitigation off) adds nothing: without the
// microcode the token would leave the guest with no SRSO defence at all
// ("Vulnerable: No microcode"). The host's own mitigation is never touched:
// guests stay isolated from the host and, through KVM's IBPB between VMs,
// from each other.
//
// Only cold boots read it, like every token on the command line: a restore
// keeps the kernel its snapshot booted with. So an org's override reaches its
// cold boots and its own templates' captures; a restore of a platform template
// gets whatever that template was captured with (the global flag at its
// capture), and turning the option off re-captures nothing. A host restoring
// a capture taken with the token runs it whatever its own state (every Prod
// host has the microcode, 2026-12-11). A template captured from a guest
// booted with it says so (snapshotTemplate: the snapshot's own config.json
// command line, a guest-srso-microcode mark and meta.json guestSrso, the
// command's result and the heartbeat's snapshotTemplates entry), and every
// restore of it inherits the mode. The guest's /proc/cmdline shows it too
// (giga guest.srso_follows_cmdline).

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const guestSRSOToken = "spec_rstack_overflow=microcode"

// guestSRSOMarkFile marks a snapshot template captured from a guest booted
// with guestSRSOToken (scanSnapshotTemplates reports it).
const guestSRSOMarkFile = "guest-srso-microcode"

// hostSRSOStatePath is this host's own SRSO state (a test seam).
var hostSRSOStatePath = "/sys/devices/system/cpu/vulnerabilities/spec_rstack_overflow"

var (
	guestSRSOMu     sync.Mutex
	guestSRSOWanted = map[string]bool{} // sandbox id -> the control plane asked for microcode
	guestSRSOLogged sync.Map            // host states already logged as refusing
)

// noteSandboxGuestSRSO records (or forgets) the SRSO mode a lifecycle command
// carries, before the command runs. fallbackID is the command's sandbox_id,
// used when the payload names none.
func noteSandboxGuestSRSO(op, fallbackID string, payload json.RawMessage) {
	var p struct {
		SandboxID string `json:"sandboxId"`
		GuestSRSO string `json:"guestSrso"`
	}
	_ = json.Unmarshal(payload, &p)
	id := p.SandboxID
	if id == "" {
		id = fallbackID
	}
	if id == "" {
		return
	}
	guestSRSOMu.Lock()
	defer guestSRSOMu.Unlock()
	if p.GuestSRSO == "microcode" {
		guestSRSOWanted[id] = true
		return
	}
	delete(guestSRSOWanted, id)
}

// forgetSandboxGuestSRSO drops a sandbox's mode (delete, archive).
func forgetSandboxGuestSRSO(id string) {
	guestSRSOMu.Lock()
	delete(guestSRSOWanted, id)
	guestSRSOMu.Unlock()
}

// hostAllowsGuestSRSO: this host has the microcode (or is not affected).
func hostAllowsGuestSRSO() (bool, string) {
	b, err := os.ReadFile(hostSRSOStatePath)
	state := strings.TrimSpace(string(b))
	if err != nil {
		return false, "unreadable: " + err.Error()
	}
	return strings.HasPrefix(state, "Mitigation:") || state == "Not affected", state
}

// guestSRSOArgFor is " spec_rstack_overflow=microcode" for a cold boot of a
// sandbox the control plane asked it for, on a host that allows it; else "".
func guestSRSOArgFor(sandboxID string) string {
	guestSRSOMu.Lock()
	wanted := guestSRSOWanted[sandboxID]
	guestSRSOMu.Unlock()
	if !wanted {
		return ""
	}
	ok, state := hostAllowsGuestSRSO()
	if !ok {
		if _, seen := guestSRSOLogged.LoadOrStore(state, true); !seen {
			log.Printf("[host-agent] guest SRSO microcode asked, not added: this host's SRSO state is %q (guests keep their kernel's default)", state)
		}
		return ""
	}
	log.Printf("[host-agent] %s: cold boot with %s (host SRSO state %q)", sandboxID, guestSRSOToken, state)
	return " " + guestSRSOToken
}

// snapshotBootedSRSO reports whether a CH snapshot's VM booted with the token:
// its config.json's payload.cmdline, the command line CH restores it with.
func snapshotBootedSRSO(snapDir string) bool {
	b, err := os.ReadFile(filepath.Join(snapDir, "config.json"))
	if err != nil {
		return false
	}
	var cfg struct {
		Payload struct {
			Cmdline string `json:"cmdline"`
		} `json:"payload"`
	}
	if json.Unmarshal(b, &cfg) != nil {
		return false
	}
	// The last one is the kernel's: an operator's PT_GUEST_CMDLINE_EXTRA comes later.
	return lastSRSOToken(cfg.Payload.Cmdline) == guestSRSOToken
}

// lastSRSOToken is the last spec_rstack_overflow= on a command line (the one
// the kernel acts on), or "".
func lastSRSOToken(cmdline string) string {
	last := ""
	for _, f := range strings.Fields(cmdline) {
		if strings.HasPrefix(f, "spec_rstack_overflow=") {
			last = f
		}
	}
	return last
}

// markGuestSRSO writes the mark before meta.json makes the snapshot visible.
func markGuestSRSO(snapDir string) error {
	return os.WriteFile(filepath.Join(snapDir, guestSRSOMarkFile), []byte(guestSRSOToken+"\n"), 0o644)
}
