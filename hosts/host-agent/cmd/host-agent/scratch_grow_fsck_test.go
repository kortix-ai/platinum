package main

import (
	"os/exec"
	"testing"
)

// A preen killed at its timeout did not check the filesystem, so the grow must
// not resize it. ExitCode() is -1 for a signal death, which `> 1` let through.
func TestScratchGrowSkipsResizeWhenThePreenWasKilled(t *testing.T) {
	var ran []string
	old := guestFSRunHook
	guestFSRunHook = func(tool guestFSTool) ([]byte, error) {
		ran = append(ran, tool.Argv[0])
		if tool.Argv[0] == "e2fsck" {
			return nil, exec.Command("sh", "-c", "kill -9 $$").Run()
		}
		return nil, nil
	}
	t.Cleanup(func() { guestFSRunHook = old })
	scratchGrowFS("sbx_test", t.TempDir()+"/scratch.ext4")
	for _, tool := range ran {
		if tool == "resize2fs" {
			t.Fatalf("resize2fs ran after a killed e2fsck: %v", ran)
		}
	}
	if len(ran) != 1 {
		t.Fatalf("tools run: %v, want only e2fsck", ran)
	}
}

// A preen that fixed something (exit 1) still lets the grow resize.
func TestScratchGrowResizesAfterAFixingPreen(t *testing.T) {
	var ran []string
	old := guestFSRunHook
	guestFSRunHook = func(tool guestFSTool) ([]byte, error) {
		ran = append(ran, tool.Argv[0])
		if tool.Argv[0] == "e2fsck" {
			return nil, exec.Command("sh", "-c", "exit 1").Run()
		}
		return nil, nil
	}
	t.Cleanup(func() { guestFSRunHook = old })
	scratchGrowFS("sbx_test", t.TempDir()+"/scratch.ext4")
	if len(ran) != 2 || ran[1] != "resize2fs" {
		t.Fatalf("tools run: %v, want e2fsck then resize2fs", ran)
	}
}
