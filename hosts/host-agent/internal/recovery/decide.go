// Package recovery holds the pure decision logic used when the host-agent
// rebuilds its in-memory VM map after a restart.
//
// It exists as its own package for one reason: cmd/host-agent does not build
// on darwin (syscall.Stat_t.Atim), so nothing in it can be unit-tested on a
// developer Mac. Everything here is OS-independent (no os, os/exec or syscall
// imports) and therefore runs under `go test ./internal/...` everywhere.
//
// The rule this package encodes: a failed `ch-remote info` probe is NOT proof
// that a VM is dead. The only proof of death is the absence of a live
// cloud-hypervisor process bound to the VM's api.sock. Nothing here looks at
// the probe's error class, and that is deliberate: the failure observed in
// production was a transient non-timeout exit 1 on a perfectly healthy VM.
package recovery

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Action is what recovery should do with a sandbox whose probe failed.
type Action int

const (
	// RemoveSock: no live hypervisor owns the socket, so the VM really is
	// gone. Delete the stale api.sock, exactly as recovery always did.
	// Keeping the socket around would be actively harmful: pauseAndSave
	// reads its ABSENCE as "already stopped" and its PRESENCE as "wedged
	// VMM, force-kill it".
	RemoveSock Action = iota
	// ForceKill is never returned by FailureAction. A failed probe carries no
	// evidence about what the hypervisor is doing, so the only kill decision
	// recovery makes is IsGhost, on a probe that answered.
	ForceKill
	// Hold: a hypervisor is alive. Keep everything and re-probe in the
	// background until it answers.
	Hold
)

func (a Action) String() string {
	switch a {
	case RemoveSock:
		return "remove-sock"
	case ForceKill:
		return "force-kill"
	case Hold:
		return "hold"
	}
	return "unknown"
}

// FailureAction is the whole decision table for a failed recovery probe.
// Note what it does not take as an argument: the error, and the jail's
// stop-meta.json. A resume rewrites stop-meta but never removes it, so most
// RUNNING VMs carry one (node-1, 2026-09-23: 49 of 68 live jails). Reading it
// as "leftover of a stop" killed 37 healthy VMs whose probes had merely timed
// out under disk IO.
func FailureAction(pidAlive bool) Action {
	if !pidAlive {
		return RemoveSock
	}
	return Hold
}

// IsGhost reports whether a hypervisor that DID answer its probe is the
// leftover of a stop whose kill never landed, rather than a VM to adopt.
//
// Both conditions are required:
//   - state != "Running": a pause-and-save pauses the VM before snapshotting,
//     so its leftover is Paused. A VM that reports Running is serving its
//     guest and is never killed here.
//   - stop-meta.json is newer than api.sock: CH creates api.sock at launch,
//     and a resume writes its stop-meta BEFORE spawning CH, so only a stop of
//     THIS hypervisor instance can leave a newer one.
//
// A zero stopMetaMtime (no stop-meta) is never a ghost.
func IsGhost(state string, stopMetaMtime, apiSockMtime time.Time) bool {
	if stopMetaMtime.IsZero() || apiSockMtime.IsZero() {
		return false
	}
	return state != "Running" && stopMetaMtime.After(apiSockMtime)
}

// PendingMaxHeld is how long a held VM may keep refusing its probe before it
// is treated as a genuinely wedged VMM and force-killed.
const PendingMaxHeld = 30 * time.Minute

// PendingExpired reports whether a held VM has been unanswering long enough
// that we should stop believing it will ever answer.
func PendingExpired(heldFor time.Duration) bool { return heldFor >= PendingMaxHeld }

// RetryPlan returns the wait before re-probe pass n (1-based) and that pass's
// probe budget. The first pass comes fast (most held VMs were only slow);
// later passes back off and give each VMM more time, because a host still
// saturated with IO answers slowly, not never.
func RetryPlan(n int) (wait, budget time.Duration) {
	switch {
	case n <= 1:
		return 2 * time.Second, 8 * time.Second
	case n == 2:
		return 10 * time.Second, 8 * time.Second
	case n == 3:
		return 30 * time.Second, 15 * time.Second
	default:
		return 60 * time.Second, 30 * time.Second
	}
}

// ParseCHArgvTapIP recovers the TAP name and the guest IP from a
// cloud-hypervisor process's raw /proc/<pid>/cmdline (NUL-separated argv).
// The tokens the launcher bakes in are:
//
//	--net      tap=pt-tap-<cid>,mac=<mac>[,...]
//	--cmdline  console=ttyS0 pt_ip=10.42.X.Y ...
//
// Either return value is "" when the corresponding token is absent, and the
// function never panics on truncated or garbage input.
func ParseCHArgvTapIP(cmdline string) (tap, ip string) {
	for _, tok := range strings.Split(cmdline, "\x00") {
		if strings.HasPrefix(tok, "tap=") {
			// tap=pt-tap-123,mac=... -> take up to the first comma
			tap = strings.SplitN(strings.TrimPrefix(tok, "tap="), ",", 2)[0]
		}
		// pt_ip lives inside the space-joined --cmdline token
		for _, field := range strings.Fields(tok) {
			if strings.HasPrefix(field, "pt_ip=") {
				ip = strings.TrimPrefix(field, "pt_ip=")
			}
		}
	}
	return tap, ip
}

// IPOct encodes "10.42.HI.LO" as (HI<<8)|LO, the slot key used by the IP pool.
// ok is false for anything that is not an address in the pool's /16.
func IPOct(ip string) (int, bool) {
	var hi, lo int
	if n, _ := fmt.Sscanf(ip, "10.42.%d.%d", &hi, &lo); n != 2 {
		return 0, false
	}
	if hi < 0 || hi > 255 || lo < 0 || lo > 255 {
		return 0, false
	}
	// Trailing junk ("10.42.1.2.3", "10.42.1.2x") must not be accepted:
	// Sscanf stops at the first non-digit and reports a clean match.
	if ip != fmt.Sprintf("10.42.%d.%d", hi, lo) {
		return 0, false
	}
	return (hi << 8) | lo, true
}

// MACToOctets extracts the last two octets of a "02:42:00:00:HI:LO" MAC,
// which is how the launcher smuggles the guest IP through to a restarted
// agent. Returns an error rather than panicking on a short or malformed
// string: this runs inside the recovery goroutine, which has no panic guard,
// so an unchecked slice index there takes the whole agent down.
func MACToOctets(mac string) (hi, lo int, err error) {
	parts := strings.Split(mac, ":")
	if len(parts) != 6 {
		return 0, 0, fmt.Errorf("malformed mac %q", mac)
	}
	h, serr := strconv.ParseUint(parts[4], 16, 8)
	if serr != nil {
		return 0, 0, fmt.Errorf("mac parse hi from %q: %w", mac, serr)
	}
	l, serr := strconv.ParseUint(parts[5], 16, 8)
	if serr != nil {
		return 0, 0, fmt.Errorf("mac parse lo from %q: %w", mac, serr)
	}
	return int(h), int(l), nil
}
