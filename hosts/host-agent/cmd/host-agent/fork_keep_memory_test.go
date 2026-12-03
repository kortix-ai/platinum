package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestKeepForkMemoryHintIsForOneStop(t *testing.T) {
	noteStopKeepForkMemory("sbx_k", true)
	if !stopKeepsForkMemory("sbx_k") {
		t.Fatal("the hint was not read")
	}
	if stopKeepsForkMemory("sbx_k") {
		t.Fatal("the hint outlived the stop that read it")
	}
	noteStopKeepForkMemory("sbx_k", true)
	noteStopKeepForkMemory("sbx_k", false)
	if stopKeepsForkMemory("sbx_k") {
		t.Fatal("clearing the hint left it set")
	}
}

// forkJail builds a jail: a warm fork's snap/ (or the snap.cold-booted a cold boot leaves), and
// the restore markers.
func forkJail(t *testing.T, restoreDir string, markers ...string) string {
	t.Helper()
	dir := t.TempDir()
	if restoreDir != "" {
		if err := os.MkdirAll(filepath.Join(dir, restoreDir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, m := range markers {
		if err := os.WriteFile(filepath.Join(dir, m), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// A warm fork keeps its memory only when asked AND the snapshot-safety gate will fire for its
// session; anything else that is a fork stops disk-only, and a jail without snap/ is no fork.
func TestForkStopDecision(t *testing.T) {
	const uffd, ondemand = "uffd-session", "resumed-ondemand"
	cases := []struct {
		name            string
		restoreDir      string
		markers         []string
		hint, resumedOD bool
		want            forkStop
	}{
		{"snap/ + uffd-session + hint: keep", "snap", []string{uffd}, true, false, forkStopKeepMemory},
		{"snap/ + resumed-ondemand + hint (a fork that kept memory once, resumed): keep", "snap", []string{ondemand}, true, false, forkStopKeepMemory},
		{"snap/ + in-memory ondemand flag + hint: keep (the gate fires on it)", "snap", nil, true, true, forkStopKeepMemory},
		{"snap/ without a marker + hint (an old or unmarked clone): disk-only", "snap", nil, true, false, forkStopDiskOnly},
		{"snap/ + marker, no hint: disk-only", "snap", []string{uffd}, false, false, forkStopDiskOnly},
		{"snap/, no marker, no hint: disk-only", "snap", nil, false, false, forkStopDiskOnly},
		{"cold-booted fork + hint: keep (RAM resident since boot)", "snap.cold-booted", nil, true, false, forkStopKeepMemory},
		{"cold-booted fork resumed from its memory + hint: keep (the gate fires)", "snap.cold-booted", []string{ondemand}, true, false, forkStopKeepMemory},
		{"cold-booted fork, no hint: disk-only, as every fork was", "snap.cold-booted", nil, false, false, forkStopDiskOnly},
		{"no snap/: not a fork", "", nil, true, false, forkStopNotFork},
		{"no snap/, ondemand session, no hint: not a fork (the gate is its own)", "", []string{ondemand}, false, true, forkStopNotFork},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, why := forkStopDecision(forkJail(t, c.restoreDir, c.markers...), c.hint, c.resumedOD)
			if got != c.want {
				t.Fatalf("got %d, want %d", got, c.want)
			}
			if (got == forkStopDiskOnly) != (why != "") {
				t.Fatalf("a disk-only stop names its reason, the others none: %d %q", got, why)
			}
		})
	}
}

// A cold boot retires snap/: the jail stays a fork (snap.cold-booted), snap/ is gone, the
// template the symlinks point at is untouched, and an earlier retired dir is replaced.
func TestColdBootRetiresTheForkRestoreDir(t *testing.T) {
	tpl := t.TempDir()
	if err := os.WriteFile(filepath.Join(tpl, "memory-ranges"), []byte("template"), 0o644); err != nil {
		t.Fatal(err)
	}
	jail := forkJail(t, "snap", "uffd-session")
	if err := os.Symlink(filepath.Join(tpl, "memory-ranges"), filepath.Join(jail, "snap", "memory-ranges")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(jail, "snap.cold-booted", "old"), 0o755); err != nil {
		t.Fatal(err)
	}
	clearUFFDSessionMarker(jail)
	retireForkRestoreDir(jail)
	if _, err := os.Lstat(filepath.Join(jail, "snap")); !os.IsNotExist(err) {
		t.Fatalf("snap/ survived the cold boot: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(jail, "snap.cold-booted", "memory-ranges")); err != nil {
		t.Fatalf("snap/ was not retired to snap.cold-booted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(jail, "snap.cold-booted", "old")); !os.IsNotExist(err) {
		t.Fatal("the earlier retired dir was not replaced")
	}
	if b, err := os.ReadFile(filepath.Join(tpl, "memory-ranges")); err != nil || string(b) != "template" {
		t.Fatalf("the shared template file was touched: %q %v", b, err)
	}
	if d, _ := forkStopDecision(jail, false, false); d != forkStopDiskOnly {
		t.Fatalf("a cold-booted fork without the hint must stay disk-only, got %d", d)
	}
	if d, _ := forkStopDecision(jail, true, false); d != forkStopKeepMemory {
		t.Fatalf("a cold-booted fork with the hint keeps memory, got %d", d)
	}
	// A second cold boot (no snap/ any more) keeps the jail a fork.
	retireForkRestoreDir(jail)
	if _, err := os.Stat(filepath.Join(jail, "snap.cold-booted")); err != nil {
		t.Fatalf("a cold boot without snap/ removed the retired dir: %v", err)
	}
	// An ordinary VM's jail is left alone.
	plain := t.TempDir()
	retireForkRestoreDir(plain)
	if d, _ := forkStopDecision(plain, true, false); d != forkStopNotFork {
		t.Fatalf("an ordinary VM became a fork: %d", d)
	}
}

// The wiring the behaviour tests above cannot reach: pauseAndSave asks forkStopDecision before
// the snapshot-safety gate, the gate's test is the one the decision mirrors, startVMAt retires
// snap/ before CH starts, and discard always wins in the stop handler.
func TestForkStopWiring(t *testing.T) {
	body := funcBody(t, readSource(t, "pause.go"), "func pauseAndSave(")
	fork := strings.Index(body, "forkStopDecision(v.jailDir, stopKeepsForkMemory(sandboxID), v.resumedOndemand)")
	gate := strings.Index(body, "if v.resumedOndemand || hasUFFDRestoreMarker(v.jailDir) {")
	if fork < 0 || gate < 0 || fork > gate {
		t.Fatalf("pauseAndSave must decide the fork (%d) before the snapshot-safety gate (%d), and the gate must test what the decision mirrors", fork, gate)
	}
	if strings.Contains(body, `filepath.Join(v.jailDir, "snap")`) {
		t.Fatal("pauseAndSave tests snap/ itself again: a fork must go through forkStopDecision")
	}
	start := funcBody(t, readSource(t, "main.go"), "func startVMAt(")
	retire, launch := strings.Index(start, "retireForkRestoreDir(jailDir)"), strings.Index(start, "startCH(")
	if retire < 0 || launch < 0 || retire > launch {
		t.Fatalf("startVMAt must retire snap/ (%d) before it launches CH (%d)", retire, launch)
	}
	if !strings.Contains(readSource(t, "main.go"), "noteStopKeepForkMemory(p.SandboxID, p.KeepForkMemory && !p.DiscardMemory)") {
		t.Fatal("a stop that asks to discard memory must never keep a fork's")
	}
}

func TestHasUFFDRestoreMarkerSeesEitherMarker(t *testing.T) {
	dir := t.TempDir()
	if hasUFFDRestoreMarker(dir) {
		t.Fatal("no marker yet")
	}
	if err := os.WriteFile(uffdSessionMarkerPath(dir), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if !hasUFFDRestoreMarker(dir) {
		t.Fatal("restoreClone's uffd-session marker must count")
	}
	clearUFFDSessionMarker(dir)
	if hasUFFDRestoreMarker(dir) {
		t.Fatal("cleared at the end of the session")
	}
}
