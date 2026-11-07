package main

import (
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A boot's "mounted" reports ride its command's completion when the control
// plane asked for that (payload volReportsInDone): the CP applies them before
// it wakes whoever waits on the boot (api/hosts.ts). Sent on their own, they
// were one more round trip to the control plane, and its two statements there,
// between "the guest mounted the volume" and "the sandbox runs", on every
// create and start with a volume (rig 2026-11-07: report=149ms of a 0.82 s
// create; prod .121: report=49-65ms).
//
// Only mounted reports are carried. A refusal, a failure or an unflushed close
// is still sent at once, on its own: it must land whatever happens to the
// command, and nothing waits on it.

// volCarriedReport is one report as the completion carries it.
type volCarriedReport struct {
	MountID string `json:"mountId"`
	vold.MountReport
}

type volCarry struct {
	mu      sync.Mutex
	reports []volCarriedReport
}

var (
	volCarryMu sync.Mutex
	volCarries = map[string]*volCarry{}
)

// volCarryReports arms the carry for one boot of sandboxID. take returns the
// reports carried since (and disarms it); every caller must call it.
func volCarryReports(sandboxID string) (take func() []volCarriedReport) {
	c := &volCarry{}
	volCarryMu.Lock()
	volCarries[sandboxID] = c
	volCarryMu.Unlock()
	var once sync.Once
	var out []volCarriedReport
	return func() []volCarriedReport {
		once.Do(func() {
			volCarryMu.Lock()
			if volCarries[sandboxID] == c {
				delete(volCarries, sandboxID)
			}
			volCarryMu.Unlock()
			c.mu.Lock()
			out = c.reports
			c.reports = nil
			c.mu.Unlock()
		})
		return out
	}
}

// volCarried keeps a mounted report for the boot's completion when a carry
// is armed for the sandbox, and says whether it did.
func volCarried(sandboxID, mountID string, r vold.MountReport) bool {
	if r.State != "mounted" {
		return false
	}
	volCarryMu.Lock()
	c := volCarries[sandboxID]
	volCarryMu.Unlock()
	if c == nil {
		return false
	}
	c.mu.Lock()
	c.reports = append(c.reports, volCarriedReport{MountID: mountID, MountReport: r})
	c.mu.Unlock()
	return true
}

// volCarryResult adds the carried reports to a completion's result. A boot
// that does not end running drops them: its failed state parks every mount
// of the sandbox (vol/mounts.ts onSandboxState), as it did when the mounted
// report landed first, and a mounted report sent after that would undo it.
func volCarryResult(sandboxID string, result any, running bool, take func() []volCarriedReport) any {
	reps := take()
	if len(reps) == 0 || !running {
		return result
	}
	m, ok := result.(map[string]any)
	if result == nil {
		m, ok = map[string]any{}, true
	}
	if !ok {
		// A result of another shape cannot carry them: sent on their own, as before.
		for _, r := range reps {
			volReport(sandboxID, r.MountID, r.MountReport)
		}
		return result
	}
	m["volMounted"] = reps
	return m
}
