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
	// CGROUP PROTECTION (root cause of the 2026-07-07 virtiofsd-starvation boot
	// failure). Until this, virtiofsd ran as a bare exec.Command → it inherited
	// the host-agent's OWN cgroup (/system.slice/platinum-host-agent.service):
	// nice 0, CPUWeight=100, NO CPU protection. CH is scoped into pt-vms.slice
	// (launchCH) which has CPUWeight=10000, but virtiofsd sat OUTSIDE that shield.
	// A podman template-build CPU-storm then starved virtiofsd of CPU → CH v52
	// stalled on the virtio-fs vhost-user handshake BEFORE binding the --vsock
	// socket → the guest never became vsock-ready → 31s timeout → failed-start.
	// (SIGSTOP causation test confirmed: pausing virtiofsd reproduces the exact
	// hang; #71's ionice is disk-only and never touched CPU.)
	//
	// Fix: launch virtiofsd in the SAME pt-vms.slice as its CH process, mirroring
	// launchCH — so the build slice (pt-builds.slice, weight 100) can never win
	// CPU against the VM workload's virtiofsd. When systemd-run is unavailable
	// (dev box / slice not loaded) we fall back to a bare exec.Command exactly as
	// launchCH does, so nothing regresses locally.
	cmd := launchVirtiofsd(sandboxID, cpu, ramMb, sockPath, shareDir)
	lg := openLogShared(jailDir, "virtiofsd.log")
	cmd.Stdout, cmd.Stderr = lg, lg
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, "", fmt.Errorf("virtiofsd start: %w", err)
	}
	// Wait up to 2 s for the socket to appear (virtiofsd is fast — usually
	// <50 ms — but a cold-cache musl binary on a loaded host can be slower).
	for tries := 0; tries < 100; tries++ {
		if _, err := os.Stat(sockPath); err == nil {
			_ = os.Chmod(sockPath, 0o660)
			log.Printf("[host-agent] %s virtiofsd ready (pid=%d, share=%s)", sandboxID, cmd.Process.Pid, shareDir)
			return cmd, sockPath, nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	// killVirtiofsd (not a bare Kill) so we SIGTERM the group AND reap via
	// Wait — a lone Kill leaves a defunct virtiofsd held by host-agent, and
	// under repeated start-timeouts (loaded host / cold musl) these zombies
	// accumulate as leaked PID-table slots.
	killVirtiofsd(cmd)
	return nil, "", fmt.Errorf("virtiofsd socket never appeared at %s", sockPath)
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
