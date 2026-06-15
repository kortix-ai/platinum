// Package bootwatch holds the OS-independent decision logic for the host-agent
// boot-readiness watchdog, split out so it can be unit-tested on any platform.
// (The host-agent main package is Linux-only — it references syscall.Stat_t
// fields like Atim that don't exist on darwin — so its tests can't run on a
// dev laptop. This package has no such dependency.)
//
// The watchdog reaps a sandbox whose guest never becomes reachable after boot
// — the signature of a corrupt rootfs that kernel-panics at init (e.g. the user
// deleted /bin, /sbin/dnah-init, or the dynamic loader). See the call site in
// main.go's startVM for the full rationale.
package bootwatch

import (
	"strconv"
	"time"
)

// Mode is the watchdog policy, parsed from PT_BOOT_WATCHDOG.
type Mode int

const (
	ModeMark Mode = iota // detect + log, never kill (conservative default)
	ModeKill             // detect + kill the VM + publish failed-start
	ModeOff              // disabled entirely
)

// ParseMode maps the PT_BOOT_WATCHDOG env value to a Mode. Anything other than
// "off"/"kill" (including "" and "mark") is the safe log-only default.
func ParseMode(env string) Mode {
	switch env {
	case "off":
		return ModeOff
	case "kill":
		return ModeKill
	default:
		return ModeMark
	}
}

// Action is what the watchdog loop should do for one probe iteration.
type Action int

const (
	ActWait     Action = iota // keep probing — boot still in progress
	ActHandoff                // guest answered → stop watching, hand to heartbeat
	ActStop                   // VM untracked (stopped/deleted/CH-exited) → stop watching
	ActReapKill               // grace exceeded in kill mode → kill VM + publish failed-start
	ActReapMark               // grace exceeded in mark mode → log only
)

// Tick decides the action for one probe iteration. Pure: no I/O, no clock.
//
//	tracked — is the VM still in the host's vms map? (false ⇒ intentionally
//	          stopped/deleted, or already reaped by watchCHExit on a clean exit)
//	alive   — did the in-VM agent answer the vsock ping this tick?
//	expired — has the boot-grace deadline passed?
//
// Precedence is deliberate: untracked beats everything (don't act on a VM that's
// gone); a guest that has answered EVEN ONCE always hands off (never reap a box
// that came up); only a still-tracked, never-answered, past-grace box is reaped.
func Tick(mode Mode, tracked, alive, expired bool) Action {
	if !tracked {
		return ActStop
	}
	if alive {
		return ActHandoff
	}
	if expired {
		if mode == ModeKill {
			return ActReapKill
		}
		return ActReapMark
	}
	return ActWait
}

// Grace returns the boot-grace window. envSecs is PT_BOOT_GRACE_S ("" if unset);
// readyTimeout is the host's guestReadyTimeout(). Generous backstop:
// max(90s, 6×ready), so it sits well past the synchronous create gate and any
// realistic cold boot (1-3s), and scales up automatically if an operator raised
// the ready timeout for heavy custom templates.
func Grace(envSecs string, readyTimeout time.Duration) time.Duration {
	if n, err := strconv.Atoi(envSecs); err == nil && n > 0 && n < 3600 {
		return time.Duration(n) * time.Second
	}
	if g := 6 * readyTimeout; g > 90*time.Second {
		return g
	}
	return 90 * time.Second
}

// Interval returns the probe interval. envSecs is PT_BOOT_PROBE_S ("" → 3s).
func Interval(envSecs string) time.Duration {
	if n, err := strconv.Atoi(envSecs); err == nil && n > 0 && n < 120 {
		return time.Duration(n) * time.Second
	}
	return 3 * time.Second
}

// PanicArg returns the kernel `panic=` cmdline token. env is PT_GUEST_PANIC
// ("" → -1, i.e. reboot-on-panic instead of busy-spinning a vCPU forever).
func PanicArg(env string) string {
	if env != "" {
		return "panic=" + env
	}
	return "panic=-1"
}
