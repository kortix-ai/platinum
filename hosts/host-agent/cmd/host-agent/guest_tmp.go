package main

import (
	_ "embed"
	"log"
	"strings"
	"time"
)

// ptTmpMigrateScript is infra/scripts/pt-tmp-migrate.sh, byte for byte
// (infra/test/pt-tmp-migrate.test.sh enforces it; go:embed cannot reach
// outside this module).
//
//go:embed pt-tmp-migrate.sh
var ptTmpMigrateScript string

// guestTmpMigrateTimeout bounds one run: the script patches pt-init and
// sweeps /tmp once, which walks /tmp.
const guestTmpMigrateTimeout = 60 * time.Second

// migrateGuestTmp brings a guest booted before the disk-backed /tmp onto it.
//
// #1255 bakes the disk-backed /tmp into new templates, but pt-init lives in
// each sandbox's own disk and a resume never re-runs it, so every existing
// guest kept a RAM /tmp (50% of memory, no swap, kept by every memory
// snapshot). The script patches that guest's pt-init so its next cold boot
// mounts /tmp on disk, and until then sweeps the tmpfs hourly. It never
// remounts a live /tmp. A second run changes nothing, so this runs after every
// restore and resume, like startGuestNetKeepalive, and once per running guest
// when the host agent starts. Best-effort: a failure leaves the guest as it was.
func migrateGuestTmp(sandboxID string) {
	gate := guestGateFor(sandboxID)
	gate.enter()
	defer gate.leave()
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 3*time.Second)
	if err != nil {
		log.Printf("[host-agent] %s tmp-migrate dial: %v", sandboxID, err)
		return
	}
	defer conn.Close()
	req := guestReq{Op: "exec", Cmd: []string{"sh", "-c", ptTmpMigrateScript}, TimeoutMs: int(guestTmpMigrateTimeout / time.Millisecond)}
	if err := writeJSON(conn, req); err != nil {
		log.Printf("[host-agent] %s tmp-migrate write: %v", sandboxID, err)
		return
	}
	var r guestResp
	if err := readJSON(conn, &r, guestTmpMigrateTimeout+5*time.Second); err != nil {
		log.Printf("[host-agent] %s tmp-migrate read: %v", sandboxID, err)
		return
	}
	out := strings.TrimSpace(r.Stdout)
	// Every restore runs this; a guest that is already patched, with its
	// sweeper running, is the steady state and stays quiet.
	if r.ExitCode != 0 || r.Error != "" || guestTmpMigrateChanged(out) {
		log.Printf("[host-agent] %s tmp-migrate exit=%d err=%q out=%q", sandboxID, r.ExitCode, r.Error, out)
	}
}

// guestTmpMigrateChanged reports whether a run did something worth a log line:
// patched pt-init or started a sweeper.
func guestTmpMigrateChanged(out string) bool {
	return strings.Contains(out, "pt-init: patched") || strings.Contains(out, "sweeper: swept now")
}

// migrateAllGuestsTmp runs migrateGuestTmp and applyGuestBaseline once for
// every local guest, so a host agent deployed onto a host with running guests
// converges them too.
func migrateAllGuestsTmp() {
	vmsMu.Lock()
	ids := make([]string, 0, len(vms))
	for id := range vms {
		if isBuildVM(id) { // build_vm.go: no guest of an older agent's
			continue
		}
		ids = append(ids, id)
	}
	vmsMu.Unlock()
	for _, id := range ids {
		go migrateGuestTmp(id)
		go applyGuestBaseline(id)
	}
}
