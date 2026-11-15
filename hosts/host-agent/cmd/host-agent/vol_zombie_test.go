package main

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func TestStatIsZombie(t *testing.T) {
	for stat, want := range map[string]bool{
		"2864462 (host-agent) Z 2864370 2864462": true,
		"2864462 (host-agent) S 2864370 2864462": false,
		"7 (a (weird) name) Z 1 7":               true,
		"7 (a (weird) name) R 1 7":               false,
		"garbage":                                false,
	} {
		if got := statIsZombie([]byte(stat)); got != want {
			t.Errorf("%q: zombie %v, want %v", stat, got, want)
		}
	}
	if volZombie(os.Getpid()) {
		t.Fatal("the test process reads as a zombie")
	}
}

// Only the host-mounted devices whose server is the zombie holding the lock
// are stopped; a live holder, or none, stops nothing.
func TestVolFreeZombieDaemon(t *testing.T) {
	prevRoot, prevDevs, prevStop, prevZ := volRunBase, volUblkDevices, volUblkStop, volIsZombie
	t.Cleanup(func() { volRunBase, volUblkDevices, volUblkStop, volIsZombie = prevRoot, prevDevs, prevStop, prevZ })
	volRunBase = t.TempDir()
	if err := os.MkdirAll(filepath.Dir(volLockPath()), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(volLockPath(), []byte(strconv.Itoa(4242)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 0 and 2: the zombie's replicas (host-mounted); 1: another daemon's;
	// 3: the zombie's, a sandbox's own volume (not mounted here).
	volUblkDevices = func() []ublkDev {
		return []ublkDev{{0, 4242, true}, {1, 999, true}, {2, 4242, true}, {3, 4242, false}}
	}
	var stopped []int
	volUblkStop = func(id int) error { stopped = append(stopped, id); return nil }

	volIsZombie = func(int) bool { return false }
	if volFreeZombieDaemon() || len(stopped) != 0 {
		t.Fatalf("a live lock holder: stopped %v", stopped)
	}
	volIsZombie = func(pid int) bool { return pid == 4242 }
	if !volFreeZombieDaemon() {
		t.Fatal("the zombie lock holder was not found")
	}
	if len(stopped) != 2 || stopped[0] != 0 || stopped[1] != 2 {
		t.Fatalf("stopped %v, want [0 2] (never another daemon's device 1, never a guest's own device 3)", stopped)
	}
	_ = os.Remove(volLockPath())
	stopped = nil
	if volFreeZombieDaemon() || len(stopped) != 0 {
		t.Fatalf("no lock: stopped %v", stopped)
	}
}
