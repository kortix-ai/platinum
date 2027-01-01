package main

// Prelaunch: a resumed VM's systemd scope is created while its network is being
// set up, not after.
//
// `systemd-run --scope` costs 25-33 ms on a prod host against 2.5 ms for a bare
// exec (.124, 2026-10-31): ~9 ms for systemd-run to start, ~2 ms of D-Bus
// handshake and ~16 ms for PID 1 to run the scope job. A resume paid all of it
// after its TAP, its config rewrite and its page-cache warm, so it sat on the
// critical path of every resume.
//
// So the resume starts the launcher first, with a gate where CH would be:
//
//   systemd-run --scope ... -- [setpriv ... --] /bin/sh -c <gate> pt-ch-gate
//
// The gate waits on an inherited pipe (fd 3). release() hands it CH's command
// line and closes the pipe, and the gate execs CH in place: the same pid, scope,
// uid, groups, no_new_privs, capability sets and rlimits that systemd-run and
// setpriv gave it, because exec changes none of them. abort() closes the pipe
// without a command, so the gate exits and its empty scope is collected (the
// scope is --collect). An agent that dies with a gate parked does the same: the
// pipe's only writer is gone.
//
// While it waits the gate is `sh` with "pt-ch-gate" in its argv, never
// cloud-hypervisor. The comm-based CH scans (procread.go, chscope.go,
// sweepOrphanCH) and `pgrep -f cloud-hypervisor` all pass it over. The jail
// is handed to CH's user at release, after the resume's own writes to it.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
	"syscall"
)

// chGateScript reads one line from fd 3 and runs it; EOF, or a read error, is an
// abort. The line is chExecLine's output: `exec '<CH>' '<arg>' ...`.
const chGateScript = `IFS= read -r line <&3 || exit 75; exec 3<&-; eval "$line"`

// chPrelaunchEnabled: PT_CH_PRELAUNCH=0 restores the launch after the network.
func chPrelaunchEnabled() bool { return os.Getenv("PT_CH_PRELAUNCH") != "0" }

// restorePrelaunchEnabled: PT_RESTORE_PRELAUNCH=1 gives a template restore
// (restoreCloneFrom) the gated launch too. Off by default, and PT_CH_PRELAUNCH=0
// still turns every prelaunch off.
//
// A burst of restores is where the classic launch costs most. Dev host
// 62.210.94.136 (8 cores, 2026-12-11), 50 VM-shaped scopes requested at once:
// each `systemd-run --scope` took 582 ms p50 / 628 ms p99 from its start to its
// exec, of which its own runqueue wait was 14 / 32 ms. The time goes to PID 1,
// which answers 50 concurrent systemd-run connections (each gets every unit's
// signals), not to CPU. The same 50 scopes admitted through ONE connection
// (nativeCreateScope, one job at a time) were parked in their scopes after
// 74-83 ms p50 / 128-132 ms p95 (two runs), and 50 parked gates released at once
// exec'd 3.5 ms p50 / 7.8 ms p99 after their go-ahead. So the restore's gate is
// admitted natively while its rootfs is cloned; systemd-run stays the fallback.
func restorePrelaunchEnabled() bool { return os.Getenv("PT_RESTORE_PRELAUNCH") == "1" }

// prelaunchVia is how a gate gets its scope: admitted through the agent's own
// PID 1 connection (chscope_native.go), or behind systemd-run (scopedCmd). A var
// so tests drive both without systemd.
var prelaunchVia = struct {
	admit  func(ctx context.Context, unit string, pid, cpu, cpuMax, ramMb int) error
	scoped func(sandboxID string, cpu, ramMb int, argv []string) *exec.Cmd
}{nativeCreateScope, scopedCmd}

type chPrelaunch struct {
	sandboxID string
	kind      string        // CREATE, RESUME or RESTORE: for the log
	id        *chVMIdentity // the per-VM uid, allocated now and granted at release
	bin       string        // the CH binary the gate execs
	ready     chan struct{} // closed once the launch settled: cmd and w, or err
	cmd       *exec.Cmd
	w         *os.File
	err       error
	done      bool
	via       string // "native" or "systemd-run": how the gate got its scope, once ready
}

// prelaunchCH starts the gated launcher for a VM whose CH arguments are args
// (nil for a create, which builds them later: only a launch with GPUs has more
// in front of CH than the privilege drop, and that create does not prelaunch), or
// returns nil when the classic launch must be used: the switch is off, there is
// no systemd scope to hide, the launch has GPUs, or an argument cannot travel on
// one line.
func prelaunchCH(sandboxID string, cpu, ramMb int, args []string, chLog *os.File) *chPrelaunch {
	// nil arguments identifies CREATE; resume has a populated --restore argv
	// and retains its measured, already-overlapped classic prelaunch.
	kind := "RESUME"
	if args == nil {
		kind = "CREATE"
	}
	return prelaunchCHVia(sandboxID, cpu, ramMb, args, chLog, kind, args == nil)
}

// prelaunchRestoreCH is a template restore's prelaunch (restoreCloneFrom), or
// nil (the classic launch) unless PT_RESTORE_PRELAUNCH=1. A restore's arguments
// are built later, at the release; they name no devices, so the privilege drop
// is the one a create without GPUs gets. The gate is admitted natively.
//
// Not under PT_CH_UID_PER_VM: the uid would be allocated when the jail is made,
// and the allocator's reconcile takes a uid whose process is not CH after its
// launch grace (chUIDLaunchGrace) for a leak and kills it. A restore's gate can
// wait that long behind a queued or slow reflink, so it keeps the classic launch,
// whose uid is allocated at the spawn.
func prelaunchRestoreCH(sandboxID string, cpu, ramMb int, chLog *os.File) *chPrelaunch {
	if !restorePrelaunchEnabled() || chPerVMEnabled() {
		return nil
	}
	return prelaunchCHVia(sandboxID, cpu, ramMb, nil, chLog, "RESTORE", true)
}

// prelaunchCHVia is prelaunchCH with the scope's admission chosen: native first
// tries the agent's own PID 1 connection, then systemd-run.
func prelaunchCHVia(sandboxID string, cpu, ramMb int, args []string, chLog *os.File, kind string, native bool) *chPrelaunch {
	if !chPrelaunchEnabled() || !useSystemdRun() || len(gpuArgs(args)) > 0 {
		return nil
	}
	if isPendingRecovery(sandboxID) || vmEnding(sandboxID) {
		return nil // the classic launch refuses it (startCH)
	}
	for _, a := range args {
		if strings.ContainsAny(a, "\n\x00") {
			return nil
		}
	}
	p := &chPrelaunch{sandboxID: sandboxID, kind: kind, ready: make(chan struct{})}
	if chPerVMEnabled() {
		id, err := chUIDs.allocate(sandboxID)
		if err != nil {
			return nil // the classic launch allocates again, and reports the failure
		}
		p.id = id
	}
	exe := chExecArgvAs(p.id)
	p.bin = exe[len(exe)-1]
	gate := chGateArgv(exe)
	go func() {
		if native && p.startNative(gate, cpu, ramMb, chLog) {
			return
		}
		p.start(func() *exec.Cmd { return prelaunchVia.scoped(sandboxID, cpu, ramMb, gate) }, chLog)
	}()
	return p
}

// startNative settles only on success. A failed attempt has no surviving
// child or pipe; the unchanged scoped launcher owns retries and final errors.
func (p *chPrelaunch) startNative(gate []string, cpu, ramMb int, chLog *os.File) bool {
	r, w, err := os.Pipe()
	if err != nil {
		return false
	}
	cmd, err := startNativeCreateGate(gate, r, chLog, p.sandboxID, cpu, ramMb, prelaunchVia.admit)
	r.Close()
	if err != nil {
		w.Close()
		log.Printf("[host-agent] %s native %s scope unavailable, using systemd-run: %v", p.sandboxID, p.kind, err)
		return false
	}
	p.cmd, p.w, p.via = cmd, w, "native"
	log.Printf("[host-agent] %s native %s scope admitted pid %d", p.sandboxID, p.kind, cmd.Process.Pid)
	close(p.ready)
	return true
}

// start launches the gate through build (startScoped's scope relaunches
// included) and settles p.
func (p *chPrelaunch) start(build func() *exec.Cmd, chLog *os.File) {
	defer close(p.ready)
	p.via = "systemd-run"
	r, w, err := os.Pipe()
	if err != nil {
		p.err = err
		return
	}
	cmd, err := startScoped(p.sandboxID, func() *exec.Cmd {
		c := build()
		c.ExtraFiles = []*os.File{r} // fd 3 in the launcher, the gate's pipe
		return c
	}, chLog)
	r.Close() // the launcher holds its own copy
	if err != nil {
		w.Close()
		p.err = err
		return
	}
	p.cmd, p.w = cmd, w
}

// errPrelaunchArgs: the gate takes CH's command on one line, and an argument
// held a newline or NUL. The gate is ended; launch the classic way (startCH).
var errPrelaunchArgs = errors.New("CH arguments cannot travel through the gate")

// errPrelaunchGone: the gate died while it waited (it never read its go-ahead),
// so CH never ran and a classic launch may take over. A restore's gate waits
// through the whole clone and warm, so restoreCloneFrom does take over.
var errPrelaunchGone = errors.New("the gate was gone before its go-ahead")

// release hands the jail to CH's user, then the gate its command line: from the
// write on, the process is CH. An error means CH never ran: the gate is aborted
// and the caller's start-failure cleanup applies, exactly as for startCH.
// errPrelaunchArgs alone means "use startCH instead".
func (p *chPrelaunch) release(args []string) (*exec.Cmd, error) {
	<-p.ready
	if p.err != nil {
		p.finish()
		return nil, p.err
	}
	for _, a := range args {
		if strings.ContainsAny(a, "\n\x00") {
			p.finish()
			return nil, errPrelaunchArgs
		}
	}
	if p.id != nil {
		if err := chUIDs.grantLaunch(p.sandboxID, p.id, args); err != nil {
			p.finish()
			return nil, fmt.Errorf("per-VM CH uid: %w", err)
		}
	} else {
		prepJailForCH(p.sandboxID, args)
	}
	_, err := p.w.WriteString(chExecLine(p.bin, args) + "\n")
	if errors.Is(err, syscall.EPIPE) {
		// The pipe has no reader: the gate was gone before its go-ahead and read
		// nothing, so CH never ran.
		err = fmt.Errorf("%w: %w", errPrelaunchGone, err)
	}
	if cerr := p.w.Close(); err == nil {
		err = cerr
	}
	p.w = nil
	if err != nil {
		p.finish()
		return nil, fmt.Errorf("CH gate: %w", err)
	}
	p.done = true
	if p.id != nil {
		chUIDs.bindPID(p.id.UID, p.cmd.Process.Pid)
		log.Printf("[ch-uid] %s: cloud-hypervisor pid %d runs as uid %d", p.sandboxID, p.cmd.Process.Pid, p.id.UID)
	}
	return p.cmd, nil
}

// abort ends a prelaunch that will not be released. Safe after release (a
// no-op) and more than once.
func (p *chPrelaunch) abort() {
	<-p.ready
	p.finish()
}

// finish ends a launch that will not become CH: EOF on the pipe, the launcher
// reaped, the per-VM uid released.
func (p *chPrelaunch) finish() {
	if p.done {
		return
	}
	p.done = true
	if p.w != nil {
		p.w.Close() // EOF: the gate exits 75 and its scope empties
		p.w = nil
	}
	if p.cmd != nil {
		cmd := p.cmd
		go func() { _ = cmd.Wait() }()
	}
	if p.id != nil {
		chUIDs.launchFailed(p.id.UID)
	}
}

// chGateArgv is exe (CH, maybe behind setpriv) with the gate where CH was: the
// privilege drop applies to the gate, and CH's own path is not on its argv.
func chGateArgv(exe []string) []string {
	return append(append([]string{}, exe[:len(exe)-1]...), "/bin/sh", "-c", chGateScript, "pt-ch-gate")
}

// chExecLine is the gate's command: `exec` and every word in single quotes, a
// quote inside a word written as '\”. chGateScript evals it, so the words reach
// execve exactly as given.
func chExecLine(bin string, args []string) string {
	var b strings.Builder
	b.WriteString("exec")
	for _, w := range append([]string{bin}, args...) {
		b.WriteString(" '")
		b.WriteString(strings.ReplaceAll(w, "'", `'\''`))
		b.WriteByte('\'')
	}
	return b.String()
}
