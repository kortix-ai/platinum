package main

import (
	"os"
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

// A warm fork keeps its memory only when asked, and then meets the snapshot-safety gate, which
// also knows restoreClone's uffd-session marker; discard always wins in the stop handler.
func TestForkStopKeepsMemoryOnlyWhenAskedAndThroughTheGate(t *testing.T) {
	src, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	fork := strings.Index(s, `os.Stat(filepath.Join(v.jailDir, "snap")); ferr == nil && !keepFork {`)
	gate := strings.Index(s, "if v.resumedOndemand || hasUFFDRestoreMarker(v.jailDir) {")
	if fork < 0 || gate < 0 || fork > gate {
		t.Fatalf("the fork branch (%d) must check keepFork and come before the gate (%d)", fork, gate)
	}
	m, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(m), "noteStopKeepForkMemory(p.SandboxID, p.KeepForkMemory && !p.DiscardMemory)") {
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
