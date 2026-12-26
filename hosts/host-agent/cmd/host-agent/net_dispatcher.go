package main

// networkd-dispatcher and guest TAPs (PT_NET_NOSPAWN=1, net_nospawn.go).
//
// The networkctl processes in a burst are not the agent's: nothing in it runs
// networkctl. They are networkd-dispatcher's, a Python daemon Ubuntu enables
// on hosts. systemd-networkd tracks every link, its "unmanaged" guest TAPs
// too, and signals each state change over D-Bus; for each signal the daemon
// runs `networkctl list` when the link is new to it, and for a state with
// hooks `networkctl status <link>` and the hooks. Its only hooks on a Platinum
// host are chrony's onoffline script (routable.d and off.d), so every TAP that
// goes up or away also ran sh and chronyc. On the prod OVH host's 50-restore
// burst (2026-12-26): networkctl 108, chrony-onoffline 100, chronyc 100 in
// 33.7 s. A .network match cannot help: the TAPs are unmanaged already, and
// networkd still signals their state.
//
// The hook it serves tells chronyd to take its NTP sources online or offline
// as the uplink comes and goes, which a server with a fixed uplink does not
// need: the sources stay online. So with the flag the agent stops the daemon
// at its start, when chrony's script is its only hook (any other hook means
// someone relies on it, and it is left running). It is stopped, not disabled
// or masked: a reboot starts it again, and the agent stops it again. A marker
// in /run records that the agent stopped it; an agent started without the
// flag starts it again, only then, and so does one that finds a hook other
// than chrony's has been added. After the stop the agent runs the hook's
// command once (chronyc onoffline), so chronyd's sources match the routes as
// they are. Best effort and off the start's path: a failure is logged and
// costs only the processes. Rolling back to an agent without this file leaves
// the daemon stopped until a reboot: take the flag off (and roll) first.

import (
	"context"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const dispatcherUnit = "networkd-dispatcher.service"

// Injection points for tests.
var (
	dispatcherHookDirs = []string{"/etc/networkd-dispatcher", "/usr/lib/networkd-dispatcher"}
	dispatcherMarker   = "/run/platinum/networkd-dispatcher-stopped"
	runSystemctl       = func(args ...string) ([]byte, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		return exec.CommandContext(ctx, "systemctl", args...).CombinedOutput()
	}
	// runChronyOnoffline is the hook's one command (no chronyd, nothing to do).
	runChronyOnoffline = func() ([]byte, error) {
		if _, err := exec.LookPath("chronyc"); err != nil {
			return nil, nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return exec.CommandContext(ctx, "chronyc", "onoffline").CombinedOutput()
	}
)

// dispatcherOwnHook is the one hook the daemon may carry for the agent to stop
// it: chrony's (package chrony, a link into NetworkManager's dispatcher.d).
const dispatcherOwnHook = "chrony-onoffline"

// dispatcherForeignHooks lists every hook other than chrony's, as
// <dir>/<state>.d/<name>. A directory that cannot be read counts as a hook:
// any doubt leaves the daemon running.
func dispatcherForeignHooks() []string {
	var other []string
	for _, dir := range dispatcherHookDirs {
		states, err := os.ReadDir(dir)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			other = append(other, dir+" (unreadable)")
			continue
		}
		for _, st := range states {
			sub := filepath.Join(dir, st.Name())
			// Followed, as the daemon follows it: a state directory may be a link.
			if fi, err := os.Stat(sub); err != nil || !fi.IsDir() {
				if err != nil {
					other = append(other, sub+" (unreadable)")
				}
				continue
			}
			hooks, err := os.ReadDir(sub)
			if err != nil {
				other = append(other, sub+" (unreadable)")
				continue
			}
			for _, h := range hooks {
				if h.Name() != dispatcherOwnHook {
					other = append(other, filepath.Join(sub, h.Name()))
				}
			}
		}
	}
	return other
}

// netQuietDispatcher applies the flag to networkd-dispatcher once, at agent
// start. on: stop it (only while chrony's hook is its only one) and leave the
// marker. off: start it again, only if the marker says the agent stopped it.
func netQuietDispatcher(on bool) {
	if !on {
		if _, err := os.Stat(dispatcherMarker); err != nil {
			return
		}
		if out, err := runSystemctl("start", dispatcherUnit); err != nil {
			log.Printf("[host-agent] WARN %s is off: start %s again: %v: %s", envNetNoSpawn, dispatcherUnit, err, strings.TrimSpace(string(out)))
			return
		}
		os.Remove(dispatcherMarker)
		log.Printf("[host-agent] %s is off: started %s again (the agent had stopped it)", envNetNoSpawn, dispatcherUnit)
		return
	}
	other := dispatcherForeignHooks()
	if len(other) > 0 {
		// A hook added since the agent stopped it (a package install) gets its
		// daemon back.
		if _, err := os.Stat(dispatcherMarker); err == nil {
			if out, err := runSystemctl("start", dispatcherUnit); err != nil {
				log.Printf("[host-agent] WARN %s=1: start %s again for its new hooks: %v: %s", envNetNoSpawn, dispatcherUnit, err, strings.TrimSpace(string(out)))
				return
			}
			os.Remove(dispatcherMarker)
		}
		log.Printf("[host-agent] %s=1: %s left as it is (running unless something else stopped it): it has hooks other than %s (%s)",
			envNetNoSpawn, dispatcherUnit, dispatcherOwnHook, strings.Join(other, ", "))
		return
	}
	if _, err := runSystemctl("is-active", "--quiet", dispatcherUnit); err != nil {
		return // not running: nothing spawns per TAP, nothing to undo later
	}
	// The marker first: an agent that dies between the two still knows to
	// start it again when the flag goes.
	if err := os.MkdirAll(filepath.Dir(dispatcherMarker), 0o755); err != nil {
		log.Printf("[host-agent] WARN %s=1: %s left running: %v", envNetNoSpawn, dispatcherUnit, err)
		return
	}
	if err := os.WriteFile(dispatcherMarker, []byte("stopped by platinum-host-agent ("+envNetNoSpawn+"=1)\n"), 0o644); err != nil {
		log.Printf("[host-agent] WARN %s=1: %s left running: %v", envNetNoSpawn, dispatcherUnit, err)
		return
	}
	if out, err := runSystemctl("stop", dispatcherUnit); err != nil {
		log.Printf("[host-agent] WARN %s=1: stop %s: %v: %s", envNetNoSpawn, dispatcherUnit, err, strings.TrimSpace(string(out)))
		return
	}
	// What the hook would do next, once, so chronyd's sources match the routes
	// as they are now rather than as the last TAP event left them.
	if out, err := runChronyOnoffline(); err != nil {
		log.Printf("[host-agent] %s=1: chronyc onoffline after the stop: %v: %s", envNetNoSpawn, err, strings.TrimSpace(string(out)))
	}
	log.Printf("[host-agent] %s=1: stopped %s (its only hook is %s; it ran networkctl and chronyc for every guest TAP)",
		envNetNoSpawn, dispatcherUnit, dispatcherOwnHook)
}

// netNoSpawnStartup is the flag's start-time part: the dispatcher (in the
// background, it never holds the start) and the minute's helper counts.
func netNoSpawnStartup() {
	on := netNoSpawn()
	if on {
		log.Printf("[host-agent] %s=1: TAPs, bridge joins, link deletes and the IP verify's neighbour read by netlink (net_nospawn.go)", envNetNoSpawn)
	}
	go func() {
		defer guard("netQuietDispatcher")
		netQuietDispatcher(on)
	}()
	startNetHelpersLoop()
}
