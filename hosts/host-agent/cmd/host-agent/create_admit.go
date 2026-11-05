package main

import (
	"path/filepath"
	"sync"
	"time"
)

// A sandbox.create that arrives for a sandbox this host is already running.
//
// inflightCmds is the agent's only duplicate guard, and it is in memory and
// forgets an id 30 s after the command completes. A redelivery after an agent
// restart, or one that lands after that grace, therefore re-executes. For a
// create that is destructive: startVM re-clones the template over the live
// rootfs, setupTAP deletes the live guest's TAP, and vms[id] is overwritten by
// a second hypervisor on a new address while the first one keeps running.
//
// The sandbox is the right key, not the command: whatever command id delivered
// it, a create for a sandbox with a live VM here has nothing left to do except
// say so. createClaims covers the window before the VM is in vms[]; it is
// claimed under the snapshot lifecycle fence, which sandbox.start holds from
// its own vms[] check until its VM is installed, so a create and a start of
// one sandbox can never both decide the sandbox is not running.
var (
	createClaimMu sync.Mutex
	createClaims  = map[string]struct{}{}
)

// createInFlight reports whether a create of this sandbox is executing here.
func createInFlight(sandboxID string) bool {
	createClaimMu.Lock()
	defer createClaimMu.Unlock()
	_, ok := createClaims[sandboxID]
	return ok
}

type createVerdict int

const (
	createProceed createVerdict = iota // nothing here yet: boot it
	createTracked                      // a VM for it is already in vms[]
	createRefused                      // a live VM we cannot vouch for, or a create already running
)

type createAdmission struct {
	verdict createVerdict
	ip      string // createTracked: the running VM's address
	ready   bool   // createTracked: its guest has answered since it booted
	reason  string // createRefused
	release func() // createProceed: drops the claim; always non-nil
}

// admitCreate decides whether a sandbox.create may build a VM. A proceed
// verdict holds the claim until release is called.
func admitCreate(sandboxID string) createAdmission {
	none := func() {}
	unlock := lockSnapLifecycleLogged(sandboxID, "create")
	defer unlock()
	createClaimMu.Lock()
	_, dup := createClaims[sandboxID]
	createClaimMu.Unlock()
	if dup {
		return createAdmission{verdict: createRefused, reason: "another create of this sandbox is still running on this host", release: none}
	}
	if isPendingRecovery(sandboxID) {
		return createAdmission{verdict: createRefused, reason: "its hypervisor is alive and held for recovery adoption on this host; not re-created over it", release: none}
	}
	vmsMu.Lock()
	v := vms[sandboxID]
	var ip string
	var ready bool
	if v != nil {
		ip, ready = v.ip, v.bootReady
	}
	vmsMu.Unlock()
	if v != nil {
		return createAdmission{verdict: createTracked, ip: ip, ready: ready, release: none}
	}
	if findCHPidForSock(filepath.Join(jailDirFor(sandboxID), "api.sock")) > 0 {
		return createAdmission{verdict: createRefused, reason: "a hypervisor already runs for it on this host without a recovered VM entry; not re-created over it", release: none}
	}
	createClaimMu.Lock()
	createClaims[sandboxID] = struct{}{}
	createClaimMu.Unlock()
	var once sync.Once
	return createAdmission{verdict: createProceed, release: func() {
		once.Do(func() {
			createClaimMu.Lock()
			delete(createClaims, sandboxID)
			createClaimMu.Unlock()
		})
	}}
}

// createTrackedReadyWait bounds how long a duplicate create waits for a tracked
// VM's guest to answer. A var so tests need not wait it out.
var createTrackedReadyWait = 8 * time.Second

// trackedCreateOutcome is the completion of a create whose VM is already in
// vms[]: running at its address once the guest answers, otherwise an error with
// no state change, so nothing here tears down a VM the first create built.
func trackedCreateOutcome(sandboxID string, a createAdmission) (result any, stateUpdate map[string]any, errMsg string) {
	ready := a.ready
	if !ready && waitForGuestReadyFn(sandboxID, createTrackedReadyWait) {
		markBootReady(sandboxID)
		ready = true
	}
	if !ready {
		return nil, nil, "sandbox.create: this host already runs a VM for the sandbox and its guest has not answered; not re-created over it"
	}
	return map[string]any{"alreadyRunning": true},
		map[string]any{"sandboxId": sandboxID, "state": "running", "internalIp": a.ip}, ""
}

// waitForGuestReadyFn is a seam for tests.
var waitForGuestReadyFn = waitForGuestReady
