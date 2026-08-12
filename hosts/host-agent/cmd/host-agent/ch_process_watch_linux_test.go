package main

import (
	"os/exec"
	"testing"
	"time"
)

func TestWaitForProcessExitTracksPayloadNotCaller(t *testing.T) {
	cmd := exec.Command("sleep", "0.05")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	waitForProcessExit(cmd.Process.Pid)
	if elapsed := time.Since(started); elapsed < 20*time.Millisecond || elapsed > 2*time.Second {
		t.Fatalf("pidfd watcher returned in %s, want prompt payload exit", elapsed)
	}
	_ = cmd.Wait()
}
