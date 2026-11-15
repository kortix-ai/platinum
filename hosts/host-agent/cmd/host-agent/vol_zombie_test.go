package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestParseDaemonStat(t *testing.T) {
	tail := " 1 7 7 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 4 0 987654 1000 10"
	for in, want := range map[string]daemonStat{
		"2864462 (host-agent) Z" + tail: {comm: "host-agent", state: 'Z', startTime: 987654},
		"7 (a (weird) name) D" + tail:   {comm: "a (weird) name", state: 'D', startTime: 987654},
	} {
		got, ok := parseDaemonStat([]byte(in))
		if !ok || got != want {
			t.Errorf("%q: %+v %v, want %+v", in, got, ok, want)
		}
	}
	if _, ok := parseDaemonStat([]byte("garbage")); ok {
		t.Error("garbage parsed")
	}
	if volZombie(os.Getpid()) || volStartTime(os.Getpid()) == 0 {
		t.Fatal("the test process: a zombie, or no start time")
	}
}

type zombieRig struct {
	now     time.Time
	stopped []int
	alerts  []string
	inD     bool
	start   uint64
}

func newZombieRig(t *testing.T, lock string) *zombieRig {
	r := &zombieRig{now: time.Unix(1000, 0), inD: true, start: 555}
	prev := []any{volRunBase, volUblkDevices, volUblkStop, volIsZombie, volInD, volStartOf, volZombieNow, volAlert, volLockHeld}
	t.Cleanup(func() {
		volRunBase = prev[0].(string)
		volUblkDevices = prev[1].(func() []ublkDev)
		volUblkStop = prev[2].(func(int) error)
		volIsZombie = prev[3].(func(int) bool)
		volInD = prev[4].(func(int) bool)
		volStartOf = prev[5].(func(int) uint64)
		volZombieNow = prev[6].(func() time.Time)
		volAlert = prev[7].(func(error, map[string]string))
		volLockHeld = prev[8].(func() bool)
		volZombieSeen = nil
	})
	volZombieSeen = nil
	volRunBase = t.TempDir()
	_ = os.MkdirAll(filepath.Dir(volLockPath()), 0o700)
	if lock != "" {
		_ = os.WriteFile(volLockPath(), []byte(lock), 0o600)
	}
	// 0, 2: the zombie's replicas (host-mounted); 1: another daemon's; 3: the
	// zombie's, a sandbox's own volume (not mounted on the host).
	volUblkDevices = func() []ublkDev {
		return []ublkDev{{0, 4242, "/r/a", true}, {1, 999, "/r/b", true}, {2, 4242, "/r/c", true}, {3, 4242, "", true}, {4, 4242, "/r/d", false}}
	}
	volUblkStop = func(id int) error { r.stopped = append(r.stopped, id); return nil }
	volIsZombie = func(pid int) bool { return pid == 4242 }
	volInD = func(int) bool { return r.inD }
	volStartOf = func(int) uint64 { return r.start }
	volZombieNow = func() time.Time { return r.now }
	volAlert = func(err error, _ map[string]string) { r.alerts = append(r.alerts, err.Error()) }
	volLockHeld = func() bool { return true }
	return r
}

// A zombie daemon with threads in D is waited for; only past the bound, and
// only when it is the lock's own process, are its host-mounted devices
// stopped, each once per bound, every one alerted; never another daemon's
// device, a guest's own, or one with nothing in flight.
func TestVolZombieLookStopsOnlyAStuckDaemonsReplicas(t *testing.T) {
	r := newZombieRig(t, "4242 555\n")
	if volZombieLook() || volZombieLook() {
		t.Fatal("acted before the bound")
	}
	r.now = r.now.Add(volZombieStuckAfter - time.Second)
	if volZombieLook() {
		t.Fatal("acted before the bound")
	}
	r.now = r.now.Add(2 * time.Second)
	if !volZombieLook() || fmt.Sprint(r.stopped) != "[0 2]" || len(r.alerts) != 2 {
		t.Fatalf("stopped %v alerts %v, want [0 2] and two alerts", r.stopped, r.alerts)
	}
	if volZombieLook() || len(r.stopped) != 2 {
		t.Fatalf("a device was stopped twice: %v", r.stopped)
	}
	// Still a zombie one bound later (a stop that did not take): sent again, once.
	r.now = r.now.Add(volZombieStuckAfter)
	if !volZombieLook() || fmt.Sprint(r.stopped) != "[0 2 0 2]" {
		t.Fatalf("after another bound: stopped %v", r.stopped)
	}
	if volZombieStuckAfter < 5*time.Minute {
		t.Fatalf("the bound %s is below the daemon's deviceRecoverWait", volZombieStuckAfter)
	}
}

// A zombie whose threads are not in D is a daemon still exiting: the clock
// restarts, nothing is stopped.
func TestVolZombieLookWaitsForAnExitingDaemon(t *testing.T) {
	r := newZombieRig(t, "4242 555\n")
	volZombieLook()
	r.now = r.now.Add(volZombieStuckAfter / 2)
	r.inD = false
	volZombieLook()
	r.inD = true
	volZombieLook()
	r.now = r.now.Add(volZombieStuckAfter - time.Second)
	if volZombieLook() || len(r.stopped) != 0 {
		t.Fatalf("stopped %v: the D clock did not restart", r.stopped)
	}
}

// No proof of identity (a reused pid, an older lock without a start time,
// or a lock nobody holds): never acted on; alerted once past the bound.
func TestVolZombieLookNeedsIdentity(t *testing.T) {
	for name, set := range map[string]func(r *zombieRig){
		"start time differs": func(r *zombieRig) { r.start = 777 },
		"older lock":         func(r *zombieRig) { _ = os.WriteFile(volLockPath(), []byte("4242\n"), 0o600) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newZombieRig(t, "4242 555\n")
			set(r)
			volZombieLook()
			r.now = r.now.Add(volZombieStuckAfter + time.Second)
			volZombieLook()
			volZombieLook()
			if len(r.stopped) != 0 || len(r.alerts) != 1 {
				t.Fatalf("stopped %v alerts %v", r.stopped, r.alerts)
			}
		})
	}
	r := newZombieRig(t, "4242 555\n")
	volLockHeld = func() bool { return false }
	r.now = r.now.Add(volZombieStuckAfter + time.Second)
	if volZombieLook() || volZombieLook() || len(r.stopped)+len(r.alerts) != 0 {
		t.Fatalf("a lock nobody holds: stopped %v alerts %v", r.stopped, r.alerts)
	}
}

// Stuck with no host-mounted device of its own: alerted once, not looped.
func TestVolZombieLookAlertsAnotherCause(t *testing.T) {
	r := newZombieRig(t, "4242 555\n")
	volUblkDevices = func() []ublkDev { return []ublkDev{{3, 4242, "", true}, {4, 4242, "/r/d", false}} }
	volZombieLook()
	r.now = r.now.Add(volZombieStuckAfter + time.Second)
	volZombieLook()
	volZombieLook()
	if len(r.stopped) != 0 || len(r.alerts) != 1 {
		t.Fatalf("stopped %v alerts %v", r.stopped, r.alerts)
	}
	_ = errors.New
}
