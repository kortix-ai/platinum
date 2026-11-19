package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The sandbox.stop handler reports it on the path that stopped the sandbox, and
// only there: an already-stopped no-op did not stop anything and says nothing
// (the control plane reads that as unknown). Asserted at source level, like the
// cell release next door: the handler cannot be driven without a live VMM.
func TestStopHandlerReportsWhetherItSavedMemory(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	stopCase := strings.Index(string(src), `case "sandbox.stop":`)
	if stopCase < 0 {
		t.Fatal("sandbox.stop handler not found")
	}
	block := string(src)[stopCase:]
	if end := strings.Index(block, "\n\tcase \""); end > 0 {
		block = block[:end]
	}
	call := strings.Index(block, "stopCompletionResult(p.SandboxID, rootVol)")
	success := strings.Index(block, `"snapCaptureToken": c.ID}`)
	if call < 0 || success < 0 || call < success {
		t.Fatalf("the successful stop must set its result from stopCompletionResult (call=%d success=%d)", call, success)
	}
	if !strings.Contains(block[call:], "result = r") {
		t.Fatal("stopCompletionResult's answer must become the command result")
	}
	if strings.Count(block, "stopCompletionResult(") != 1 {
		t.Fatal("only the stop that stopped the sandbox reports memorySaved")
	}
}

func withStopMemoryJail(t *testing.T, sandboxID string) string {
	t.Helper()
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev })
	jail := jailDirFor(sandboxID)
	if err := os.MkdirAll(filepath.Join(jail, "stop-snap"), 0o755); err != nil {
		t.Fatal(err)
	}
	return jail
}

// A disk-only stop, written by the same writer every downgrade path uses
// (stopDiskOnly and stopWedgedDiskOnly), reports memorySaved=false.
func TestStopCompletionResultReportsADiskOnlyStop(t *testing.T) {
	jail := withStopMemoryJail(t, "sbx_stopmem_disk")
	v := &vmEntry{jailDir: jail, ip: "10.42.0.9", cpu: 2, ramMb: 1024}
	if err := writeDiskOnlyStopMeta("sbx_stopmem_disk", v, filepath.Join(jail, "stop-snap"), 2, 1024, "cmd_1"); err != nil {
		t.Fatal(err)
	}
	got := stopCompletionResult("sbx_stopmem_disk", false)
	if got == nil || got["memorySaved"] != false {
		t.Fatalf("disk-only stop: got %#v, want memorySaved=false", got)
	}
}

// A memory snapshot's stop-meta (pauseAndSave's full path: no disk_only) reports true.
func TestStopCompletionResultReportsAMemoryStop(t *testing.T) {
	jail := withStopMemoryJail(t, "sbx_stopmem_mem")
	mb, _ := json.Marshal(stopSnapMeta{IP: "10.42.0.9", Rootfs: filepath.Join(jail, "rootfs.ext4"), Cpu: 2, RamMb: 1024, FsFrozen: true})
	if err := os.WriteFile(filepath.Join(jail, "stop-snap", "stop-meta.json"), mb, 0o644); err != nil {
		t.Fatal(err)
	}
	got := stopCompletionResult("sbx_stopmem_mem", false)
	if got == nil || got["memorySaved"] != true {
		t.Fatalf("memory stop: got %#v, want memorySaved=true", got)
	}
}

// stopWedgedDiskOnly with no shape tears the VM down and leaves no stop-meta at
// all: nothing was saved, and the next start can at best cold-boot the disk.
func TestStopCompletionResultReportsAStopWithNoSnapshot(t *testing.T) {
	withStopMemoryJail(t, "sbx_stopmem_none")
	got := stopCompletionResult("sbx_stopmem_none", false)
	if got == nil || got["memorySaved"] != false {
		t.Fatalf("no stop-meta: got %#v, want memorySaved=false", got)
	}
}

// An unreadable stop-meta is unknown: the result is omitted, and the control
// plane reads that as unknown, never as disk-only.
func TestStopCompletionResultOmitsAnUnreadableStopMeta(t *testing.T) {
	jail := withStopMemoryJail(t, "sbx_stopmem_bad")
	if err := os.WriteFile(filepath.Join(jail, "stop-snap", "stop-meta.json"), []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := stopCompletionResult("sbx_stopmem_bad", false); got != nil {
		t.Fatalf("unreadable stop-meta: got %#v, want nil", got)
	}
}

// A root-volume stop never takes a memory image, whatever its jail holds.
func TestStopCompletionResultReportsARootVolumeStopAsDiskOnly(t *testing.T) {
	jail := withStopMemoryJail(t, "sbx_stopmem_root")
	mb, _ := json.Marshal(stopSnapMeta{Cpu: 2, RamMb: 1024})
	if err := os.WriteFile(filepath.Join(jail, "stop-snap", "stop-meta.json"), mb, 0o644); err != nil {
		t.Fatal(err)
	}
	got := stopCompletionResult("sbx_stopmem_root", true)
	if got == nil || got["memorySaved"] != false {
		t.Fatalf("root-volume stop: got %#v, want memorySaved=false", got)
	}
}
