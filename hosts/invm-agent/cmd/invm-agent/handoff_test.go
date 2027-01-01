package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// The upgrade path is the one place in this binary where a mistake is
// unrecoverable: the agent is the ONLY way into a guest, so installing
// something that cannot run means the sandbox is gone — no shell, no files, no
// exec, nothing short of destroying the VM. Everything below tests the gates
// that stand between a staged file and that outcome, plus the state handover
// that has to survive the execve.
//
// The execve itself IS tested, by re-exec'ing the test binary the way the agent
// re-execs itself (TestHandoffExecveRoundTrip). What is not covered in-process
// is the last mile that needs an installed agent and a vsock listener: renaming
// over os.Executable() and adopting the listening socket. See the t.Skip'd test
// at the bottom for the recipe against a real sandbox.

// ───────────────────── verification gates ─────────────────────

func sha256Of(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// stageFile copies src into a temp dir so a test can chmod/rename it freely.
// The BASENAME is preserved: on Debian/Ubuntu /bin/echo is a coreutils
// multi-call binary that dispatches on argv[0] and answers "unknown program"
// under any other name — which would look like a failed version probe.
func stageFile(t *testing.T, src string) string {
	t.Helper()
	b, err := os.ReadFile(src)
	if err != nil {
		t.Skipf("%s unavailable on this image: %v", src, err)
	}
	dst := filepath.Join(t.TempDir(), filepath.Base(src))
	if err := os.WriteFile(dst, b, 0o644); err != nil {
		t.Fatalf("stage: %v", err)
	}
	return dst
}

func TestVerifyStagedAgentAcceptsARealBinary(t *testing.T) {
	// /bin/echo is the most portable "real ELF that exits 0 and prints
	// something for any argument" available inside a guest image.
	staged := stageFile(t, "/bin/echo")
	version, err := verifyStagedAgent(staged, sha256Of(t, staged))
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if version == "" {
		t.Fatal("accepted a binary but reported no version")
	}
	// write_file stages 0644; the binary must have been made executable, or the
	// rename would install something the kernel refuses to exec.
	fi, err := os.Stat(staged)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if fi.Mode()&0o111 == 0 {
		t.Fatalf("staged binary left non-executable (mode %v)", fi.Mode())
	}
}

func TestVerifyStagedAgentRejectsSHA256Mismatch(t *testing.T) {
	staged := stageFile(t, "/bin/echo")
	good := sha256Of(t, staged)
	// Flip one hex digit: this is what a truncated or interrupted write_file
	// looks like, and it is by far the likeliest corruption in practice.
	bad := strings.Replace(good, string(good[0]), "0", 1)
	if bad == good {
		bad = "1" + good[1:]
	}
	if _, err := verifyStagedAgent(staged, bad); err == nil {
		t.Fatal("accepted a binary whose digest did not match")
	} else if !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("wrong error for a digest mismatch: %v", err)
	}
	// An empty digest is not "no opinion" — it is a caller that forgot the
	// check, and accepting it would defeat the gate entirely.
	if _, err := verifyStagedAgent(staged, ""); err == nil {
		t.Fatal("accepted an empty sha256")
	}
}

func TestVerifyStagedAgentRejectsNonELF(t *testing.T) {
	dir := t.TempDir()
	// The realistic case: the caller staged a shell script, or an HTML error
	// page it downloaded from a proxy that intercepted the release URL.
	script := filepath.Join(dir, "not-an-elf")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho 0.1.0\n"), 0o755); err != nil {
		t.Fatalf("write: %v", err)
	}
	if _, err := verifyStagedAgent(script, sha256Of(t, script)); err == nil {
		t.Fatal("accepted a shell script as the agent binary")
	} else if !strings.Contains(err.Error(), "ELF") {
		t.Fatalf("wrong error for a non-ELF file: %v", err)
	}
	if _, err := verifyStagedAgent(filepath.Join(dir, "missing"), strings.Repeat("0", 64)); err == nil {
		t.Fatal("accepted a path that does not exist")
	}
	if _, err := verifyStagedAgent("", strings.Repeat("0", 64)); err == nil {
		t.Fatal("accepted an empty path")
	}
}

func TestVerifyStagedAgentRejectsUnrunnableELF(t *testing.T) {
	// Valid magic, garbage body: exactly what a binary for the wrong
	// architecture looks like to a magic-byte check, and exactly what the
	// `--version` probe exists to catch.
	dir := t.TempDir()
	fake := filepath.Join(dir, "wrong-arch")
	body := append([]byte{0x7f, 'E', 'L', 'F'}, []byte(strings.Repeat("\x00garbage", 32))...)
	if err := os.WriteFile(fake, body, 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	_, err := verifyStagedAgent(fake, sha256Of(t, fake))
	if err == nil {
		t.Fatal("accepted an ELF that cannot be executed")
	}
	if !strings.Contains(err.Error(), "version probe") {
		t.Fatalf("wrong error for an unrunnable binary: %v", err)
	}
}

// prepareAgentUpgrade must make no changes at all when verification fails: the
// installed agent stays exactly as it was, and the staged file is still where
// the caller put it.
func TestPrepareAgentUpgradeRejectsWithoutInstalling(t *testing.T) {
	staged := stageFile(t, "/bin/echo")
	out, commit, abort := prepareAgentUpgrade(req{Path: staged, SHA256: strings.Repeat("0", 64)})
	if out.OK || commit != nil {
		t.Fatalf("bad digest produced ok=%v commit=%v", out.OK, commit != nil)
	}
	// Nothing was cleared, so there is nothing to roll back either: a rejection
	// that hands back an abort would tempt a caller into un-setting FD_CLOEXEC
	// on descriptors that never had it cleared.
	if abort != nil {
		t.Fatal("a rejected upgrade returned a rollback")
	}
	if _, err := os.Stat(staged); err != nil {
		t.Fatalf("staged file was consumed despite the rejection: %v", err)
	}
	self, err := os.Executable()
	if err != nil {
		t.Skipf("cannot resolve own path: %v", err)
	}
	if fi, err := os.Stat(self); err != nil || fi.Size() == 0 {
		t.Fatalf("running binary damaged by a rejected upgrade: %v", err)
	}
	// No path at all is a caller bug, not a reason to touch anything.
	if out, commit, _ := prepareAgentUpgrade(req{}); out.OK || commit != nil {
		t.Fatalf("empty request accepted: %+v", out)
	}
}

// ───────────────────── installing across a filesystem boundary ─────────────

// useInstallPath points the upgrade at a fake "installed agent" for the
// duration of a test, and returns the restore.
//
// Without it no test could observe a SUCCESSFUL install: prepareAgentUpgrade
// renames over os.Executable(), which here is the running test binary that the
// rest of the suite is executing from.
func useInstallPath(t *testing.T, path string) func() {
	t.Helper()
	saved := agentInstallPath
	agentInstallPath = func() (string, error) { return path, nil }
	return func() { agentInstallPath = saved }
}

// stageOnAnotherFilesystem writes a real, runnable ELF somewhere that is NOT
// the filesystem installDir lives on — which is the situation every caller
// actually hits, because /tmp in a guest is a tmpfs while the agent lives on
// the root disk. /dev/shm is a tmpfs on every Linux image.
func stageOnAnotherFilesystem(t *testing.T, installDir string) string {
	t.Helper()
	src, err := os.ReadFile("/bin/echo")
	if err != nil {
		t.Skipf("/bin/echo unavailable: %v", err)
	}
	// Own directory so the BASENAME can be preserved: on Debian/Ubuntu /bin/echo
	// is a coreutils multi-call binary that dispatches on argv[0] and answers
	// "unknown program" under any other name — which the version probe reports
	// as a failed upgrade, i.e. this test would fail for a reason that has
	// nothing to do with filesystems.
	dir := filepath.Join("/dev/shm", fmt.Sprintf("pt-upgrade-stage-%d-%d", os.Getpid(), time.Now().UnixNano()))
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Skipf("/dev/shm unavailable: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	staged := filepath.Join(dir, filepath.Base("/bin/echo"))
	// 0644 on purpose: that is what write_file produces, and making the staged
	// file executable is verifyStagedAgent's job.
	if err := os.WriteFile(staged, src, 0o644); err != nil {
		t.Skipf("/dev/shm unavailable: %v", err)
	}
	same, err := sameFilesystem(staged, installDir)
	if err != nil {
		t.Fatalf("sameFilesystem: %v", err)
	}
	if same {
		t.Skipf("%s and /dev/shm are one filesystem here — nothing cross-device to test", installDir)
	}
	return staged
}

// THE DEFECT, from a live sandbox: staging the new binary to /tmp — which is
// where write_file and the CP's files API naturally put it — then calling
// agent_upgrade failed with
//
//	staged binary must be on the same filesystem as /usr/local/bin/invm-agent
//
// /tmp is a tmpfs and rename(2) cannot cross a filesystem. The check was right
// and useless: it made every caller responsible for the guest's mount layout,
// which neither the CP nor an SDK can know. The agent handles it now.
func TestUpgradeAcceptsABinaryStagedOnAnotherFilesystem(t *testing.T) {
	resetProcRegistry(t)
	installDir := t.TempDir()
	install := filepath.Join(installDir, "invm-agent")
	if err := os.WriteFile(install, []byte("the agent we are replacing\n"), 0o755); err != nil {
		t.Fatalf("seed install path: %v", err)
	}
	defer useInstallPath(t, install)()

	staged := stageOnAnotherFilesystem(t, installDir)
	want, err := os.ReadFile(staged)
	if err != nil {
		t.Fatalf("read staged: %v", err)
	}
	wantSHA := sha256Of(t, staged)

	out, commit, abort := prepareAgentUpgrade(req{Path: staged, SHA256: wantSHA})
	if !out.OK {
		t.Fatalf("cross-filesystem staging rejected: %q", out.Error)
	}
	if commit == nil || abort == nil {
		t.Fatalf("ok:true without a commit/abort pair (commit=%v abort=%v)", commit != nil, abort != nil)
	}
	if out.AgentVersion == "" {
		t.Error("no agent_version reported for an accepted upgrade")
	}
	// Roll back instead of exec'ing: abort() is exactly what handle() runs when
	// the reply cannot be written. It restores FD_CLOEXEC and drops the state
	// file; it deliberately does NOT un-install, because by then the new binary
	// is legitimately on disk and the old image simply keeps serving.
	abort()

	got, err := os.ReadFile(install)
	if err != nil {
		t.Fatalf("read installed: %v", err)
	}
	if string(got) != string(want) {
		t.Fatalf("installed %d bytes, staged had %d — the copy did not land", len(got), len(want))
	}
	fi, err := os.Stat(install)
	if err != nil {
		t.Fatalf("stat installed: %v", err)
	}
	// 0755, not the 0600 os.CreateTemp hands out: an agent the kernel refuses to
	// exec is an unrecoverable sandbox.
	if fi.Mode().Perm() != 0o755 {
		t.Fatalf("installed agent mode %v, want 0755", fi.Mode().Perm())
	}
	if _, err := os.Stat(staged); !os.IsNotExist(err) {
		t.Errorf("staged file survived a successful install (%v) — /tmp is a tmpfs, that is guest RAM", err)
	}
	leftovers, _ := filepath.Glob(filepath.Join(installDir, ".invm-agent-upgrade-*"))
	if len(leftovers) > 0 {
		t.Errorf("temp left in the install dir after success: %v", leftovers)
	}
}

// Same-filesystem staging still goes through a hash-while-copying descriptor.
// Renaming the caller's pathname directly would let another guest process swap
// it after verification and install bytes the digest gate never saw.
func TestUpgradeRehashesOnTheSameFilesystem(t *testing.T) {
	resetProcRegistry(t)
	installDir := t.TempDir()
	install := filepath.Join(installDir, "invm-agent")
	if err := os.WriteFile(install, []byte("old\n"), 0o755); err != nil {
		t.Fatalf("seed install path: %v", err)
	}
	defer useInstallPath(t, install)()

	src, err := os.ReadFile("/bin/echo")
	if err != nil {
		t.Skipf("/bin/echo unavailable: %v", err)
	}
	// Basename preserved for the same coreutils reason as above: the version
	// probe runs the staged file as-is, before anything is renamed.
	staged := filepath.Join(installDir, filepath.Base("/bin/echo"))
	if err := os.WriteFile(staged, src, 0o644); err != nil {
		t.Fatalf("stage: %v", err)
	}
	out, _, abort := prepareAgentUpgrade(req{Path: staged, SHA256: sha256Of(t, staged)})
	if !out.OK {
		t.Fatalf("same-filesystem upgrade rejected: %q", out.Error)
	}
	abort()
	// One entry left: the installed agent. The verified temp was renamed into it
	// and the caller's staged pathname was consumed after the safe copy.
	entries, err := os.ReadDir(installDir)
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "invm-agent" {
		names := []string{}
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("install dir holds %v, want just the installed agent", names)
	}
	if got, _ := os.ReadFile(install); string(got) != string(src) {
		t.Fatal("verified copy did not install the staged bytes")
	}
}

// The copy is hashed on the SAME-filesystem path too. That is the regression:
// the old fast path returned the caller's pathname directly and never compared
// its current bytes with the digest already verified.
func TestSameFilesystemStageRejectsAFileThatChangedAfterVerification(t *testing.T) {
	installDir := t.TempDir()
	install := filepath.Join(installDir, "invm-agent")
	staged := filepath.Join(installDir, "staged-agent")
	// Whatever the caller verified, this is not it.
	if err := os.WriteFile(staged, []byte("swapped out from under the upgrade"), 0o644); err != nil {
		t.Fatalf("rewrite staged: %v", err)
	}
	_, _, err := stageIntoInstallDir(staged, install, strings.Repeat("a", 64))
	if err == nil {
		t.Fatal("copied a file whose bytes did not match the verified digest")
	}
	if !strings.Contains(err.Error(), "changed during install") {
		t.Fatalf("unhelpful error: %v", err)
	}
	leftovers, _ := filepath.Glob(filepath.Join(installDir, ".invm-agent-upgrade-*"))
	if len(leftovers) > 0 {
		t.Fatalf("rejected copy left its temp behind: %v", leftovers)
	}
}

// An upgrade that gets as far as clearing FD_CLOEXEC and then does NOT exec
// must put every flag back.
//
// The failure this guards is not a descriptor leak, it is a privilege leak: a
// pipe or a listening socket without FD_CLOEXEC is inherited by every process
// the agent forks afterwards, so an abandoned upgrade would hand the next
// `exec` the customer runs a live handle on the agent's own vsock control
// channel. Both the rename failure below and handle()'s "the reply never left"
// path go through the same rollback.
func TestUpgradeRollbackRestoresCloexec(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	p := procReg.get(r.Handle)
	p.mu.Lock()
	fds := []int{fdNumberOf(p.stdin), fdNumberOf(p.stdoutR), fdNumberOf(p.stderrR)}
	p.mu.Unlock()
	for _, fd := range fds {
		if fd < 0 {
			t.Fatalf("live pipe reported as fd %d", fd)
		}
	}

	// Everything verifies, everything is captured, and then the INSTALL fails.
	// The install path is pointed at a directory, so the final rename(2) returns
	// EISDIR — a failure that lands after the copy, which is the only shape of
	// install failure that can leave BOTH cleared CLOEXEC flags and a temp file
	// behind. (It used to be a cross-device rename; that no longer fails, which
	// is the point of the fix this test now sits next to.)
	installDir := t.TempDir()
	blocked := filepath.Join(installDir, "not-a-file")
	if err := os.Mkdir(blocked, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	restore := useInstallPath(t, blocked)
	defer restore()

	staged := stageOnAnotherFilesystem(t, installDir)
	out, commit, _ := prepareAgentUpgrade(req{Path: staged, SHA256: sha256Of(t, staged)})
	if out.OK {
		t.Fatalf("renaming over a directory unexpectedly succeeded (commit=%v)", commit != nil)
	}
	// The temp the copy created must be gone. A leaked one is a whole agent
	// binary sitting on the guest's root filesystem after a FAILED upgrade.
	leftovers, _ := filepath.Glob(filepath.Join(installDir, ".invm-agent-upgrade-*"))
	if len(leftovers) > 0 {
		t.Errorf("failed install left its temp behind: %v", leftovers)
	}
	// …and the caller's staged file is still where the caller put it, so it can
	// retry without re-uploading several MiB over vsock.
	if _, err := os.Stat(staged); err != nil {
		t.Errorf("staged file consumed by a failed install: %v", err)
	}
	for _, fd := range fds {
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
		if err != nil {
			t.Fatalf("fcntl %d: %v", fd, err)
		}
		if flags&unix.FD_CLOEXEC == 0 {
			t.Errorf("fd %d left inheritable after a failed upgrade", fd)
		}
	}
	// The state file describes fds of a handover that never happened; leaving
	// it lets a later cold boot with a stale env var adopt numbers that mean
	// something else entirely.
	for _, dir := range []string{"/run", "/tmp"} {
		leftovers, _ := filepath.Glob(filepath.Join(dir, "pt-agent-handoff-*.json"))
		if len(leftovers) > 0 {
			t.Errorf("state file left behind after a failed upgrade: %v", leftovers)
		}
	}
}

// Only one agent_upgrade may be in flight. Two callers share one state-file
// path (it is named after the pid), so the second overwrites the first's state
// and — if its own rename then fails — deletes it and puts FD_CLOEXEC back on
// descriptors the first upgrade is about to exec through, handing the new image
// nothing.
func TestConcurrentUpgradesAreRefused(t *testing.T) {
	if !upgradeGate.enter() {
		t.Fatal("gate was already held at the start of the test")
	}
	defer upgradeGate.leave()
	staged := stageFile(t, "/bin/echo")
	out, commit, abort := prepareAgentUpgrade(req{Path: staged, SHA256: sha256Of(t, staged)})
	if out.OK || commit != nil || abort != nil {
		t.Fatalf("a second concurrent upgrade was admitted: %+v", out)
	}
	if !strings.Contains(out.Error, "already in progress") {
		t.Fatalf("unhelpful error for a concurrent upgrade: %q", out.Error)
	}
	// A refusal must not consume the staged binary, and must not have touched
	// the running one.
	if _, err := os.Stat(staged); err != nil {
		t.Fatalf("staged file consumed by a refused upgrade: %v", err)
	}
}

// The gate must be released by every path that does not exec, or the guest can
// never be upgraded again without a reboot.
func TestUpgradeGateIsReleasedOnFailure(t *testing.T) {
	staged := stageFile(t, "/bin/echo")
	for i := 0; i < 3; i++ {
		if out, _, _ := prepareAgentUpgrade(req{Path: staged, SHA256: strings.Repeat("0", 64)}); !strings.Contains(out.Error, "sha256") {
			t.Fatalf("attempt %d: %+v — the gate is stuck", i, out)
		}
	}
	if !upgradeGate.enter() {
		t.Fatal("gate still held after failed upgrades")
	}
	upgradeGate.leave()
}

// An adoption that FAILS must not leave the inherited descriptors inheritable.
// The outgoing image cleared FD_CLOEXEC on all of them; if the new image bails
// before adopting (corrupt state file, a version it does not understand) they
// stay open and stay inheritable, so the next process the agent forks gets the
// old agent's pipes — and, on a real handover, its vsock listener.
func TestFailedAdoptionSealsInheritedFDs(t *testing.T) {
	// A descriptor that looks exactly like one handed across an execve: open,
	// and deliberately NOT close-on-exec.
	rd, wr, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	defer rd.Close()
	defer wr.Close()
	fd := fdNumberOf(rd)
	if fd < 0 {
		t.Fatal("could not resolve the pipe fd")
	}
	if err := setCloexec(fd, false); err != nil {
		t.Fatalf("clear cloexec: %v", err)
	}

	// A state file the new image cannot use.
	bad := filepath.Join(t.TempDir(), "state.json")
	if err := os.WriteFile(bad, []byte(`{"version":9999}`), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	t.Setenv(handoffEnv, bad)
	if l, err := adoptHandoff(); err == nil || l != nil {
		t.Fatalf("a state file from an unknown version was adopted: listener=%v err=%v", l, err)
	}

	flags, ferr := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
	if ferr != nil {
		t.Fatalf("fcntl: %v", ferr)
	}
	if flags&unix.FD_CLOEXEC == 0 {
		t.Fatalf("fd %d left inheritable after a failed adoption", fd)
	}
	// Sealing must not have CLOSED anything — the agent's own descriptors go
	// through the same sweep.
	if _, err := wr.Write([]byte("x")); err != nil {
		t.Fatalf("sealing closed a live descriptor: %v", err)
	}
	buf := make([]byte, 1)
	if _, err := rd.Read(buf); err != nil || buf[0] != 'x' {
		t.Fatalf("sealing damaged a live descriptor: %v", err)
	}
}

// captureHandoffState must not disturb the descriptors it reads. os.File.Fd()
// does: it deregisters the file from the runtime poller and makes it blocking
// for good. That is harmless when the exec follows, and a lasting degradation
// of a still-running agent when the upgrade is rejected instead.
func TestCaptureHandoffStateLeavesFDsAlone(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	p := procReg.get(r.Handle)
	p.mu.Lock()
	f := p.stdoutR
	p.mu.Unlock()
	rc, err := f.SyscallConn()
	if err != nil {
		t.Fatalf("syscallconn: %v", err)
	}
	statusFlags := func() int {
		var fl int
		_ = rc.Control(func(fd uintptr) { fl, _ = unix.FcntlInt(fd, unix.F_GETFL, 0) })
		return fl
	}
	before := statusFlags()
	if before&unix.O_NONBLOCK == 0 {
		t.Skip("pipe was already blocking on this runtime — nothing to preserve")
	}
	if st := captureHandoffState(-1); len(st.Procs) != 1 || st.Procs[0].StdoutFD < 0 {
		t.Fatalf("capture did not record the live pipe: %+v", st.Procs)
	}
	if after := statusFlags(); after&unix.O_NONBLOCK == 0 {
		t.Fatalf("capture put the pipe back into blocking mode (%#o → %#o)", before, after)
	}
}

// ───────────────────── state file ─────────────────────

func TestHandoffStateRoundTrip(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-c", "printf 'out-bytes'; printf 'err-bytes' 1>&2; exit 3"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	// Read a page of logs first, so the round-trip has a non-zero offset to
	// preserve — the reason ring CONTENTS travel with the state at all.
	page := doProcLogs(req{Handle: r.Handle, Limit: 3})
	if page.StdoutOffset != 3 {
		t.Fatalf("stdout_offset %d, want 3", page.StdoutOffset)
	}

	st := captureHandoffState(-1)
	if len(st.Procs) != 1 {
		t.Fatalf("captured %d procs, want 1", len(st.Procs))
	}
	blob, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var back handoffState
	if err := json.Unmarshal(blob, &back); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if back.Version != handoffStateVersion {
		t.Fatalf("state version %d", back.Version)
	}
	hp := back.Procs[0]
	if hp.Handle != r.Handle || hp.Pid != r.Pid || hp.Running || hp.ExitCode != 3 {
		t.Fatalf("proc record did not survive the round trip: %+v", hp)
	}
	if string(hp.StdoutData) != "out-bytes" || string(hp.StderrData) != "err-bytes" {
		t.Fatalf("ring contents lost: out=%q err=%q", hp.StdoutData, hp.StderrData)
	}

	// Adopt into a clean registry — the fds are cleared first because within a
	// SINGLE process the original record still owns them, and handing the same
	// numbers to a second *os.File would make one Close hit an unrelated file.
	// Across a real execve the old owners no longer exist, which is the whole
	// point of passing numbers rather than contents.
	hp.StdinFD, hp.StdoutFD, hp.StderrFD, hp.PTYFD = -1, -1, -1, -1
	resetProcRegistry(t)
	adoptProc(hp)

	adopted := procReg.get(r.Handle)
	if adopted == nil {
		t.Fatal("handle did not survive the handover — handles are contractually stable")
	}
	// The caller's offset from BEFORE the handover must still address the same
	// bytes after it.
	cont := doProcLogs(req{Handle: r.Handle, Offset: page.StdoutOffset})
	got, err := base64.StdEncoding.DecodeString(cont.Stdout)
	if err != nil {
		t.Fatalf("stdout not base64: %v", err)
	}
	if string(got) != "-bytes" {
		t.Fatalf("continuation after handover returned %q, want %q", got, "-bytes")
	}
	if wireBool(t, cont.Running, "running") || cont.ExitCode != 3 {
		t.Fatalf("exit state lost across the handover: %+v", cont)
	}
	// An already-exited record must not leave proc_wait blocking to its cap.
	w := doProcWait(req{Handle: r.Handle, TimeoutMs: 1000})
	if wireBool(t, w.Running, "running") || wireBool(t, w.TimedOut, "timed_out") || w.ExitCode != 3 {
		t.Fatalf("proc_wait on an adopted exited record: %+v", w)
	}
}

func TestHandoffStateCapturesLiveFDs(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	st := captureHandoffState(-1)
	hp := st.Procs[0]
	if hp.StdinFD < 0 || hp.StdoutFD < 0 || hp.StderrFD < 0 {
		t.Fatalf("live pipes not captured: %+v", hp)
	}
	if hp.PTYFD >= 0 {
		t.Fatalf("non-PTY process reported a pty fd: %+v", hp)
	}
	// fds() drives the CLOEXEC clearing, so a missing entry means a descriptor
	// silently fails to survive the exec.
	fds := st.fds()
	for _, want := range []int{hp.StdinFD, hp.StdoutFD, hp.StderrFD} {
		found := false
		for _, got := range fds {
			if got == want {
				found = true
			}
		}
		if !found {
			t.Fatalf("fd %d missing from fds() %v", want, fds)
		}
	}
	// A listener fd of -1 (not found) must not end up in the list as a bogus
	// descriptor number.
	for _, fd := range fds {
		if fd < 0 {
			t.Fatalf("fds() returned %d", fd)
		}
	}
}

func TestHandoffStatePathIsWritable(t *testing.T) {
	p := handoffStatePath()
	if !strings.Contains(p, "pt-agent-handoff") {
		t.Fatalf("unexpected state path %q", p)
	}
	if err := os.WriteFile(p, []byte("{}"), 0o600); err != nil {
		t.Fatalf("state path %q is not writable: %v", p, err)
	}
	_ = os.Remove(p)
}

func TestAdoptHandoffIgnoresAColdBoot(t *testing.T) {
	t.Setenv(handoffEnv, "")
	l, err := adoptHandoff()
	if l != nil || err != nil {
		t.Fatalf("cold boot: listener=%v err=%v", l, err)
	}
}

func TestAdoptHandoffRejectsAWrongVersionState(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	if err := os.WriteFile(path, []byte(`{"version":99,"listener_fd":-1}`), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	t.Setenv(handoffEnv, path)
	if _, err := adoptHandoff(); err == nil {
		t.Fatal("accepted a state file from an unknown protocol version")
	}
	// The env var is consumed exactly once, whatever the outcome: leaving it
	// set would hand it to every process the agent starts.
	if os.Getenv(handoffEnv) != "" {
		t.Fatalf("%s survived adoption", handoffEnv)
	}
}

func TestAdoptHandoffDeletesTheStateFile(t *testing.T) {
	resetProcRegistry(t)
	path := filepath.Join(t.TempDir(), "state.json")
	st := handoffState{Version: handoffStateVersion, ListenerFD: -1, AgentStartedAt: time.Now().Add(-time.Hour).Unix()}
	blob, _ := json.Marshal(st)
	if err := os.WriteFile(path, blob, 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	t.Setenv(handoffEnv, path)
	saved := agentStartedAt
	defer func() { agentStartedAt = saved }()
	if _, err := adoptHandoff(); err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("state file survived adoption (%v) — a later cold boot could adopt stale fds", err)
	}
	// Uptime is preserved: an execve is an upgrade, not a boot.
	if time.Since(agentStartedAt) < 30*time.Minute {
		t.Fatalf("uptime reset by the handover (started %v ago)", time.Since(agentStartedAt))
	}
}

// ───────────────────── fd flags ─────────────────────

// The old 50ms reply grace ran with live output pumps after the ring snapshot,
// so bytes consumed in that window vanished at execve. Rotation closes the old
// readers, waits for already-read bytes to hit the ring, and parks duplicate fds
// for the incoming image (or resumes them when exec does not happen).
func TestHandoffOutputRotationPreservesPastAndFutureBytes(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-c", "printf before; sleep 1; printf after"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})

	deadline := time.Now().Add(500 * time.Millisecond)
	for {
		page := doProcLogs(req{Handle: r.Handle})
		if page.StdoutOffset >= int64(len("before")) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("initial output never reached the ring")
		}
		time.Sleep(5 * time.Millisecond)
	}

	procHandoffGate.Lock()
	resume, err := rotateOutputPumpsForHandoff()
	if err != nil {
		procHandoffGate.Unlock()
		t.Fatalf("rotate output pumps: %v", err)
	}
	st := captureHandoffState(-1)
	resume() // simulate an execve failure: the old image must remain usable
	procHandoffGate.Unlock()

	if len(st.Procs) != 1 {
		t.Fatalf("final handoff snapshot lost process: %+v", st.Procs)
	}
	snap := string(st.Procs[0].StdoutData)
	// Depending on scheduler timing, `after` may reach the ring just before the
	// duplicate reader is parked. Both orders are valid; it must contain every
	// pre-rotation byte and remain an exact prefix of the eventual log.
	if !strings.HasPrefix(snap, "before") || !strings.HasPrefix("beforeafter", snap) {
		t.Fatalf("final handoff snapshot is not a lossless prefix: %q", snap)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	stdout, _ := logsOf(t, r.Handle)
	if stdout != "beforeafter" {
		t.Fatalf("resumed pump returned %q, want beforeafter", stdout)
	}
}

// A PTY master cannot be woken out of a parked read(2). Go leaves it in
// blocking mode outside the netpoller, so neither Close nor SetReadDeadline
// returns the reader — SetReadDeadline does not even report an error, it just
// has no effect (measured on the live guest host, against a pipe as control).
// The rotation barrier therefore must never wait on a PTY pump.
//
// Before it stopped doing so, ONE PTY-mode managed process turned agent_upgrade
// into a permanent wedge: rotateOutputPumpsForHandoff blocked forever while
// holding procHandoffGate, so the execve never happened AND every proc_* verb —
// each of which takes that lock to read — stopped answering for the life of the
// guest. exec, files and ping kept working, so the sandbox went on reporting
// healthy and nothing reaped or restarted it. Live-reproduced 2026-08-12.
//
// The timeout is the assertion. Without it a regression is a ten-minute test
// binary hang attributed to whatever ran last, rather than this test failing.
func TestHandoffRotationDoesNotBlockOnPTY(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-i"}, PTY: true, Cols: 80, Rows: 24})
	if !r.OK {
		t.Fatalf("proc_start pty: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	// Let the shell emit its prompt, so the pump is genuinely parked in read(2)
	// on the master rather than not yet started.
	time.Sleep(100 * time.Millisecond)

	done := make(chan error, 1)
	go func() {
		procHandoffGate.Lock()
		resume, err := rotateOutputPumpsForHandoff()
		if err == nil {
			// The abort path: the old image stays in service and must keep
			// pumping this terminal.
			resume()
		}
		procHandoffGate.Unlock()
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("rotate output pumps: %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("rotateOutputPumpsForHandoff blocked on a PTY pump — agent_upgrade would wedge " +
			"the guest with procHandoffGate held and every proc_* verb would stop answering")
	}

	// The gate must be free: a proc_* verb takes it to read, and the whole point
	// of the bug was that they could not.
	gate := make(chan struct{})
	go func() { _ = doProcList(); close(gate) }()
	select {
	case <-gate:
	case <-time.After(5 * time.Second):
		t.Fatal("proc_list blocked after rotation — procHandoffGate was not released")
	}

	// And the terminal still works end to end, which is what both handover paths
	// depend on: the success path hands this exact descriptor to the new image,
	// the abort path leaves it serving here.
	if w := doProcStdin(req{Handle: r.Handle, Data: base64.StdEncoding.EncodeToString([]byte("echo pty-alive\n"))}); !w.OK {
		t.Fatalf("proc_stdin after rotation: %s", w.Error)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		stdout, _ := logsOf(t, r.Handle)
		if strings.Contains(stdout, "pty-alive") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("PTY produced no output after rotation; got %q", stdout)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// An ADOPTED PTY master must still accept stdin.
//
// The new image rebuilds every inherited descriptor with os.NewFile. For a pipe
// that is pollable and SetWriteDeadline works; for a PTY master — a character
// device — Go leaves it in blocking mode outside the netpoller and
// SetWriteDeadline answers "file type does not support deadline". doProcStdin
// used to treat that as a failed write, so every PTY process in a guest lost its
// stdin the instant its agent was upgraded: proc_stdin returned an error, the
// terminal stopped accepting keystrokes, and nothing about the terminal was
// actually wrong. Live-reproduced 2026-08-12 immediately after the PTY handoff
// deadlock was fixed.
//
// os.NewFile over a freshly-opened pty reproduces the adopted shape exactly,
// without needing a real execve.
func TestAdoptedPTYAcceptsStdin(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-i"}, PTY: true, Cols: 80, Rows: 24})
	if !r.OK {
		t.Fatalf("proc_start pty: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	p := procReg.get(r.Handle)
	if p == nil {
		t.Fatal("record vanished")
	}

	// Re-wrap the master the way adoptProc does, and confirm the shape really is
	// the one that used to break — otherwise this test could pass for the wrong
	// reason on a future Go that polls ttys.
	p.mu.Lock()
	fd := fdNumberOf(p.ptmx)
	p.mu.Unlock()
	if fd < 0 {
		t.Fatal("could not read the pty master fd")
	}
	dup, err := unix.FcntlInt(uintptr(fd), unix.F_DUPFD_CLOEXEC, 3)
	if err != nil {
		t.Fatalf("dup pty master: %v", err)
	}
	adopted := os.NewFile(uintptr(dup), "pty:adopted")
	defer adopted.Close()
	if derr := adopted.SetWriteDeadline(time.Now().Add(time.Second)); derr == nil {
		t.Skip("this Go runtime supports deadlines on an os.NewFile pty; the regression cannot occur")
	}
	p.mu.Lock()
	p.ptmx, p.stdin, p.stdoutR = adopted, adopted, adopted
	p.mu.Unlock()

	w := doProcStdin(req{Handle: r.Handle, Data: base64.StdEncoding.EncodeToString([]byte("echo adopted-pty-stdin\n"))})
	if !w.OK {
		t.Fatalf("proc_stdin on an adopted pty: %s — an upgraded guest would have no keyboard", w.Error)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		stdout, _ := logsOf(t, r.Handle)
		if strings.Contains(stdout, "adopted-pty-stdin") {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("adopted pty never echoed the write; got %q", stdout)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestSetCloexecRoundTrip(t *testing.T) {
	var fds [2]int
	if err := syscall.Pipe2(fds[:], syscall.O_CLOEXEC); err != nil {
		t.Fatalf("pipe2: %v", err)
	}
	defer func() { _ = unix.Close(fds[0]); _ = unix.Close(fds[1]) }()

	flags, err := unix.FcntlInt(uintptr(fds[0]), unix.F_GETFD, 0)
	if err != nil {
		t.Fatalf("F_GETFD: %v", err)
	}
	if flags&unix.FD_CLOEXEC == 0 {
		t.Fatal("pipe2(O_CLOEXEC) did not set FD_CLOEXEC")
	}
	// Clearing it is what makes a descriptor survive the execve.
	if err := setCloexec(fds[0], false); err != nil {
		t.Fatalf("clear: %v", err)
	}
	if flags, _ := unix.FcntlInt(uintptr(fds[0]), unix.F_GETFD, 0); flags&unix.FD_CLOEXEC != 0 {
		t.Fatal("FD_CLOEXEC still set after clearing")
	}
	// Re-setting it in the new image is NOT housekeeping: an inherited
	// descriptor without the flag is inherited again by every process the agent
	// forks from then on, which would hand customer code a handle on the
	// agent's own pipes and listening socket.
	if err := setCloexec(fds[0], true); err != nil {
		t.Fatalf("set: %v", err)
	}
	if flags, _ := unix.FcntlInt(uintptr(fds[0]), unix.F_GETFD, 0); flags&unix.FD_CLOEXEC == 0 {
		t.Fatal("FD_CLOEXEC not restored")
	}
	if err := setCloexec(9999, true); err == nil {
		t.Fatal("setCloexec on a closed fd reported success")
	}
}

// ───────────────────── adopted processes ─────────────────────

// An adopted process has no exec.Cmd — this image did not fork it — so it is
// reaped with a targeted wait4(pid). Never a global wait4(-1): the agent is
// often PID 1, so every orphan in the guest reparents to it, and a global
// reaper would consume statuses belonging to concurrent exec/pty calls that use
// exec.Cmd.Wait.
func TestAdoptedProcIsReapedWithTargetedWait4(t *testing.T) {
	resetProcRegistry(t)
	// Raw pipe rather than os.Pipe: adoptProc takes ownership of the number, and
	// a second *os.File on the same descriptor would double-close it.
	var fds [2]int
	if err := syscall.Pipe2(fds[:], syscall.O_CLOEXEC); err != nil {
		t.Fatalf("pipe2: %v", err)
	}
	w := os.NewFile(uintptr(fds[1]), "adopt-w")
	cmd := exec.Command("sh", "-c", "printf 'adopted-output'; sleep 0.2; exit 7")
	cmd.Stdout = w
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	_ = w.Close() // only the child holds the write end now

	adoptProc(handoffProc{
		Handle:    "p_adoptedtest01",
		Pid:       cmd.Process.Pid,
		Cmd:       []string{"sh", "-c", "…"},
		StartedAt: time.Now().Unix(),
		Running:   true,
		StdinFD:   -1,
		StdoutFD:  fds[0],
		StderrFD:  -1,
		PTYFD:     -1,
	})

	got := waitForExit(t, "p_adoptedtest01", 10*time.Second)
	if got.ExitCode != 7 {
		t.Fatalf("adopted exit code %d, want 7 — the targeted wait4 lost the status", got.ExitCode)
	}
	// The output pump was restarted from the inherited descriptor, so output
	// written BEFORE the handover still lands in the ring.
	so, _ := logsOf(t, "p_adoptedtest01")
	if so != "adopted-output" {
		t.Fatalf("adopted stdout %q", so)
	}
}

// The two reaping paths must agree EXACTLY about a signal death.
//
// They are genuinely different code — exec.Cmd.Wait for a process this image
// forked, a raw syscall.Wait4 for one it adopted across an upgrade — and a
// caller cannot see which path its handle went through. So a disagreement would
// look like the exit code changing at random depending on whether the agent had
// been upgraded since the process started. Both were reporting -1 for a signal
// death; both must now report 128+N and the signal.
func TestAdoptedAndNormalReapingAgreeOnSignalDeaths(t *testing.T) {
	const sig = syscall.SIGTERM

	// Normal path: the agent forked it.
	resetProcRegistry(t)
	fresh := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !fresh.OK {
		t.Fatalf("proc_start: %s", fresh.Error)
	}
	if sr := doProcSignal(req{Handle: fresh.Handle, Signal: int(sig)}); !sr.OK {
		t.Fatalf("proc_signal: %s", sr.Error)
	}
	normal := waitForExit(t, fresh.Handle, 5*time.Second)

	// Adopted path: this image never forked it, so reapAdopted's wait4 decodes
	// the status itself.
	resetProcRegistry(t)
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	adoptProc(handoffProc{
		Handle:    "p_adoptedsig01",
		Pid:       cmd.Process.Pid,
		Cmd:       []string{"sleep", "30"},
		StartedAt: time.Now().Unix(),
		Running:   true,
		StdinFD:   -1,
		StdoutFD:  -1,
		StderrFD:  -1,
		PTYFD:     -1,
	})
	if sr := doProcSignal(req{Handle: "p_adoptedsig01", Signal: int(sig)}); !sr.OK {
		t.Fatalf("proc_signal on the adopted record: %s", sr.Error)
	}
	adopted := waitForExit(t, "p_adoptedsig01", 5*time.Second)

	if normal.ExitCode != 128+int(sig) || normal.Signal != int(sig) {
		t.Fatalf("normal path: exit_code=%d signal=%d, want %d/%d", normal.ExitCode, normal.Signal, 128+int(sig), int(sig))
	}
	if adopted.ExitCode != normal.ExitCode || adopted.Signal != normal.Signal {
		t.Fatalf("adopted path disagrees: exit_code=%d signal=%d vs %d/%d",
			adopted.ExitCode, adopted.Signal, normal.ExitCode, normal.Signal)
	}
}

// A signal-terminated record must keep its full status across a handover: the
// exit code AND the signal. Carrying only the code would make proc_list report
// 143-with-no-signal after an upgrade, which reads as a flaky field rather than
// as an absence with a meaning.
func TestHandoffCarriesTheExitSignal(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	if sr := doProcSignal(req{Handle: r.Handle, Signal: int(syscall.SIGTERM)}); !sr.OK {
		t.Fatalf("proc_signal: %s", sr.Error)
	}
	before := waitForExit(t, r.Handle, 5*time.Second)

	st := captureHandoffState(-1)
	blob, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var back handoffState
	if err := json.Unmarshal(blob, &back); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(back.Procs) != 1 {
		t.Fatalf("captured %d procs, want 1", len(back.Procs))
	}
	hp := back.Procs[0]
	hp.StdinFD, hp.StdoutFD, hp.StderrFD, hp.PTYFD = -1, -1, -1, -1
	resetProcRegistry(t)
	adoptProc(hp)

	after := doProcList()
	if len(after.Procs) != 1 {
		t.Fatalf("adopted %d procs", len(after.Procs))
	}
	if after.Procs[0].ExitCode != before.ExitCode || after.Procs[0].Signal != before.Signal {
		t.Fatalf("status changed across the handover: %d/%d → %d/%d",
			before.ExitCode, before.Signal, after.Procs[0].ExitCode, after.Procs[0].Signal)
	}
	if after.Procs[0].Signal != int(syscall.SIGTERM) {
		t.Fatalf("signal %d after the handover, want %d", after.Procs[0].Signal, int(syscall.SIGTERM))
	}
}

// If the process finished between the state file being written and the new
// image starting, its status is already gone (the old image's reaper may have
// taken it, or init did). The record must still flip to exited — a caller
// blocked in proc_wait must never hang because of a handover.
func TestAdoptedProcHandlesAlreadyReaped(t *testing.T) {
	resetProcRegistry(t)
	cmd := exec.Command("sh", "-c", "exit 0")
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("wait: %v", err)
	}
	adoptProc(handoffProc{
		Handle:    "p_adoptedgone1",
		Pid:       cmd.Process.Pid,
		Cmd:       []string{"sh"},
		StartedAt: time.Now().Unix(),
		Running:   true,
		StdinFD:   -1,
		StdoutFD:  -1,
		StderrFD:  -1,
		PTYFD:     -1,
	})
	got := waitForExit(t, "p_adoptedgone1", 5*time.Second)
	if wireBool(t, got.Running, "running") {
		t.Fatal("an already-reaped adopted process stayed 'running' forever")
	}
	// -1 keeps its one honest meaning: the status is genuinely gone. It is only
	// unambiguous now that a signal death reports 128+N instead of also
	// answering -1.
	if got.ExitCode != -1 || got.Signal != 0 {
		t.Fatalf("already-reaped adopted process: exit_code=%d signal=%d, want -1/0", got.ExitCode, got.Signal)
	}
}

// A record whose group cleanup already finished before the handover is done:
// the new image must not run that cleanup again. Its pid may since belong to
// an unrelated group (records are kept 600 s), which a second SIGKILL of -pid
// would kill.
func TestAdoptedFinishedProcNeverKillsItsPidAgain(t *testing.T) {
	resetProcRegistry(t)
	// Stands in for an unrelated group that reused the finished record's pid.
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	defer func() { _ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); <-exited }()
	adoptProc(handoffProc{
		Handle:    "p_adopteddone1",
		Pid:       cmd.Process.Pid,
		Cmd:       []string{"true"},
		StartedAt: time.Now().Add(-5 * time.Minute).Unix(),
		ExitedAt:  time.Now().Add(-4 * time.Minute).Unix(),
		Running:   false,
		GroupDone: true,
		StdinFD:   -1,
		StdoutFD:  -1,
		StderrFD:  -1,
		PTYFD:     -1,
	})
	got := waitForExit(t, "p_adopteddone1", 5*time.Second)
	if wireBool(t, got.Running, "running") {
		t.Fatal("a finished record came back running")
	}
	select {
	case <-exited:
		t.Fatal("adopting a finished record killed the process group now holding its pid")
	case <-time.After(300 * time.Millisecond):
	}
}

func TestAdoptedProcRearmsRemainingTimeout(t *testing.T) {
	resetProcRegistry(t)
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer func() { _ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }()
	// Started 10s ago with a 10.3s budget: the handover must re-arm what is
	// LEFT, not the whole thing (which would let a caller extend a process's
	// lifetime indefinitely by upgrading the agent) and not nothing (which
	// would grant it an unlimited one).
	adoptProc(handoffProc{
		Handle:    "p_adoptedtmo01",
		Pid:       cmd.Process.Pid,
		Cmd:       []string{"sleep", "30"},
		StartedAt: time.Now().Add(-10 * time.Second).Unix(),
		TimeoutMs: 10300,
		Running:   true,
		StdinFD:   -1,
		StdoutFD:  -1,
		StderrFD:  -1,
		PTYFD:     -1,
	})
	got := waitForExit(t, "p_adoptedtmo01", 5*time.Second)
	if wireBool(t, got.Running, "running") {
		t.Fatal("re-armed timeout never fired")
	}
	if l := doProcList(); len(l.Procs) != 1 || !l.Procs[0].TimedOut {
		t.Fatalf("timed_out not recorded on the adopted record: %+v", l.Procs)
	}
}

// ───────────────────── the real execve, end to end ─────────────────────

const (
	selfTestEnv    = "PT_HANDOFF_SELFTEST"
	selfTestPIDEnv = "PT_HANDOFF_SELFTEST_PID"
	selfTestHandle = "PT_HANDOFF_SELFTEST_HANDLE"
)

// TestHandoffExecveRoundTrip exercises the ACTUAL handover — capture state,
// clear FD_CLOEXEC, syscall.Exec, adopt on the other side — rather than the two
// halves separately. Everything except the vsock listener is real: a managed
// process is started, the image is replaced mid-flight, and the new image has
// to still own that process, still be able to reap it, and still answer the
// caller's pre-upgrade log offset with the right bytes.
//
// It works by re-exec'ing the TEST binary in place of the agent (there is no
// installed agent in a unit test, and renaming over os.Executable() here would
// clobber the test binary itself). The child does the interesting half; this
// test just runs it and reports its output, because an execve destroys the
// process that performed it and there is nothing left here to assert on.
func TestHandoffExecveRoundTrip(t *testing.T) {
	if os.Getenv(selfTestEnv) != "" {
		return // we ARE the child; the work happens in the helper below
	}
	exe, err := os.Executable()
	if err != nil {
		t.Skipf("cannot resolve the test binary: %v", err)
	}
	cmd := exec.Command(exe, "-test.run=TestHandoffExecveChild", "-test.v", "-test.timeout=60s")
	cmd.Env = append(os.Environ(), selfTestEnv+"=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("execve round trip failed: %v\n%s", err, out)
	}
	if !strings.Contains(string(out), "HANDOFF-OK") {
		t.Fatalf("child did not confirm the handover:\n%s", out)
	}
}

// TestHandoffExecveChild runs twice in the same process: once as the outgoing
// image (start a process, serialize, exec) and once as the incoming one (adopt
// and verify). PT_AGENT_HANDOFF is what tells the two generations apart —
// exactly as it does for the real agent.
func TestHandoffExecveChild(t *testing.T) {
	if os.Getenv(selfTestEnv) == "" {
		t.Skip("helper for TestHandoffExecveRoundTrip")
	}
	if os.Getenv(handoffEnv) != "" {
		handoffChildSecondGeneration(t)
		return
	}

	resetProcRegistry(t)
	// The process prints before the handover and after it: the "after" half
	// proves the new image really inherited a LIVE pipe, not just a snapshot.
	r := doProcStart(req{Cmd: []string{"sh", "-c", "printf pre-upgrade; sleep 1; printf post-upgrade; exit 4"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	// Establish a caller offset before the upgrade.
	deadline := time.Now().Add(5 * time.Second)
	var page resp
	for time.Now().Before(deadline) {
		page = doProcLogs(req{Handle: r.Handle, Limit: 3})
		if page.StdoutOffset == 3 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if page.StdoutOffset != 3 {
		t.Fatalf("no output before the handover (offset %d)", page.StdoutOffset)
	}

	st := captureHandoffState(-1) // no vsock listener in a unit test
	statePath := filepath.Join(t.TempDir(), "handoff.json")
	blob, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if err := os.WriteFile(statePath, blob, 0o600); err != nil {
		t.Fatalf("write state: %v", err)
	}
	for _, fd := range st.fds() {
		if err := setCloexec(fd, false); err != nil {
			t.Fatalf("clear cloexec on fd %d: %v", fd, err)
		}
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("executable: %v", err)
	}
	env := append(envWithout(handoffEnv),
		handoffEnv+"="+statePath,
		selfTestPIDEnv+"="+strconv.Itoa(os.Getpid()),
		selfTestHandle+"="+r.Handle,
	)
	// t.TempDir is removed by the test framework on cleanup — which never runs,
	// because this call does not return.
	argv := []string{exe, "-test.run=TestHandoffExecveChild", "-test.v", "-test.timeout=60s"}
	if err := syscall.Exec(exe, argv, env); err != nil {
		t.Fatalf("execve: %v", err)
	}
}

func handoffChildSecondGeneration(t *testing.T) {
	wantPID, _ := strconv.Atoi(os.Getenv(selfTestPIDEnv))
	handle := os.Getenv(selfTestHandle)
	// execve keeps the pid. That is the property that makes this safe when the
	// agent is PID 1 — a kill/restart there panics the kernel.
	if os.Getpid() != wantPID {
		t.Fatalf("pid changed across the handover: %d → %d", wantPID, os.Getpid())
	}
	statePath := os.Getenv(handoffEnv)
	if _, err := adoptHandoff(); err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if _, err := os.Stat(statePath); !os.IsNotExist(err) {
		t.Fatalf("state file not cleaned up: %v", err)
	}
	p := procReg.get(handle)
	if p == nil {
		t.Fatalf("handle %s did not survive the handover", handle)
	}
	// The process is still ours: we can still reap it, and we still get its
	// real exit code (4) rather than "terminated, unknown".
	w := waitForExit(t, handle, 10*time.Second)
	if w.ExitCode != 4 {
		t.Fatalf("exit code %d after the handover, want 4", w.ExitCode)
	}
	// The caller's pre-upgrade offset still addresses the same stream, and the
	// output written AFTER the handover is in it — proving the inherited pipe
	// was re-pumped, not merely snapshotted.
	cont := doProcLogs(req{Handle: handle, Offset: 3})
	got, err := base64.StdEncoding.DecodeString(cont.Stdout)
	if err != nil {
		t.Fatalf("stdout not base64: %v", err)
	}
	if string(got) != "-upgradepost-upgrade" {
		t.Fatalf("continuation across the handover returned %q", got)
	}
	if cont.StdoutDropped != 0 {
		t.Fatalf("handover reported %d dropped bytes", cont.StdoutDropped)
	}
	t.Log("HANDOFF-OK")
}

// ───────────────────── needs a live guest ─────────────────────

func TestAgentUpgradeExecveEndToEnd(t *testing.T) {
	t.Skip(`needs a live VM: committing an upgrade renames over os.Executable() (here, the
test binary) and then replaces this process image, so it cannot run in-process.

Manual recipe against a real sandbox:
  1. build:    GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build \
                 -ldflags "-X main.agentVersion=upgrade-probe" ./cmd/invm-agent
  2. stage:    write_file the binary to /tmp/invm-agent.new (the agent safely
               copies and re-hashes it into the install directory)
  3. upgrade:  {"op":"agent_upgrade","path":"/tmp/invm-agent.new","sha256":"<hex>"}
  4. assert:   the reply arrives (not a dropped connection) with the NEW version,
               agent_info reports it, the pid is UNCHANGED, and every proc_start
               handle from before the upgrade still answers proc_logs with its
               offsets intact.`)
}

func TestVersionFlagNeedsABuiltBinary(t *testing.T) {
	t.Skip(`maybePrintVersion calls os.Exit, so it cannot be exercised in-process.
Covered end to end by verifyStagedAgent, which runs "<staged> --version" as a
child: build the agent and run "invm-agent --version" to see it directly.`)
}

func TestVersionInvocationMustBeTheOnlyArgument(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want bool
	}{
		{[]string{"invm-agent", "--version"}, true},
		{[]string{"invm-agent", "-version"}, true},
		{[]string{"invm-agent", "-v"}, true},
		{[]string{"invm-agent"}, false},
		{[]string{"invm-agent", "root=/dev/vda", "-v"}, false},
		{[]string{"invm-agent", "-v", "console=ttyS0"}, false},
	} {
		if got := versionInvocation(tc.args); got != tc.want {
			t.Errorf("versionInvocation(%q) = %v, want %v", tc.args, got, tc.want)
		}
	}
}
