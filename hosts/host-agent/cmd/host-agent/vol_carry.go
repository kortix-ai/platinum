package main

import (
	"log"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A boot's "mounted" reports ride its command's completion when the control
// plane asked for that (payload volReportsInDone): the CP applies them, to
// rows still pending, before it commits the boot's running state and wakes
// whoever waits on it (api/hosts.ts), and says so in its answer
// (volMountedHandled). Sent on their own, they were one more round trip to
// the control plane, and its two statements there, between "the guest
// mounted the volume" and "the sandbox runs", on every create and start with
// a volume (rig 2026-11-07: report=149ms of a 0.82 s create; prod .121:
// report=49-65ms).
//
// Only mounted reports are carried. A refusal, a failure or an unflushed close
// is still sent at once, on its own: it must land whatever happens to the
// command, and nothing waits on it. A control plane that does not say it
// handled them (an older one, met during a deploy's overlap or a rollback)
// gets them on their own right after the completion, as before; one that
// answers only after the first tries (a restart) gets nothing more: a mounted
// report minutes late could move a row the control plane has since parked.

// volCarriedReport is one report as the completion carries it.
type volCarriedReport struct {
	MountID string `json:"mountId"`
	vold.MountReport
}

type volCarry struct {
	mu      sync.Mutex
	reports []volCarriedReport
	// after runs once the carried reports have landed (or were given up on):
	// work that must not run before the control plane knows the mounts.
	after []func()
}

// volCarriedSet is what a completion carried, for after it is sent.
type volCarriedSet struct {
	SandboxID string
	Reports   []volCarriedReport
	After     []func()
}

var (
	volCarryMu sync.Mutex
	volCarries = map[string]*volCarry{}
)

// volCarryReports arms the carry for one boot of sandboxID. take returns what
// was carried since (and disarms it); every caller must call it.
func volCarryReports(sandboxID string) (take func() volCarriedSet) {
	c := &volCarry{}
	volCarryMu.Lock()
	volCarries[sandboxID] = c
	volCarryMu.Unlock()
	var once sync.Once
	var out volCarriedSet
	return func() volCarriedSet {
		once.Do(func() {
			volCarryMu.Lock()
			if volCarries[sandboxID] == c {
				delete(volCarries, sandboxID)
			}
			volCarryMu.Unlock()
			c.mu.Lock()
			out = volCarriedSet{SandboxID: sandboxID, Reports: c.reports, After: c.after}
			c.reports, c.after = nil, nil
			c.mu.Unlock()
		})
		return out
	}
}

// volCarryArmed says whether a carry is armed for the sandbox's boot.
func volCarryArmed(sandboxID string) bool {
	volCarryMu.Lock()
	defer volCarryMu.Unlock()
	return volCarries[sandboxID] != nil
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

// volCarryAfter runs fn once the sandbox's carried reports have landed, when
// any are carried; otherwise it reports false and the caller runs fn itself.
func volCarryAfter(sandboxID string, fn func()) bool {
	volCarryMu.Lock()
	c := volCarries[sandboxID]
	volCarryMu.Unlock()
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.reports) == 0 {
		return false
	}
	c.after = append(c.after, fn)
	return true
}

// volCarryResult adds the carried reports to a completion's result. A boot
// that does not end running drops them (and what waited on them): its failed
// state parks every mount of the sandbox (vol/mounts.ts onSandboxState), as
// it did when the mounted report landed first, and a mounted report sent
// after that would undo it.
func volCarryResult(set volCarriedSet, result any, running bool) (any, *volCarriedSet) {
	if len(set.Reports) == 0 {
		for _, fn := range set.After {
			go fn()
		}
		return result, nil
	}
	if !running {
		return result, nil
	}
	m, ok := result.(map[string]any)
	if result == nil {
		m, ok = map[string]any{}, true
	}
	if !ok {
		// A result of another shape cannot carry them: sent on their own, as before.
		volCarryDelivered(&set, false, true)
		return result, nil
	}
	m["volMounted"] = set.Reports
	return m, &set
}

// volCarryDelivered settles a completion's carried reports once it was sent.
// handled: the control plane said it applied them. prompt: the completion
// landed on its first tries, so a report sent now is as timely as the one
// sent before it used to be.
func volCarryDelivered(set *volCarriedSet, handled, prompt bool) {
	if set == nil {
		return
	}
	switch {
	case handled:
	case prompt:
		var wg sync.WaitGroup
		for _, r := range set.Reports {
			wg.Add(1)
			go func() {
				defer wg.Done()
				volReport(set.SandboxID, r.MountID, r.MountReport)
			}()
		}
		wg.Wait()
	default:
		log.Printf("[host-agent] %s: %d carried mounted report(s) not confirmed by a late completion; not sent", set.SandboxID, len(set.Reports))
	}
	for _, fn := range set.After {
		go fn()
	}
}
