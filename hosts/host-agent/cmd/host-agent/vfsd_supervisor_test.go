package main

// Durable-fix test for the virtiofsd early-exit (superviseVirtiofsd in share.go).
//
// Root cause (deterministically reproduced 2026-07-08 on node-1): the rust
// virtiofsd is a SINGLE-connection daemon — it exits (code 0, "Client
// disconnected, shutting down") the instant its vhost-user client closes the
// socket, and never re-listens. CH v52 expects a reconnectable backend and, on
// EPOLLHUP, reconnects to the SAME socket path for up to 60s. With stock
// virtiofsd there's nothing to reconnect to, so the fs device wedges.
//
// The fix supervises the daemon: when it exits while its VM is still tracked,
// respawn it at the SAME socket path so CH's built-in reconnect re-attaches.
//
// This test proves the supervisor half end-to-end WITHOUT a full VM: it spawns a
// real virtiofsd (the deployed binary), fakes CH by connecting a raw unix socket
// then closing it (which makes virtiofsd exit exactly as a real disconnect
// would), and asserts the supervisor respawns a fresh daemon bound to the same
// path. Requires the virtiofsd binary; skipped where it's absent (CI/dev laptop).
//
// Run on a host with virtiofsd:  go test -run TestVirtiofsdSupervisor -v ./cmd/host-agent/

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func virtiofsdBinary() string {
	for _, p := range []string{"/usr/local/bin/virtiofsd", "/usr/libexec/virtiofsd"} {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

// waitSock returns true once path is a bound socket, false after timeout.
func waitSock(path string, d time.Duration) bool {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if fi, err := os.Stat(path); err == nil && fi.Mode()&os.ModeSocket != 0 {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return false
}

// TestVirtiofsdBareExitOnDisconnect PROVES the root cause: virtiofsd exits the
// instant its (only) client disconnects. This is the failure the supervisor heals.
func TestVirtiofsdBareExitOnDisconnect(t *testing.T) {
	bin := virtiofsdBinary()
	if bin == "" {
		t.Skip("virtiofsd binary not present")
	}
	// Force the dev fallback path in launchVirtiofsd (bare exec, no systemd-run)
	// so the test doesn't depend on pt-vms.slice being loaded.
	saved := useSystemdRun
	useSystemdRun = false
	defer func() { useSystemdRun = saved }()

	jail := t.TempDir()
	share := filepath.Join(jail, "share")
	_ = os.MkdirAll(share, 0o775)
	sock := filepath.Join(jail, "vfs.sock")

	cmd, err := spawnVirtiofsdAt("test", jail, share, sock, 2, 2048)
	if err != nil {
		t.Fatalf("spawn virtiofsd: %v", err)
	}
	defer killVirtiofsd(cmd)
	if !waitSock(sock, 2*time.Second) {
		t.Fatalf("virtiofsd never bound %s", sock)
	}

	// Fake CH: connect, then close — exactly the disconnect that kills virtiofsd.
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	time.Sleep(200 * time.Millisecond)
	_ = c.Close()

	// Assert virtiofsd exits (and Listener::Drop unlinks the socket).
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select {
	case <-done:
		// exited — the bug, as expected
	case <-time.After(3 * time.Second):
		t.Fatalf("virtiofsd did NOT exit on client disconnect — root-cause assumption broke")
	}
	if waitSock(sock, 200*time.Millisecond) {
		t.Errorf("expected socket unlinked after virtiofsd exit; still present")
	}
}

// TestVirtiofsdSupervisorRespawns PROVES the fix: with the supervisor running,
// a client disconnect (virtiofsd exit) triggers a respawn at the SAME path, so a
// fresh daemon is listening for CH to reconnect to.
func TestVirtiofsdSupervisorRespawns(t *testing.T) {
	bin := virtiofsdBinary()
	if bin == "" {
		t.Skip("virtiofsd binary not present")
	}
	saved := useSystemdRun
	useSystemdRun = false
	defer func() { useSystemdRun = saved }()

	sandboxID := "test-sup"
	jail := t.TempDir()
	share := filepath.Join(jail, "share")
	_ = os.MkdirAll(share, 0o775)
	sock := filepath.Join(jail, "vfs.sock")

	cmd, err := spawnVirtiofsdAt(sandboxID, jail, share, sock, 2, 2048)
	if err != nil {
		t.Fatalf("spawn virtiofsd: %v", err)
	}
	if !waitSock(sock, 2*time.Second) {
		t.Fatalf("virtiofsd never bound %s", sock)
	}

	// Register a live vmEntry so the supervisor's liveness gate passes, exactly
	// as startVM would.
	const epoch = 1
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{virtiofsdCmd: cmd, jailDir: jail, epoch: epoch}
	vmsMu.Unlock()
	defer func() {
		vmsMu.Lock()
		if v := vms[sandboxID]; v != nil {
			killVirtiofsd(v.virtiofsdCmd)
		}
		delete(vms, sandboxID)
		vmsMu.Unlock()
	}()

	go superviseVirtiofsd(sandboxID, jail, share, sock, 2, 2048, epoch, cmd)

	pidOf := func() int {
		vmsMu.Lock()
		defer vmsMu.Unlock()
		if v := vms[sandboxID]; v != nil && v.virtiofsdCmd != nil && v.virtiofsdCmd.Process != nil {
			return v.virtiofsdCmd.Process.Pid
		}
		return 0
	}
	pid1 := pidOf()

	// Fake CH connect+disconnect → virtiofsd exits → supervisor must respawn.
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	time.Sleep(150 * time.Millisecond)
	_ = c.Close()

	// Within a couple seconds the supervisor should have a NEW daemon listening
	// at the SAME path with a DIFFERENT pid.
	deadline := time.Now().Add(5 * time.Second)
	var pid2 int
	for time.Now().Before(deadline) {
		if waitSock(sock, 100*time.Millisecond) {
			pid2 = pidOf()
			if pid2 != 0 && pid2 != pid1 {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !waitSock(sock, 200*time.Millisecond) {
		t.Fatalf("supervisor did NOT respawn virtiofsd — socket %s absent", sock)
	}
	if pid2 == 0 || pid2 == pid1 {
		t.Fatalf("expected a NEW virtiofsd pid after respawn (pid1=%d pid2=%d)", pid1, pid2)
	}
	t.Logf("supervisor respawned virtiofsd at same path: pid %d -> %d (CH's reconnect would re-attach here)", pid1, pid2)

	// And a SECOND disconnect must be healed too (steady-state pause cycles).
	c2, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("second dial: %v", err)
	}
	time.Sleep(150 * time.Millisecond)
	_ = c2.Close()
	deadline = time.Now().Add(5 * time.Second)
	var pid3 int
	for time.Now().Before(deadline) {
		if waitSock(sock, 100*time.Millisecond) {
			pid3 = pidOf()
			if pid3 != 0 && pid3 != pid2 {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if pid3 == 0 || pid3 == pid2 {
		t.Fatalf("supervisor did not heal the SECOND disconnect (pid2=%d pid3=%d)", pid2, pid3)
	}
	t.Logf("second disconnect healed: pid %d -> %d", pid2, pid3)
}

// TestVirtiofsdSupervisorStopsOnDeliberateTeardown PROVES the supervisor does
// NOT respawn when the VM is intentionally stopped (vms[] entry removed first,
// mirroring teardownVM) — otherwise a stop would leak an orphan daemon.
func TestVirtiofsdSupervisorStopsOnDeliberateTeardown(t *testing.T) {
	bin := virtiofsdBinary()
	if bin == "" {
		t.Skip("virtiofsd binary not present")
	}
	saved := useSystemdRun
	useSystemdRun = false
	defer func() { useSystemdRun = saved }()

	sandboxID := "test-teardown"
	jail := t.TempDir()
	share := filepath.Join(jail, "share")
	_ = os.MkdirAll(share, 0o775)
	sock := filepath.Join(jail, "vfs.sock")

	cmd, err := spawnVirtiofsdAt(sandboxID, jail, share, sock, 2, 2048)
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	if !waitSock(sock, 2*time.Second) {
		t.Fatalf("virtiofsd never bound")
	}
	const epoch = 7
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{virtiofsdCmd: cmd, jailDir: jail, epoch: epoch}
	vmsMu.Unlock()

	pid1 := cmd.Process.Pid
	supDone := make(chan struct{})
	go func() { superviseVirtiofsd(sandboxID, jail, share, sock, 2, 2048, epoch, cmd); close(supDone) }()

	// Deliberate teardown: delete the entry BEFORE killing (as teardownVM does).
	vmsMu.Lock()
	delete(vms, sandboxID)
	vmsMu.Unlock()
	killVirtiofsd(cmd)

	// Supervisor must return (not respawn) — the entry is gone.
	select {
	case <-supDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("supervisor did not exit on deliberate teardown (would have orphaned a daemon)")
	}
	// No RESPAWNED daemon should exist. Check for a *new* process bound to the
	// path (a different pid than the killed one) rather than the socket file,
	// which the killed daemon's async Listener::Drop can leave lingering briefly.
	time.Sleep(300 * time.Millisecond)
	if p := pidBoundToSock(sock); p != 0 && p != pid1 {
		t.Errorf("supervisor respawned a daemon (pid=%d, orig=%d) after a deliberate stop — leak", p, pid1)
	}
}

// pidBoundToSock returns the pid of a virtiofsd whose <sock>.pid file exists and
// names a live process, else 0. virtiofsd writes <socket-path>.pid on start.
func pidBoundToSock(sock string) int {
	b, err := os.ReadFile(sock + ".pid")
	if err != nil {
		return 0
	}
	var pid int
	if _, err := fmt.Sscan(strings.TrimSpace(string(b)), &pid); err != nil || pid <= 0 {
		return 0
	}
	// alive?
	if p, err := os.FindProcess(pid); err == nil && p.Signal(nil) == nil {
		return pid
	}
	return 0
}
