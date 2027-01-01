package main

// Live agent upgrade — execve(2) in place.
//
// Upgrading the in-VM agent used to mean rebuilding the template and rolling
// every sandbox, because there is no supervisor inside the guest to restart:
// on the basic rootfs images the agent IS PID 1, and killing PID 1 panics the
// kernel. So a guest kept whatever agent build its template was baked with,
// forever, and every fix to this binary was invisible to running boxes.
//
// execve is the way out. It replaces the program image WITHOUT replacing the
// process: same pid (so PID 1 stays PID 1 and the kernel never notices), same
// children (so we are still their parent and can still reap them), same open
// file descriptors (so the vsock listener survives and nothing has to re-bind a
// port we already hold). What it does NOT keep is memory — hence the state
// file below, which carries the process registry and its ring buffers across
// the boundary so a caller's log offsets and handles keep meaning the same
// thing afterwards.
//
// Wire contract: docs/internal/guest-proc-protocol.md.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/mdlayher/socket"
	"golang.org/x/sys/unix"
)

// agentVersion is stamped at build time via -ldflags "-X main.agentVersion=…".
// It MUST be a var, not a const — the Go linker's -X can only override
// variables, and a const silently ignores the flag (the host-agent shipped
// exactly that bug and reported "0.1.0" from every host for months). This is
// what agent_info reports and what the upgrade path probes a staged binary for,
// so a wrong value here means an operator cannot tell which agent a guest runs.
var agentVersion = "dev"

// agentStartedAt backs agent_info's uptime_sec. Preserved across a handover:
// an execve is an upgrade, not a boot, and resetting uptime would make a
// rolling upgrade look like a fleet-wide guest restart.
var agentStartedAt = time.Now()

var (
	agentImageDigestOnce sync.Once
	agentImageDigest     string
)

// currentAgentImageSHA256 hashes the inode this process is actually executing,
// not its pathname (an upgrade renames a different inode over that name before
// execve). Cached because agent_info may be polled during a rollout.
func currentAgentImageSHA256() string {
	agentImageDigestOnce.Do(func() {
		f, err := os.Open("/proc/self/exe")
		if err != nil {
			return
		}
		defer f.Close()
		h := sha256.New()
		if _, err := io.Copy(h, f); err == nil {
			agentImageDigest = hex.EncodeToString(h.Sum(nil))
		}
	})
	return agentImageDigest
}

const (
	handoffEnv          = "PT_AGENT_HANDOFF"
	handoffStateVersion = 1
	// The staged binary is executed once with this flag as a smoke test before
	// it is allowed to become the agent.
	versionProbeTimeout = 5 * time.Second
	// Grace between writing the agent_upgrade reply and the execve. The reply
	// is already in the socket's send buffer by then, but the exec closes that
	// socket (the accepted conn is CLOEXEC), and a caller that receives a
	// dropped connection instead of {"ok":true} cannot tell success from a
	// crash. Same reasoning as reconfigure_net's pre-teardown delay.
	handoffReplyGrace = 50 * time.Millisecond
)

// maybePrintVersion answers `--version` and exits, BEFORE main touches
// anything. This has to be the first thing that happens: the version probe in
// verifyStagedAgent runs the staged binary as a child inside a live guest, and
// a binary that loaded kernel modules, reconfigured eth0 or re-mounted
// virtio-fs on its way to printing a string would be a spectacular way to
// break a healthy sandbox during an upgrade check.
func maybePrintVersion() {
	if !versionInvocation(os.Args) {
		return
	}
	fmt.Println(agentVersion)
	os.Exit(0)
}

// A version probe is a complete invocation, not a flag that can appear among
// PID-1 boot arguments. If a future init path passes `-v` for its own reason,
// the agent must continue booting rather than exit(0) and take PID 1 down.
func versionInvocation(args []string) bool {
	if len(args) != 2 {
		return false
	}
	switch args[1] {
	case "--version", "-version", "-v":
		return true
	default:
		return false
	}
}

// ───────────────────── state file ─────────────────────

// handoffState is everything the new image needs to keep being the same agent.
// Fd numbers, not fd contents: execve preserves the descriptors themselves, so
// what has to cross the boundary is only the knowledge of WHICH number is what.
type handoffState struct {
	Version        int    `json:"version"`
	AgentVersion   string `json:"agent_version"`
	AgentStartedAt int64  `json:"agent_started_at"`
	WrittenAt      int64  `json:"written_at"`
	// ListenerFD is the vsock listening socket. -1 means "could not be
	// determined" and the new image cold-listens instead.
	ListenerFD int           `json:"listener_fd"`
	Procs      []handoffProc `json:"procs"`
}

type handoffProc struct {
	Handle    string   `json:"handle"`
	Pid       int      `json:"pid"`
	Cmd       []string `json:"cmd"`
	Cwd       string   `json:"cwd"`
	StartedAt int64    `json:"started_at"`
	TimeoutMs int      `json:"timeout_ms"`
	PTY       bool     `json:"pty"`
	Cols      int      `json:"cols"`
	Rows      int      `json:"rows"`
	Running   bool     `json:"running"`
	ExitCode  int      `json:"exit_code"`
	// Signal travels with the exit code so an already-exited record keeps its
	// full status across a handover: without it, proc_list would report 143
	// before an upgrade and 143-with-no-signal after one, and the field would
	// look flaky rather than absent-by-meaning.
	//
	// Added WITHOUT bumping handoffStateVersion, deliberately. The version is
	// checked by the INCOMING image against a file the OUTGOING one wrote, so a
	// bump makes the very upgrade that ships this change refuse its own state
	// and drop every managed process. An unknown field is ignored by the old
	// image and reads as 0 in the new one, which is the correct value for a
	// record captured before this field existed.
	Signal   int   `json:"signal,omitempty"`
	ExitedAt int64 `json:"exited_at"`
	TimedOut bool  `json:"timed_out"`
	// GroupDone: the record's group cleanup (finishProcessGroup) finished
	// before the handover, so the new image must not run it again: the pid
	// may by now lead an unrelated group. Added without a version bump, like
	// Signal: an older image's state reads false, the old behaviour.
	GroupDone bool `json:"group_done,omitempty"`
	// Fd numbers, -1 when we no longer hold that end. In PTY mode only PTYFD
	// is set: the master is stdin AND the output source, and handing the same
	// number over twice would give the new image two *os.File values owning one
	// descriptor — the second Close would hit an unrelated file.
	StdinFD  int `json:"stdin_fd"`
	StdoutFD int `json:"stdout_fd"`
	StderrFD int `json:"stderr_fd"`
	PTYFD    int `json:"pty_fd"`
	// Ring buffer contents, so a caller's offsets survive the upgrade. []byte
	// marshals as base64, which is what we want: this is arbitrary process
	// output, not text.
	StdoutTotal int64  `json:"stdout_total"`
	StderrTotal int64  `json:"stderr_total"`
	StdoutData  []byte `json:"stdout_data,omitempty"`
	StderrData  []byte `json:"stderr_data,omitempty"`
}

// handoffStatePath picks a location for the state file. /run is a tmpfs on
// every image that has one and is the correct home for transient runtime
// state; slim images may not have it (or may have it read-only), so /tmp is
// the fallback. The pid is in the name because the file must not collide with
// a stale one from another agent — and because an orphan is then obviously
// attributable.
func handoffStatePath() string {
	name := fmt.Sprintf("pt-agent-handoff-%d.json", os.Getpid())
	if f, err := os.OpenFile(filepath.Join("/run", name), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600); err == nil {
		_ = f.Close()
		return filepath.Join("/run", name)
	}
	return filepath.Join("/tmp", name)
}

// captureHandoffState freezes the registry. Called with the execve imminent:
// every fd it names has its FD_CLOEXEC cleared by the caller, and every
// goroutine reading those fds is about to cease to exist.
func captureHandoffState(listenerFD int) *handoffState {
	st := &handoffState{
		Version:        handoffStateVersion,
		AgentVersion:   agentVersion,
		AgentStartedAt: agentStartedAt.Unix(),
		WrittenAt:      time.Now().Unix(),
		ListenerFD:     listenerFD,
	}
	for _, p := range procReg.all() {
		p.mu.Lock()
		hp := handoffProc{
			Handle:    p.handle,
			Pid:       p.pid,
			Cmd:       p.argv,
			Cwd:       p.cwd,
			StartedAt: p.startedAt.Unix(),
			TimeoutMs: p.timeoutMs,
			PTY:       p.pty,
			Cols:      p.cols,
			Rows:      p.rows,
			Running:   p.running,
			ExitCode:  p.exitCode,
			Signal:    int(p.exitSignal),
			TimedOut:  p.timedOut,
			GroupDone: p.doneClosed,
			StdinFD:   -1,
			StdoutFD:  -1,
			StderrFD:  -1,
			PTYFD:     -1,
		}
		if !p.exitedAt.IsZero() {
			hp.ExitedAt = p.exitedAt.Unix()
		}
		if p.pty {
			hp.PTYFD = fdNumberOf(p.ptmx)
		} else {
			if !p.stdinClosed {
				hp.StdinFD = fdNumberOf(p.stdin)
			}
			hp.StdoutFD = fdNumberOf(p.stdoutR)
			hp.StderrFD = fdNumberOf(p.stderrR)
		}
		p.mu.Unlock()
		hp.StdoutTotal, hp.StdoutData = p.stdout.snapshot()
		hp.StderrTotal, hp.StderrData = p.stderr.snapshot()
		st.Procs = append(st.Procs, hp)
	}
	return st
}

// fdNumberOf returns the descriptor number behind f, or -1, WITHOUT disturbing
// the file.
//
// os.File.Fd() is the obvious call and the wrong one: it permanently takes the
// descriptor out of the runtime's network poller and puts it back into
// BLOCKING mode. That is invisible when the execve follows immediately, but an
// upgrade can still be REJECTED after the state was captured — a cross-device
// rename, an unwritable state path, a caller that hung up before the reply —
// and then the agent keeps running with every managed pipe detached from the
// poller: each pump goroutine pins an OS thread for the life of its process,
// and read deadlines silently stop working. SyscallConn().Control hands back
// the same number under the file's own lock and changes nothing about it.
//
// It also fails closed on a file that has already been closed (Control returns
// ErrClosed), so a stream whose pump reached EOF while the state was being
// captured is recorded as -1 rather than as a number the kernel may have
// already handed to something else.
func fdNumberOf(f *os.File) int {
	if f == nil {
		return -1
	}
	rc, err := f.SyscallConn()
	if err != nil {
		return -1
	}
	fd := -1
	if err := rc.Control(func(n uintptr) { fd = int(n) }); err != nil {
		return -1
	}
	return fd
}

// duplicateManagedFile creates the descriptor the incoming image will own.
// The duplicate starts CLOEXEC so any failure before the final handoff remains
// sealed; captureHandoffState clears it only after the old pumps are stopped.
func duplicateManagedFile(f *os.File, name string) (*os.File, error) {
	if f == nil {
		return nil, nil
	}
	rc, err := f.SyscallConn()
	if err != nil {
		return nil, err
	}
	dupFD := -1
	var dupErr error
	if err := rc.Control(func(fd uintptr) {
		dupFD, dupErr = unix.FcntlInt(fd, unix.F_DUPFD_CLOEXEC, 3)
	}); err != nil {
		return nil, err
	}
	if dupErr != nil {
		return nil, dupErr
	}
	return os.NewFile(uintptr(dupFD), name), nil
}

// rotateOutputPumpsForHandoff closes only the OLD image's read descriptors,
// waits for its pump goroutines to commit any bytes they had already read, and
// leaves duplicate descriptors parked for the new image. Bytes produced after
// that remain in the kernel pipe/PTY until the adopted pump starts. This is the
// barrier that makes the final ring snapshot lossless across execve.
//
// The caller holds procHandoffGate exclusively. The returned resume is required
// when execve does not happen; it restarts pumps on the duplicate descriptors.
func rotateOutputPumpsForHandoff() (resume func(), err error) {
	var rotated []*managedProc
	resumeOnce := sync.Once{}
	resume = func() {
		resumeOnce.Do(func() {
			for _, p := range rotated {
				p.startPumps()
			}
		})
	}
	fail := func(e error) (func(), error) {
		resume()
		return func() {}, e
	}

	for _, p := range procReg.all() {
		// A PTY master is deliberately NOT rotated, and the reason is that the
		// rotation cannot do its job here rather than that it is merely
		// unnecessary. Rotation stops a pump by closing the descriptor it is
		// reading; Go leaves a PTY master in blocking mode outside the
		// netpoller, so a read(2) already parked in the kernel is unreachable —
		// neither Close nor SetReadDeadline returns it (measured on the live
		// host). Rotating anyway bought nothing and cost two things: the wait for
		// a pump that will never exit, and — if the upgrade then aborted — a
		// SECOND pump started on the duplicate while the first was still parked
		// on the original, two readers splitting one terminal stream.
		//
		// Leaving it alone is correct on both paths. On the success path the
		// execve replaces the image and the parked goroutine ceases to exist,
		// while the fd itself survives (captureHandoffState records the live
		// ptmx number and clearCloexec opens it to the exec), so the new image
		// adopts exactly the descriptor the old one was reading. On the abort
		// path nothing was closed, swapped or duplicated, so the process is
		// untouched and its existing pump simply carries on.
		//
		// What is given up is the ordering guarantee for bytes written in the
		// sliver between the snapshot and the execve. A pump parked in read(2)
		// holds nothing — pump writes to the ring synchronously — so the snapshot
		// is complete as of the moment it is taken; only that sub-millisecond
		// window is unprotected, and only for terminal output.
		if p.pty {
			continue
		}
		p.mu.Lock()
		oldStdout, oldStderr := p.stdoutR, p.stderrR
		var newStdout, newStderr *os.File
		if oldStdout != nil {
			newStdout, err = duplicateManagedFile(oldStdout, "handoff-stdout:"+p.handle)
			if err != nil {
				p.mu.Unlock()
				return fail(fmt.Errorf("duplicate stdout for %s: %w", p.handle, err))
			}
		}
		if oldStderr != nil && oldStderr != oldStdout {
			newStderr, err = duplicateManagedFile(oldStderr, "handoff-stderr:"+p.handle)
			if err != nil {
				if newStdout != nil {
					_ = newStdout.Close()
				}
				p.mu.Unlock()
				return fail(fmt.Errorf("duplicate stderr for %s: %w", p.handle, err))
			}
		}

		// Pipes only — the PTY case returned above, so stdout and stderr are
		// always two distinct descriptors here and neither is also the stdin side.
		if oldStdout != nil {
			p.stdoutR = newStdout
			p.stdoutEOF = false
		}
		if oldStderr != nil {
			p.stderrR = newStderr
			p.stderrEOF = false
		}
		p.mu.Unlock()

		if oldStdout != nil {
			_ = oldStdout.Close()
		}
		if oldStderr != nil && oldStderr != oldStdout {
			_ = oldStderr.Close()
		}
		// Bounded. A pipe wakes the instant its read end is closed; a PTY master
		// never wakes at all (see waitPumpsQuiesced), and waiting forever on that
		// wedges the upgrade with procHandoffGate held — which takes the guest's
		// whole managed-process surface down with it. Proceeding is correct: a
		// pump parked in read(2) holds no bytes, so the snapshot below is still
		// complete.
		if !p.waitPumpsQuiesced(procPumpQuiesceGrace) {
			log.Printf("[invm-agent] handoff: %s output pump did not quiesce in %s (pty=%v) — "+
				"continuing; output written in the next few hundred microseconds may not cross the handover",
				p.handle, procPumpQuiesceGrace, p.pty)
		}
		if oldStdout != nil || oldStderr != nil {
			rotated = append(rotated, p)
		}
	}
	return resume, nil
}

// fdsOf lists every descriptor the state depends on. These are the ones whose
// FD_CLOEXEC has to be cleared, and (in the new image) re-set.
func (s *handoffState) fds() []int {
	out := []int{}
	if s.ListenerFD >= 0 {
		out = append(out, s.ListenerFD)
	}
	for _, p := range s.Procs {
		for _, fd := range []int{p.StdinFD, p.StdoutFD, p.StderrFD, p.PTYFD} {
			if fd >= 0 {
				out = append(out, fd)
			}
		}
	}
	return out
}

// setCloexec sets or clears FD_CLOEXEC. Clearing it is what makes a descriptor
// survive the execve; SETTING it again in the new image is not optional
// housekeeping — an inherited descriptor without the flag is inherited AGAIN by
// every process the agent forks from then on, which would hand customer code a
// listening handle on the agent's own vsock port.
func setCloexec(fd int, on bool) error {
	flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
	if err != nil {
		return err
	}
	if on {
		flags |= unix.FD_CLOEXEC
	} else {
		flags &^= unix.FD_CLOEXEC
	}
	_, err = unix.FcntlInt(uintptr(fd), unix.F_SETFD, flags)
	return err
}

// clearCloexec opens every descriptor in the state to the coming execve.
//
// A descriptor whose flag cannot be cleared is DROPPED from the state (set to
// -1) instead of aborting the upgrade. Refusing to upgrade because one pipe of
// one managed process went away mid-handover would be the wrong trade: the
// agent is the only way into the guest, and the fix we are shipping may be the
// one that matters. A dropped stream costs that stream's continuity; the new
// image simply has no fd for it. A dropped LISTENER costs a re-bind, which
// adoptHandoff already handles by cold-listening.
//
// This runs BEFORE the state file is written, and that order is load-bearing.
// Once a number is recorded and cleared, anything that later reuses it (the
// state-file write, a concurrent read_file on another connection) gets a fresh
// descriptor with FD_CLOEXEC SET, so it closes at the exec and the new image
// merely sees EBADF on that stream. Recording first and clearing afterwards
// would invert that: the reused descriptor would be the one we clear, and the
// new image would happily copy an unrelated file into a process's log ring.
func (s *handoffState) clearCloexec() {
	if s.ListenerFD >= 0 {
		if err := setCloexec(s.ListenerFD, false); err != nil {
			log.Printf("[invm-agent] upgrade: listener fd %d: clear cloexec: %v — new image will re-listen", s.ListenerFD, err)
			s.ListenerFD = -1
		}
	}
	for i := range s.Procs {
		p := &s.Procs[i]
		for _, fd := range []*int{&p.StdinFD, &p.StdoutFD, &p.StderrFD, &p.PTYFD} {
			if *fd < 0 {
				continue
			}
			if err := setCloexec(*fd, false); err != nil {
				log.Printf("[invm-agent] upgrade: %s fd %d: clear cloexec: %v — stream dropped from the handover", p.Handle, *fd, err)
				*fd = -1
			}
		}
	}
}

// restoreCloexec puts the flag back on every descriptor the state still names.
//
// This is the rollback for an upgrade that got as far as clearing the flags and
// then did NOT exec. It is not housekeeping: a descriptor left without
// FD_CLOEXEC is inherited by every process the agent forks from then on, and
// that set includes the listening vsock socket and every managed process's
// pipes. In other words, an aborted upgrade would quietly hand the next `exec`
// the customer runs a live handle on the agent's own control channel.
func (s *handoffState) restoreCloexec() {
	for _, fd := range s.fds() {
		if err := setCloexec(fd, true); err != nil {
			log.Printf("[invm-agent] upgrade rollback: fd %d: set cloexec: %v", fd, err)
		}
	}
}

// ───────────────────── verification ─────────────────────

// verifyStagedAgent decides whether a staged file is allowed to become the
// agent. Three independent gates, because the failure mode is unrecoverable:
// this binary is the ONLY way into the guest, so installing something that
// cannot run means the sandbox is gone — no shell, no files, no exec, nothing
// short of destroying the VM.
//
//  1. SHA-256 must match what the caller staged. Catches a truncated or
//     interrupted write_file, which is by far the likeliest corruption.
//  2. ELF magic. Catches "the caller staged a shell script / an ARM build /
//     an HTML error page it downloaded".
//  3. The binary must actually RUN: `<path> --version` has to exit 0 and print
//     something. Catches a valid ELF for the wrong libc or the wrong
//     architecture, which the magic bytes happily accept.
func verifyStagedAgent(path, wantSHA string) (version string, err error) {
	if path == "" {
		return "", fmt.Errorf("path required")
	}
	if wantSHA == "" {
		return "", fmt.Errorf("sha256 required")
	}
	fi, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !fi.Mode().IsRegular() {
		return "", fmt.Errorf("not a regular file: %s", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	head := make([]byte, 4)
	n, _ := io.ReadFull(f, head)
	h.Write(head[:n])
	if _, err := io.Copy(h, f); err != nil {
		_ = f.Close()
		return "", err
	}
	_ = f.Close()
	if got := hex.EncodeToString(h.Sum(nil)); !strings.EqualFold(got, wantSHA) {
		return "", fmt.Errorf("sha256 mismatch: staged %s, expected %s", got, strings.ToLower(wantSHA))
	}
	if n < 4 || head[0] != 0x7f || head[1] != 'E' || head[2] != 'L' || head[3] != 'F' {
		return "", fmt.Errorf("not an ELF binary")
	}
	// write_file creates 0644; a binary that cannot be executed fails the probe
	// below with EACCES and looks like a bad build, so make it executable first.
	if err := os.Chmod(path, 0o755); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), versionProbeTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, path, "--version").CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("version probe failed: %v: %s", err, strings.TrimSpace(string(out)))
	}
	version = strings.TrimSpace(string(out))
	if version == "" {
		return "", fmt.Errorf("version probe printed nothing")
	}
	// One line, bounded: this string goes back on the wire and into CP rows.
	if i := strings.IndexByte(version, '\n'); i >= 0 {
		version = version[:i]
	}
	if len(version) > 200 {
		version = version[:200]
	}
	return version, nil
}

// ───────────────────── installing the staged binary ─────────────────────

// agentInstallPath is the file an upgrade renames over: this process's own
// binary, with symlinks resolved so we replace the real file rather than a
// symlink other tooling still expects to point somewhere.
//
// It is a variable for ONE reason — so the install can be tested. A test that
// let this resolve the truth would rename over the running test binary, which
// is the process every other test in this package is executing from, so the
// success path could not be exercised in-process at all and the only failure it
// could reach was a cross-device rename: precisely the case this file now
// handles instead of reporting. Nothing outside a test ever assigns to it.
var agentInstallPath = func() (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(self); err == nil {
		self = resolved
	}
	return self, nil
}

// stageIntoInstallDir returns the path that should be renamed over the
// installed agent, plus a cleanup for the temporary file it may have created.
//
// WHY this exists: rename(2) cannot cross a filesystem, and in a guest /tmp is
// a tmpfs while /usr/local/bin lives on the root disk. Every natural way to get
// a binary into a sandbox — write_file, the CP's files API, a curl inside the
// box — lands it in /tmp, so agent_upgrade answered
//
//	staged binary must be on the same filesystem as /usr/local/bin/invm-agent
//
// for exactly the staging path every caller reaches for first. The check was
// CORRECT and useless: it pushed a detail of the guest's mount layout onto a
// caller that cannot know it. Neither can the CP or an SDK — the mount table is
// a property of the template, not of the API.
//
// So the agent handles it. The verified bytes are always copied into the
// install DIRECTORY, fsynced, made executable, and that copy is what gets
// renamed. The publish stays a single atomic rename(2), which is the property
// that makes it safe to replace a file that is the running program.
//
// The copy is hashed as it is written and compared against the digest the
// caller already verified. Always copying is important even on one filesystem:
// it closes the pathname substitution window between the first digest check
// and rename. The bytes that get installed are the bytes hashed through the
// open source descriptor, never whatever later appears at the caller's path.
func stageIntoInstallDir(staged, installPath, wantSHA string) (renameFrom string, dropTemp func(), err error) {
	noop := func() {}
	dir := filepath.Dir(installPath)
	src, err := os.Open(staged)
	if err != nil {
		return "", noop, err
	}
	defer src.Close()
	// The temp is created in the install dir, which is the whole point, and is
	// dot-prefixed so a leftover from a crashed upgrade cannot be mistaken for
	// an installed tool by anything walking that directory.
	tmp, err := os.CreateTemp(dir, ".invm-agent-upgrade-*")
	if err != nil {
		return "", noop, fmt.Errorf("create temp in %s: %w", dir, err)
	}
	tmpName := tmp.Name()
	// Every failure below removes the temp. A leaked one is not merely untidy:
	// it is a full agent binary sitting on the guest's root filesystem, and the
	// disk it is filling is the one the customer's workload runs on.
	fail := func(e error) (string, func(), error) {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return "", noop, e
	}
	h := sha256.New()
	if _, err := io.Copy(io.MultiWriter(tmp, h), src); err != nil {
		return fail(fmt.Errorf("copy into %s: %w", dir, err))
	}
	if got := hex.EncodeToString(h.Sum(nil)); !strings.EqualFold(got, wantSHA) {
		return fail(fmt.Errorf("staged file changed during install: copied %s, verified %s", got, strings.ToLower(wantSHA)))
	}
	// fsync before the rename, not after. rename(2) is atomic with respect to
	// the directory entry, NOT to the file's contents: without this, a host
	// power loss moments after an upgrade can leave the agent's name pointing at
	// a file whose data never reached the disk. In a guest with no supervisor
	// that is an unbootable sandbox, which is the exact outcome every gate in
	// this file exists to avoid.
	if err := tmp.Sync(); err != nil {
		return fail(fmt.Errorf("fsync %s: %w", tmpName, err))
	}
	// os.CreateTemp makes 0600. fchmod through the open handle rather than
	// chmod by name, so nothing can substitute a different file underneath it.
	if err := tmp.Chmod(0o755); err != nil {
		return fail(fmt.Errorf("chmod %s: %w", tmpName, err))
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return "", noop, fmt.Errorf("close %s: %w", tmpName, err)
	}
	return tmpName, func() { _ = os.Remove(tmpName) }, nil
}

// sameFilesystem answers whether rename(2) between these two paths can work at
// all, by comparing the device the kernel reports for each.
func sameFilesystem(a, b string) (bool, error) {
	var sa, sb syscall.Stat_t
	if err := syscall.Stat(a, &sa); err != nil {
		return false, err
	}
	if err := syscall.Stat(b, &sb); err != nil {
		return false, err
	}
	return sa.Dev == sb.Dev, nil
}

// fsyncDir durably commits a rename. The rename's atomicity is a guarantee
// about ordering, not about persistence: the directory entry itself is only on
// disk once the DIRECTORY is synced. Best-effort — a filesystem that refuses to
// sync a directory is not a reason to fail an upgrade that has already landed.
func fsyncDir(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = d.Sync()
	_ = d.Close()
}

// ───────────────────── upgrade ─────────────────────

// upgradeGate admits exactly one agent_upgrade at a time.
//
// Two concurrent upgrades are not merely wasteful, they corrupt each other:
// the handoff state file is named after the pid, which both callers share, so
// the second overwrites the first's state — and then, if the second's rename
// fails (its staged file was consumed, or it lost the race to the first), its
// rollback DELETES that state file and puts FD_CLOEXEC back on descriptors the
// first upgrade is milliseconds from exec'ing through. The first agent then
// hands over into a new image with no state and no inherited listener, losing
// every managed process to a call that reported ok:false.
//
// A second caller is refused rather than queued: queueing behind an upgrade
// that is about to replace the process image achieves nothing, and the refusal
// is a truthful, actionable answer.
type upgradeMutex struct {
	mu       sync.Mutex
	inFlight bool
}

var upgradeGate upgradeMutex

func (g *upgradeMutex) enter() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.inFlight {
		return false
	}
	g.inFlight = true
	return true
}

func (g *upgradeMutex) leave() {
	g.mu.Lock()
	g.inFlight = false
	g.mu.Unlock()
}

// prepareAgentUpgrade does everything except the execve, and returns the
// execve as a closure plus its rollback. The split is the whole reason the
// caller ever sees a success: the reply has to be written and drained BEFORE
// the process image is replaced, because the exec closes the connection it
// would have been written on. Verification, state-path serialization and the
// install happen here so every predictable failure can still answer ok:false.
//
// Ordering is deliberate: verify → preflight state → copy+rehash → rename →
// reply grace → quiesce output → final state → clear CLOEXEC → execve. The final
// snapshot has to be after the reply grace or those 50ms of output disappear.
// A rare final-state/exec failure can no longer be returned on the spent RPC;
// the old image resumes its pumps and keeps serving, and the CP's post-upgrade
// version probe reports that the requested image was not adopted.
//
// The third return value is that rollback, and it is NOT optional for the
// caller. CLOEXEC is cleared only after the final state is written, immediately
// before exec. If exec fails, rollback seals those descriptors and resumes the
// old image's output pumps.
func prepareAgentUpgrade(r req) (out resp, commit func(), abort func()) {
	if !upgradeGate.enter() {
		return resp{OK: false, Error: "agent upgrade already in progress"}, nil, nil
	}
	// The gate is released by whichever of these happens: an early return here
	// (commit is still nil, so the deferred check fires), or the rollback, which
	// runs on a failed exec and on an abort. It is NOT released on the success
	// path — there, the process is about to stop existing. OnceFunc because a
	// failure path can reach both the rollback and the defer.
	release := sync.OnceFunc(upgradeGate.leave)
	defer func() {
		if commit == nil {
			release()
		}
	}()

	// A freeze's watchdog is a goroutine of this image. Re-exec would drop it
	// and leave a filesystem frozen with nothing to thaw it. Checked again,
	// under the freeze lock, right before the exec (upgradeFreezeBlock).
	if why := upgradeFreezeBlock(); why != "" {
		return resp{OK: false, Error: why + "; retry the upgrade after it thaws"}, nil, nil
	}
	newVersion, err := verifyStagedAgent(r.Path, r.SHA256)
	if err != nil {
		return resp{OK: false, Error: err.Error()}, nil, nil
	}
	self, err := agentInstallPath()
	if err != nil {
		return resp{OK: false, Error: "cannot resolve own path: " + err.Error()}, nil, nil
	}

	listenerFD, err := findVsockListenerFD()
	if err != nil {
		// Not fatal: the new image cold-listens. It costs a re-bind and a
		// sliver of downtime on the control channel, which is a far better
		// outcome than refusing to ship a fix.
		log.Printf("[invm-agent] upgrade: listener fd not found (%v) — new image will re-listen", err)
		listenerFD = -1
	}

	// Preflight serialization and the state path while we can still return a
	// failure. This is deliberately NOT the state used by the incoming image:
	// output and process state can change while the success reply drains, so the
	// commit closure rewrites it after quiescing the old output pumps.
	preflight := captureHandoffState(listenerFD)
	statePath := handoffStatePath()
	var finalState *handoffState
	var resumeOutputs func()
	gateHeld, freezeHeld, swapHeld := false, false, false
	var undoOnce sync.Once
	undo := func() {
		undoOnce.Do(func() {
			if finalState != nil {
				finalState.restoreCloexec()
			}
			if resumeOutputs != nil {
				resumeOutputs()
			}
			if freezeHeld {
				freezeMu.Unlock()
				freezeHeld = false
			}
			if swapHeld {
				swapMu.Unlock()
				swapHeld = false
			}
			if gateHeld {
				procHandoffGate.Unlock()
				gateHeld = false
			}
			_ = os.Remove(statePath)
			release()
		})
	}
	blob, err := json.Marshal(preflight)
	if err != nil {
		undo()
		return resp{OK: false, Error: "serialize state: " + err.Error()}, nil, nil
	}
	if err := os.WriteFile(statePath, blob, 0o600); err != nil {
		undo()
		return resp{OK: false, Error: "write state: " + err.Error()}, nil, nil
	}
	// Materialize the rename source. This is the FIRST thing written next to the
	// live binary, and it happens only now, after verification, after the state
	// capture and after the state file: a failure to serialize state must leave
	// the install directory untouched, and a rejected upgrade must never have
	// put a file there at all.
	renameFrom, dropTemp, err := stageIntoInstallDir(r.Path, self, r.SHA256)
	if err != nil {
		undo()
		return resp{OK: false, Error: "install: " + err.Error()}, nil, nil
	}
	// rename(2): atomic, and the only way to replace a RUNNING binary. Writing
	// over it in place returns ETXTBSY.
	if err := os.Rename(renameFrom, self); err != nil {
		dropTemp()
		undo()
		if le, ok := err.(*os.LinkError); ok && le.Err == syscall.EXDEV {
			// The copy above put the source in the install directory, so this
			// can now only mean the installed agent is itself a mount point
			// (a bind-mounted binary), where no rename can ever replace it.
			return resp{OK: false, Error: fmt.Sprintf("install: %s is on a different filesystem from its own directory (bind mount?)", self)}, nil, nil
		}
		return resp{OK: false, Error: "install: " + err.Error()}, nil, nil
	}
	// Persist the directory entry. Cheap, once per upgrade, and the difference
	// between "the new agent is installed" and "the new agent is installed
	// unless the host loses power in the next few seconds".
	fsyncDir(filepath.Dir(self))
	if renameFrom != r.Path {
		// The staged file was copied, not consumed, so remove it — the direct
		// rename path consumes it, and a caller should not have to care which
		// path its guest took. It also matters: /tmp is a tmpfs, so leaving a
		// spare agent binary there costs the guest several MiB of RAM in a box
		// whose floor is 512 MiB.
		_ = os.Remove(r.Path)
	}

	env := append([]string(nil), envWithout(handoffEnv)...)
	env = append(env, handoffEnv+"="+statePath)
	argv := append([]string(nil), os.Args...)

	commit = func() {
		// Give the reply time to leave. The bytes are already in the socket's
		// send buffer, but the exec closes that socket, and being explicit
		// costs 50ms once per upgrade.
		time.Sleep(handoffReplyGrace)

		// The files of a swap_files call are half way between two names.
		if swapHeld = swapLock(2 * swapFor); !swapHeld {
			log.Printf("[invm-agent] upgrade: a swap_files call does not end — continuing on the old image")
			undo()
			return
		}
		// No process may start or finish its group cleanup while descriptors are
		// rotated and captured. Closing the old readers wakes their pumps; waiting
		// for pumpWG proves every byte they consumed reached the rings. New output
		// then remains in the duplicated kernel fds for the incoming pumps.
		procHandoffGate.Lock()
		gateHeld = true
		// A freeze that landed during the reply grace (another connection)
		// would lose its watchdog to the exec just the same. The root's lock
		// is held from here to the exec, so none can land after this check.
		freezeMu.Lock()
		freezeHeld = true
		if rootFreezeHeld || volAnyFrozen() {
			log.Printf("[invm-agent] upgrade: a filesystem froze during the reply grace — continuing on the old image")
			undo()
			return
		}
		var rotateErr error
		resumeOutputs, rotateErr = rotateOutputPumpsForHandoff()
		if rotateErr != nil {
			log.Printf("[invm-agent] handoff output barrier failed: %v — continuing on the old image", rotateErr)
			undo()
			return
		}

		finalState = captureHandoffState(listenerFD)
		blob, err := json.Marshal(finalState)
		if err != nil {
			log.Printf("[invm-agent] serialize final handoff state: %v — continuing on the old image", err)
			undo()
			return
		}
		if err := os.WriteFile(statePath, blob, 0o600); err != nil {
			log.Printf("[invm-agent] write final handoff state: %v — continuing on the old image", err)
			undo()
			return
		}
		log.Printf("[invm-agent] upgrading %s → %s via execve (pid %d, %d managed procs)",
			agentVersion, newVersion, os.Getpid(), len(finalState.Procs))
		// Clear CLOEXEC only after the final state is durable, immediately before
		// execve. This removes the old 50ms window in which a tenant fork could
		// inherit the listener or a managed process pipe.
		finalState.clearCloexec()
		// The image it becomes sets its own OOM protection (control.go).
		oomExecFailed := oomBeforeExecve()
		if err := syscall.Exec(self, argv, env); err != nil {
			// Exec only returns on failure. The installed binary is already
			// the new one, so the old image keeps serving until something
			// restarts it — degraded, but alive, which is the right side to
			// fail on inside a guest with no supervisor.
			log.Printf("[invm-agent] execve %s failed: %v — continuing on the old image", self, err)
			oomExecFailed()
			undo()
		}
	}
	return resp{OK: true, AgentVersion: newVersion}, commit, undo
}

// upgradeFreezeBlock names a freeze that must thaw before an upgrade, or
// returns "" when there is none.
func upgradeFreezeBlock() string {
	if rootFrozen() {
		return "the root filesystem is frozen"
	}
	if volAnyFrozen() {
		return "a volume is frozen"
	}
	return ""
}

// envWithout returns the environment with one key removed. Used so a chain of
// upgrades never carries a stale PT_AGENT_HANDOFF (which would make the new
// image try to adopt a state file describing the wrong generation of fds).
func envWithout(key string) []string {
	all := os.Environ()
	out := make([]string, 0, len(all))
	for _, kv := range all {
		if i := strings.IndexByte(kv, '='); i > 0 && kv[:i] == key {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// ───────────────────── adoption ─────────────────────

// adoptHandoff rebuilds the agent's state after an execve. Returns the adopted
// vsock listener, or nil when this is an ordinary cold boot (no handoff env),
// in which case main takes the normal listen path.
//
// Every failure here is recoverable by falling back to a cold start, so none of
// them is fatal — but the listener needs care: if we hold the inherited
// listening socket and then also try to bind the port, the bind fails and the
// guest goes deaf. So a listener we cannot adopt is CLOSED before we give up on
// it.
func adoptHandoff() (net.Listener, error) {
	statePath := os.Getenv(handoffEnv)
	if statePath == "" {
		return nil, nil
	}
	// Unset immediately: the value is consumed exactly once, and leaving it in
	// the environment would also hand it to every process started with
	// os.Environ() as a base.
	_ = os.Unsetenv(handoffEnv)

	// Whatever happens below, no descriptor may still be inheritable when this
	// returns. The outgoing image cleared FD_CLOEXEC on everything it handed
	// over — that is how the descriptors got here — and adoptProc /
	// adoptVsockListener re-set it on each one they take. Anything left
	// unflagged is therefore something we FAILED to adopt: an unreadable or
	// unparseable state file, a version we do not understand, a stream that was
	// dropped mid-handover. Those cases fall back to a cold start and are
	// otherwise harmless, except that the descriptors are still open and still
	// inheritable, so every process the agent forks from then on — including
	// the customer's own exec — would receive them, the vsock listener among
	// them. Sealing here makes "we could not adopt it" cost a leaked fd instead
	// of a leaked control channel.
	defer sealInheritedFDs()

	blob, err := os.ReadFile(statePath)
	if err != nil {
		return nil, fmt.Errorf("read handoff state: %w", err)
	}
	var st handoffState
	if err := json.Unmarshal(blob, &st); err != nil {
		return nil, fmt.Errorf("parse handoff state: %w", err)
	}
	if st.Version != handoffStateVersion {
		return nil, fmt.Errorf("handoff state version %d, want %d", st.Version, handoffStateVersion)
	}
	// The file has served its purpose the moment it is parsed. Leaving it would
	// let a later cold boot with a stale env var adopt fds that no longer exist.
	_ = os.Remove(statePath)

	if st.AgentStartedAt > 0 {
		agentStartedAt = time.Unix(st.AgentStartedAt, 0)
	}

	for _, hp := range st.Procs {
		adoptProc(hp)
	}

	if st.ListenerFD < 0 {
		return nil, nil
	}
	l, err := adoptVsockListener(st.ListenerFD)
	if err != nil {
		// Drop the inherited socket so the cold path can bind the port.
		_ = unix.Close(st.ListenerFD)
		return nil, fmt.Errorf("adopt listener fd %d: %w", st.ListenerFD, err)
	}
	log.Printf("[invm-agent] adopted handoff from %s: listener fd %d, %d managed procs",
		st.AgentVersion, st.ListenerFD, len(st.Procs))
	return l, nil
}

// sealInheritedFDs sets FD_CLOEXEC on every descriptor this process holds
// except stdin/stdout/stderr, which a guest's console logging legitimately
// relies on being inherited.
//
// It is a backstop, not the mechanism: adoption re-flags each descriptor it
// takes. This catches the ones adoption never reached. Setting the flag is
// non-destructive — nothing is closed, and a descriptor the agent is actively
// using keeps working — so running it over the whole table is safe even though
// it is blunt.
func sealInheritedFDs() {
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return
	}
	for _, e := range entries {
		fd, err := strconv.Atoi(e.Name())
		if err != nil || fd <= 2 {
			continue
		}
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
		if err != nil || flags&unix.FD_CLOEXEC != 0 {
			continue
		}
		if err := setCloexec(fd, true); err != nil {
			log.Printf("[invm-agent] seal inherited fd %d: %v", fd, err)
			continue
		}
		log.Printf("[invm-agent] sealed inherited fd %d (not adopted; would have leaked into every child)", fd)
	}
}

// adoptProc reconstructs one registry record from the state file and restarts
// its output pumps. There is no exec.Cmd: this image did not fork the process,
// so it is reaped with a targeted wait4 instead (see reapAdopted).
func adoptProc(hp handoffProc) {
	bufBytes := procBufBytes()
	p := &managedProc{
		handle:     hp.Handle,
		pid:        hp.Pid,
		argv:       hp.Cmd,
		cwd:        hp.Cwd,
		startedAt:  time.Unix(hp.StartedAt, 0),
		timeoutMs:  hp.TimeoutMs,
		pty:        hp.PTY,
		cols:       hp.Cols,
		rows:       hp.Rows,
		stdout:     restoreProcRing(bufBytes, hp.StdoutTotal, hp.StdoutData),
		stderr:     restoreProcRing(bufBytes, hp.StderrTotal, hp.StderrData),
		running:    hp.Running,
		exitCode:   hp.ExitCode,
		exitSignal: syscall.Signal(hp.Signal),
		timedOut:   hp.TimedOut,
		done:       make(chan struct{}),
	}
	if hp.ExitedAt > 0 {
		p.exitedAt = time.Unix(hp.ExitedAt, 0)
	}
	// Re-wrap the inherited descriptors. os.NewFile does not validate, so a
	// number that did not survive would surface as EBADF on first use rather
	// than here — which is why the previous image only ever wrote fds it still
	// held.
	adopt := func(fd int, name string) *os.File {
		if fd < 0 {
			return nil
		}
		// Restore FD_CLOEXEC, cleared by the outgoing image purely to get the
		// descriptor through the exec. Without this every process the agent
		// starts from now on inherits these pipes — and the listening socket.
		if err := setCloexec(fd, true); err != nil {
			log.Printf("[invm-agent] adopt %s fd %d: set cloexec: %v", name, fd, err)
		}
		return os.NewFile(uintptr(fd), name)
	}
	if hp.PTY {
		ptmx := adopt(hp.PTYFD, "pty:"+hp.Handle)
		p.ptmx, p.stdin, p.stdoutR = ptmx, ptmx, ptmx
	} else {
		p.stdin = adopt(hp.StdinFD, "stdin:"+hp.Handle)
		p.stdoutR = adopt(hp.StdoutFD, "stdout:"+hp.Handle)
		p.stderrR = adopt(hp.StderrFD, "stderr:"+hp.Handle)
	}
	p.stdinClosed = p.stdin == nil
	p.stdoutEOF = p.stdoutR == nil
	p.stderrEOF = p.stderrR == nil

	procReg.add(p)
	p.startPumps()

	if !hp.Running && hp.GroupDone {
		// Finished, cleanup included, before the handover.
		p.completeExit()
		return
	}
	if !hp.Running {
		// The direct child already finished, but an inherited output fd may still
		// need its bounded drain. proc_wait completes after that final cleanup.
		go func() {
			p.finishProcessGroup()
			p.completeExit()
		}()
		return
	}
	go p.reapAdopted()
	if hp.TimeoutMs > 0 {
		// Re-arm what is LEFT of the deadline. Restarting the full timeout
		// would let a caller extend a process's budget indefinitely by
		// upgrading the agent; dropping it would grant an unlimited one.
		remaining := p.startedAt.Add(time.Duration(hp.TimeoutMs) * time.Millisecond).Sub(time.Now())
		p.armTimeout(remaining)
	}
}

// reapAdopted waits for a process this image did not start.
//
// It must be a TARGETED wait4(pid), never a global wait4(-1) reaper. The agent
// frequently runs as PID 1, so every orphan in the guest reparents to it and a
// global reaper looks tempting — but it would consume exit statuses belonging
// to concurrent exec/pty calls, which use exec.Cmd.Wait (itself a targeted
// wait4). The Go runtime and a hand-rolled reaper cannot both wait on the same
// child: whichever gets there first, the other gets ECHILD and reports a
// bogus failure for a command that succeeded.
func (p *managedProc) reapAdopted() {
	for {
		var ws syscall.WaitStatus
		_, err := syscall.Wait4(p.pid, &ws, 0, nil)
		switch {
		case err == syscall.EINTR:
			continue
		case err != nil:
			// ECHILD: it exited and was reaped between the state file being
			// written and this goroutine starting, so the status is gone. The
			// process IS finished, which is the part callers must not miss, and
			// -1 says "terminated, status genuinely unknown" — a meaning it can
			// only carry now that signal deaths report 128+N instead of also
			// claiming -1.
			if !p.markExited(-1, 0) {
				return
			}
			p.finishProcessGroup()
			p.completeExit()
			return
		case ws.Exited(), ws.Signaled():
			// The SAME decoder the exec.Cmd.Wait reaper uses, on the same
			// syscall.WaitStatus. An adopted process must report exactly what it
			// would have reported had the agent never been upgraded underneath
			// it: a caller cannot see which reaping path a handle went through,
			// so the two paths disagreeing about a SIGTERM would look like the
			// exit code changing at random.
			if !p.markExited(exitStatusOf(ws)) {
				return
			}
			p.finishProcessGroup()
			p.completeExit()
			return
		default:
			// Stopped/continued. We did not ask for WUNTRACED/WCONTINUED so
			// this should not happen; loop rather than report a false exit.
			continue
		}
	}
}

// ───────────────────── vsock listener fd ─────────────────────

// findVsockListenerFD locates the agent's listening AF_VSOCK socket by walking
// /proc/self/fd and asking the kernel about each descriptor.
//
// WHY a scan rather than asking the listener: github.com/mdlayher/vsock's
// Listener exposes neither File() nor SyscallConn() — the socket lives behind
// two unexported fields — so there is no supported way to get the number out of
// it. The kernel knows, though: SO_DOMAIN says AF_VSOCK and SO_ACCEPTCONN says
// "this one is listening", and exactly one descriptor in this process matches
// both (accepted connections have SO_ACCEPTCONN 0). That is also robust across
// vsock library upgrades in a way that reflecting into its internals would not
// be.
func findVsockListenerFD() (int, error) {
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return -1, err
	}
	for _, e := range entries {
		fd, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		dom, err := unix.GetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_DOMAIN)
		if err != nil || dom != unix.AF_VSOCK {
			continue
		}
		acc, err := unix.GetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_ACCEPTCONN)
		if err != nil || acc == 0 {
			continue
		}
		return fd, nil
	}
	return -1, fmt.Errorf("no listening AF_VSOCK socket in /proc/self/fd")
}

// adoptVsockListener wraps an inherited listening socket as a net.Listener.
//
// It cannot go through vsock.Listen (that would bind a second time) nor through
// net.FileListener (Go's net package does not know AF_VSOCK and rejects the
// address family). socket.New takes ownership of the raw descriptor, registers
// it with the runtime poller and knows how to decode a struct sockaddr_vm from
// accept(2) — everything below it is a thin net.Conn shim so the existing
// accept loop and handle() do not change at all.
func adoptVsockListener(fd int) (net.Listener, error) {
	if err := setCloexec(fd, true); err != nil {
		return nil, err
	}
	c, err := socket.New(fd, "vsock-listener")
	if err != nil {
		return nil, err
	}
	return &adoptedVsockListener{c: c}, nil
}

type adoptedVsockListener struct{ c *socket.Conn }

func (l *adoptedVsockListener) Accept() (net.Conn, error) {
	nc, sa, err := l.c.Accept(context.Background(), 0)
	if err != nil {
		return nil, err
	}
	return &adoptedVsockConn{c: nc, remote: vsockAddrOf(sa)}, nil
}

func (l *adoptedVsockListener) Close() error { return l.c.Close() }
func (l *adoptedVsockListener) Addr() net.Addr {
	return vsockAddr{cid: unix.VMADDR_CID_ANY, port: guestPort}
}

type adoptedVsockConn struct {
	c      *socket.Conn
	remote net.Addr
}

func (c *adoptedVsockConn) Read(b []byte) (int, error)  { return c.c.Read(b) }
func (c *adoptedVsockConn) Write(b []byte) (int, error) { return c.c.Write(b) }
func (c *adoptedVsockConn) Close() error                { return c.c.Close() }
func (c *adoptedVsockConn) LocalAddr() net.Addr {
	return vsockAddr{cid: unix.VMADDR_CID_ANY, port: guestPort}
}
func (c *adoptedVsockConn) RemoteAddr() net.Addr          { return c.remote }
func (c *adoptedVsockConn) SetDeadline(t time.Time) error { return c.c.SetDeadline(t) }
func (c *adoptedVsockConn) SetReadDeadline(t time.Time) error {
	return c.c.SetReadDeadline(t)
}
func (c *adoptedVsockConn) SetWriteDeadline(t time.Time) error {
	return c.c.SetWriteDeadline(t)
}

type vsockAddr struct {
	cid  uint32
	port uint32
}

func (a vsockAddr) Network() string { return "vsock" }
func (a vsockAddr) String() string  { return fmt.Sprintf("vm(%d):%d", a.cid, a.port) }

func vsockAddrOf(sa unix.Sockaddr) net.Addr {
	if v, ok := sa.(*unix.SockaddrVM); ok {
		return vsockAddr{cid: v.CID, port: v.Port}
	}
	return vsockAddr{}
}
