package main

// virtio-fs per-sandbox daemon. Spawned before CH starts; CH attaches it
// via `--fs tag=pt-share,socket=<jailDir>/virtiofs.sock`. The guest
// mounts it at /mnt/pt-share via pt-init.
//
// We use --sandbox=none (no chroot/mount-ns) because the share dir is
// already locked down at file-mode level (chmod 0o775, owned by the
// host-agent user). --xattr + --posix-acl give us git-friendly POSIX
// semantics. --cache=auto trades a bit of host RAM for read throughput.

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

// rewriteSnapFsSocket patches a CH snapshot config.json for restore:
//   - fs[*].socket → newSock (dodges the virtiofsd Listener::Drop unlink
//     race documented in startVirtiofsd; CH v52 + virtiofsd 1.x)
//   - memory.mergeable → false (CH v52 rejects mergeable+shared with
//     InvalidSharedMemoryWithMergeable; legacy stop-snaps from v51 host-
//     agents had mergeable=true baked in, which would fail every restore
//     until rewritten)
// Atomic via tmp + rename. Idempotent. No-op fields are skipped silently.
func rewriteSnapFsSocket(cfgPath, newSock string) error {
	b, err := os.ReadFile(cfgPath)
	if err != nil { return fmt.Errorf("read: %w", err) }
	var c map[string]any
	if err := json.Unmarshal(b, &c); err != nil { return fmt.Errorf("parse: %w", err) }
	if mem, ok := c["memory"].(map[string]any); ok { mem["mergeable"] = false }
	if fsList, ok := c["fs"].([]any); ok {
		for _, e := range fsList {
			if m, ok := e.(map[string]any); ok { m["socket"] = newSock }
		}
	}
	out, err := json.Marshal(c)
	if err != nil { return fmt.Errorf("encode: %w", err) }
	tmp := cfgPath + ".new"
	if err := os.WriteFile(tmp, out, 0o600); err != nil { return fmt.Errorf("write tmp: %w", err) }
	return os.Rename(tmp, cfgPath)
}

func startVirtiofsd(sandboxID, jailDir string, cpu, ramMb int) (*exec.Cmd, string, error) {
	shareDir := filepath.Join(jailDir, "share")
	if err := os.MkdirAll(shareDir, 0o775); err != nil { return nil, "", err }
	// Per-restart unique socket path. Avoids a vhost-user Listener::Drop race
	// in CH v52 + virtiofsd 1.x: when v52 tears down the vhost-user channel
	// during snapshot, the old daemon's async Drop runs `fs::remove_file()`
	// on its bound path. If a *new* virtiofsd has already bound the same
	// path by then, the unlink removes the live socket and CH's next restore
	// hits SocketConnect(NotFound) for a full minute before timing out and
	// dying. PR #7908 made the v52 snapshot path emit extra vhost-user
	// traffic that virtiofsd 1.10 doesn't fully understand, which is what
	// surfaces the latent race. Using a fresh filename per call sidesteps
	// it without touching CH or virtiofsd. Caller MUST wire this path into
	// either --fs (cold-boot) or the snapshot config's fs[*].socket field
	// (restore) — otherwise CH won't know where to connect.
	sockPath := filepath.Join(jailDir, fmt.Sprintf("virtiofs-%d.sock", time.Now().UnixNano()))
	cmd, err := spawnVirtiofsdAt(sandboxID, jailDir, shareDir, sockPath, cpu, ramMb)
	if err != nil {
		return nil, "", err
	}
	return cmd, sockPath, nil
}

// spawnVirtiofsdAt launches ONE virtiofsd process bound to the exact sockPath
// given and waits (≤2 s) for the socket to appear. Factored out of
// startVirtiofsd so the supervisor (superviseVirtiofsd) can RE-launch at the
// SAME path CH was told to reconnect to — CH v52 bakes the --fs socket path in
// at boot and, on vhost-user HUP, retries connect()ing to THAT path for 60 s
// (RETRY_INTERVAL=100ms, CONNECT_TIMEOUT=60s in CH's vu_common_ctrl.rs), so a
// fresh listener at the same path is transparently reconnected (proven: a
// respawned virtiofsd logs "Client connected, servicing requests" with no CH
// restart). A rotated path would leave CH connecting to a dead name → NEEDS_RESET.
//
// CGROUP PROTECTION (2026-07-07 virtiofsd-starvation boot failure). virtiofsd
// runs in the SAME pt-vms.slice as its CH (launchVirtiofsd), CPUWeight=200 — so
// a pt-builds.slice CPU-storm can't starve it mid-handshake. When systemd-run is
// unavailable (dev box / slice not loaded) launchVirtiofsd falls back to a bare
// exec.Command so nothing regresses locally.
func spawnVirtiofsdAt(sandboxID, jailDir, shareDir, sockPath string, cpu, ramMb int) (*exec.Cmd, error) {
	cmd := launchVirtiofsd(sandboxID, cpu, ramMb, sockPath, shareDir)
	lg := openLogShared(jailDir, "virtiofsd.log")
	cmd.Stdout, cmd.Stderr = lg, lg
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("virtiofsd start: %w", err)
	}
	// Wait up to 2 s for the socket to appear (virtiofsd is fast — usually
	// <50 ms — but a cold-cache musl binary on a loaded host can be slower).
	for tries := 0; tries < 100; tries++ {
		if _, err := os.Stat(sockPath); err == nil {
			_ = os.Chmod(sockPath, 0o660)
			log.Printf("[host-agent] %s virtiofsd ready (pid=%d, share=%s)", sandboxID, cmd.Process.Pid, shareDir)
			return cmd, nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	// killVirtiofsd (not a bare Kill) so we SIGTERM the group AND reap via
	// Wait — a lone Kill leaves a defunct virtiofsd held by host-agent, and
	// under repeated start-timeouts (loaded host / cold musl) these zombies
	// accumulate as leaked PID-table slots.
	killVirtiofsd(cmd)
	return nil, fmt.Errorf("virtiofsd socket never appeared at %s", sockPath)
}

// superviseVirtiofsd is the DURABLE FIX for the virtiofsd early-exit that the
// guest-boot retry only masks.
//
// ROOT CAUSE (deterministically reproduced 2026-07-08 on node-1): the rust
// virtiofsd (1.10.0 — and every 1.x through 1.14) is a SINGLE-CONNECTION daemon.
// It accepts exactly one vhost-user client, serves it, and the instant that
// client's socket closes it logs "Client disconnected, shutting down" and EXITS
// cleanly (code 0), unlinking its socket via Listener::Drop. It never re-listens
// and has NO CLI flag to stay alive (confirmed against upstream src/main.rs).
// So ANY event that drops CH's vhost-user connection — a transient CH virtio-fs
// worker error/reset at boot, a pause/snapshot teardown, a guest-driver reset —
// terminates virtiofsd. CH v52, by contrast, EXPECTS the backend to survive: on
// EPOLLHUP it reconnects to the same socket path for up to 60 s. With stock
// virtiofsd there's nothing to reconnect to → the fs device goes NEEDS_RESET and
// (at boot, before --vsock binds) the guest never reaches vsock-ready → the 31 s
// timeout → failed-start that the boot retry papers over. This is NOT our CH fork
// (patches touch net.rs/kvm/memory_manager only, never vhost-user/fs) and NOT
// CPU starvation (the pt-vms.slice shield holds under a saturated-CPU storm) — it
// is stock CH-v52 ↔ virtiofsd-1.x impedance mismatch.
//
// THE FIX: give CH the reconnectable backend it already expects. This goroutine
// Wait()s on the daemon; if it exits while the VM is STILL TRACKED AND ALIVE
// (i.e. not a deliberate stop/delete — those remove the vms[] entry first, and
// killVirtiofsd's SIGTERM makes Wait return too, but the entry is already gone),
// it respawns virtiofsd at the SAME sockPath and updates vms[id].virtiofsdCmd so
// stopVM still reaps the live one. CH's built-in ≤60 s reconnect loop re-attaches
// the fresh daemon at the vhost-user transport level (proven end-to-end on node-1:
// kill the daemon under a running VM → supervisor respawns same-path → CH logs
// "Client connected" on the new daemon, CH + guest keep running).
//
// WHY THIS FIXES THE BOOT FAILURE COMPLETELY: at boot the daemon dies DURING CH's
// virtio-fs handshake, BEFORE the guest has mounted the share. The respawn lands
// before CH finishes reconnecting, so CH binds --vsock and the guest mounts
// cleanly against the fresh daemon — vsock-ready, no failed-start, no retry. This
// is the exact window the guest-boot retry was papering over.
//
// BOUNDARY (measured, not oversold): if the daemon dies AFTER the guest has
// actively used an already-mounted /mnt/pt-share (e.g. a mid-life pause/snapshot),
// CH reconnects the TRANSPORT but the guest's virtio-fs FUSE session + virtqueue
// state is tied to the dead daemon and does NOT reset — the mounted share wedges
// until the guest reboots (upstream CH #6931; a fresh daemon has none of the
// pre-death inode/session state). The VM itself stays fully healthy (vsock, exec,
// network all fine) — strictly better than the pre-fix wedge that failed the whole
// boot — but the share is degraded for that VM's remaining uptime. Fully healing
// mid-life death needs an in-VMM fs backend (CH #7250) or a guest-driver reset;
// out of scope here. The boot retry stays as a last-resort net; this makes it fire
// only for non-virtiofs stalls.
//
// Bounded: at most maxRespawns within respawnWindow, so a genuinely broken share
// (e.g. shareDir deleted) can't hot-loop forever — after the budget we stop
// respawning and let the fs device stay reset (the VM itself keeps running; only
// /mnt/pt-share is lost, exactly the pre-fix degraded state but without the CPU
// churn). epoch guards against a stale supervisor from a previous boot of a
// stop→start-reused sandbox id respawning into the new VM.
func superviseVirtiofsd(sandboxID, jailDir, shareDir, sockPath string, cpu, ramMb int, epoch uint64, cmd *exec.Cmd) {
	const (
		maxRespawns   = 5
		respawnWindow = 2 * time.Minute
	)
	var respawns int
	windowStart := time.Now()
	for {
		if cmd == nil || cmd.Process == nil {
			return
		}
		_ = cmd.Wait() // returns on daemon exit (client-disconnect OR our SIGTERM)

		// Is this VM still the live, tracked one we were spawned for? A deliberate
		// stop/delete deletes the vms[] entry (and SIGTERMs the daemon) BEFORE we
		// get here, so we must NOT respawn. A stop→start reused the id for a new VM
		// with a new epoch, so an epoch mismatch means we're stale — bail.
		vmsMu.Lock()
		v, ok := vms[sandboxID]
		live := ok && v != nil && v.epoch == epoch && v.virtiofsdCmd == cmd
		vmsMu.Unlock()
		if !live {
			return // intentional teardown or superseded — nothing to heal
		}

		// Reset the respawn budget once the window has elapsed (steady-state
		// pause/snapshot cycles legitimately restart the daemon over a VM's life).
		if time.Since(windowStart) > respawnWindow {
			windowStart = time.Now()
			respawns = 0
		}
		if respawns >= maxRespawns {
			log.Printf("[host-agent] %s virtiofsd exited %d× in %s — NOT respawning (share degraded, VM still running)",
				sandboxID, respawns, respawnWindow)
			return
		}
		respawns++
		log.Printf("[host-agent] %s virtiofsd exited while VM live — respawning at %s (reconnect #%d) so CH re-attaches the vhost-user backend",
			sandboxID, sockPath, respawns)

		newCmd, err := spawnVirtiofsdAt(sandboxID, jailDir, shareDir, sockPath, cpu, ramMb)
		if err != nil {
			log.Printf("[host-agent] %s virtiofsd respawn failed (share stays down until next event): %v", sandboxID, err)
			return
		}
		// Publish the new handle so stopVM/releaseDeadVM reap the LIVE daemon, then
		// loop to Wait() on it. Re-check liveness under the lock to avoid racing a
		// teardown that landed during spawnVirtiofsdAt — if we lost the race, kill
		// the daemon we just made and exit.
		vmsMu.Lock()
		v, ok = vms[sandboxID]
		if ok && v != nil && v.epoch == epoch {
			v.virtiofsdCmd = newCmd
			vmsMu.Unlock()
			cmd = newCmd
			continue
		}
		vmsMu.Unlock()
		killVirtiofsd(newCmd)
		return
	}
}

// killVirtiofsd terminates the per-sandbox virtio-fs daemon. SIGTERM the
// process group first (covers any helper threads), wait up to 500 ms,
// SIGKILL if still alive. Idempotent + no-op on nil.
func killVirtiofsd(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil { return }
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	done := make(chan struct{})
	go func() { _, _ = cmd.Process.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(500 * time.Millisecond):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
	}
}
