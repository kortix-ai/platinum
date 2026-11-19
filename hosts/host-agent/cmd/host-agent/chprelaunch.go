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
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
)

// chGateScript reads one line from fd 3 and runs it; EOF, or a read error, is an
// abort. The line is chExecLine's output: `exec '<CH>' '<arg>' ...`.
const chGateScript = `IFS= read -r line <&3 || exit 75; exec 3<&-; eval "$line"`

// chPrelaunchEnabled: PT_CH_PRELAUNCH=0 restores the launch after the network.
func chPrelaunchEnabled() bool { return os.Getenv("PT_CH_PRELAUNCH") != "0" }

type chPrelaunch struct {
	sandboxID string
	id        *chVMIdentity // the per-VM uid, allocated now and granted at release
	bin       string        // the CH binary the gate execs
	ready     chan struct{} // closed once the launch settled: cmd and w, or err
	cmd       *exec.Cmd
	w         *os.File
	err       error
	done      bool
}

// prelaunchCH starts the gated launcher for a VM whose CH arguments are args
// (nil for a create, which builds them later: only a VFIO launch's arguments
// change its privilege drop, and a create with GPUs does not prelaunch), or
// returns nil when the classic launch must be used: the switch is off, there is
// no systemd scope to hide, the launch keeps capabilities (VFIO), or an
// argument cannot travel on one line.
func prelaunchCH(sandboxID string, cpu, ramMb int, args []string, chLog *os.File) *chPrelaunch {
	if !chPrelaunchEnabled() || !useSystemdRun() || len(chKeepCaps(args)) > 0 {
		return nil
	}
	for _, a := range args {
		if strings.ContainsAny(a, "\n\x00") {
			return nil
		}
	}
	p := &chPrelaunch{sandboxID: sandboxID, ready: make(chan struct{})}
	if chPerVMEnabled() {
		id, err := chUIDs.allocate(sandboxID)
		if err != nil {
			return nil // the classic launch allocates again, and reports the failure
		}
		p.id = id
	}
	exe := chExecArgvAs(args, p.id)
	p.bin = exe[len(exe)-1]
	gate := chGateArgv(exe)
	go func() {
		// nil arguments identifies CREATE; resume has a populated --restore argv
		// and retains its measured, already-overlapped classic prelaunch.
		if args == nil {
			if p.startNativeCreate(gate, cpu, ramMb, chLog) {
				return
			}
		}
		p.start(func() *exec.Cmd { return scopedCmd(sandboxID, cpu, ramMb, gate) }, chLog)
	}()
	return p
}

// startNativeCreate settles only on success. A failed attempt has no surviving
// child or pipe; the unchanged scoped launcher owns retries and final errors.
func (p *chPrelaunch) startNativeCreate(gate []string, cpu, ramMb int, chLog *os.File) bool {
	r, w, err := os.Pipe()
	if err != nil {
		return false
	}
	cmd, err := startNativeCreateGate(gate, r, chLog, p.sandboxID, cpu, ramMb, nativeCreateScope)
	r.Close()
	if err != nil {
		w.Close()
		log.Printf("[host-agent] %s native CREATE scope unavailable, using systemd-run: %v", p.sandboxID, err)
		return false
	}
	p.cmd, p.w = cmd, w
	log.Printf("[host-agent] %s native CREATE scope admitted pid %d", p.sandboxID, cmd.Process.Pid)
	close(p.ready)
	return true
}

// start launches the gate through build (startScoped's scope relaunches
// included) and settles p.
func (p *chPrelaunch) start(build func() *exec.Cmd, chLog *os.File) {
	defer close(p.ready)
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
