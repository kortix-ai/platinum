package main

// Managed processes — the registry behind the proc_* verbs.
//
// The distinction from `exec` is the whole point of this file. doExec is
// strictly request/response: it starts a command in its own process group and
// SIGKILLs that group the moment the call returns, precisely so a backgrounded
// grandchild cannot keep the RPC hanging. That makes it useless for anything
// that is supposed to OUTLIVE the call — a dev server, a build, a long test
// run. Callers worked around it with `setsid nohup … &`, which detaches the
// process from the agent entirely: nothing can then read its output, signal it,
// or learn its exit code, and the one time it mattered (prod 2026-07-30) the
// detached process held the exec pipe open and wedged the call for 30s.
//
// A managed process is owned by THIS registry, not by a socket. It survives the
// connection that started it, its output lands in a bounded ring buffer that a
// reconnecting caller can read from an absolute offset, and its exit status is
// retained after it dies so a caller that missed the exit can still collect it.
//
// Wire contract: docs/internal/guest-proc-protocol.md. Everything here is
// additive — every field added to req/resp is omitempty, so a caller that has
// never heard of proc_* sees byte-identical replies for the old verbs.

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

const (
	// Per-stream ring buffer size. 256 KiB × 2 streams × 64 procs is a 32 MiB
	// worst case, which is affordable in a guest whose floor is 512 MiB of RAM.
	// A slow reader costs BYTES (the oldest ones are dropped and reported as
	// such), never guest memory — that asymmetry is deliberate: an unbounded
	// buffer turns "customer forgot to poll a chatty server" into an OOM kill of
	// the whole VM.
	defaultProcBufBytes = 256 * 1024
	// Live-process ceiling. Exited-but-retained records are reclaimed before we
	// reject, so hitting this means 64 genuinely-running processes.
	defaultMaxProcs = 64
	// How long an exited record (status + final logs) is kept for a caller that
	// reconnects after the process finished.
	defaultRetainSec = 600
	// proc_logs response caps. The hard max exists because the whole reply is
	// one length-prefixed JSON frame and readJSON refuses anything over 16 MiB;
	// base64 inflates by 4/3, so 4 MiB per stream is the largest pair that
	// cannot bump into that ceiling.
	defaultLogsLimit = 64 * 1024
	maxLogsLimit     = 4 * 1024 * 1024
	// proc_wait bounds. The host reads the vsock reply with a deadline, so a
	// wait that outlives it would surface as a broken sandbox rather than a
	// timeout — 300s is the documented ceiling.
	defaultWaitMs = 30000
	maxWaitMs     = 300000
	// Janitor cadence. Retention is measured in minutes; polling every 30s is
	// precise enough and costs one wakeup.
	procJanitorInterval = 30 * time.Second
	// Once the direct child exits, ordinary descendants in its process group are
	// killed immediately. A deliberately detached session can still hold an
	// inherited output fd; give legitimate final bytes a bounded grace, then
	// close the reader so the managed stream has a terminal state.
	procOutputDrainGrace = time.Second
	procGroupExitGrace   = time.Second
	// How long the handoff barrier waits for one process's output pumps to
	// commit what they had already read. Pipes reach this in microseconds — the
	// close wakes the reader immediately. A PTY MASTER NEVER DOES: it is not
	// registered with Go's netpoller, so neither Close nor SetReadDeadline can
	// interrupt a read(2) already parked in the kernel (SetReadDeadline even
	// returns nil while doing nothing). Waiting on that is not slow, it is
	// permanent — see waitPumpsQuiesced.
	procPumpQuiesceGrace = 250 * time.Millisecond
	// A guest handler must never park forever behind a child that stopped
	// reading stdin. The API already caps one write at 1 MiB; this bounds time.
	procStdinWriteTimeout = 5 * time.Second
)

// ───────────────────── ring buffer ─────────────────────

// procRing is a bounded ring buffer addressed by ABSOLUTE byte offsets.
//
// The absolute accounting is the load-bearing part, not the ring. A caller
// reads logs over a connection that can drop at any moment (host restart,
// vsock hiccup, an agent_upgrade); when it comes back it must be able to say
// "give me everything after byte 4096" and get either exactly that, or an
// explicit count of how many bytes were evicted before it got there. Buffer
// positions cannot express that — after one wrap, position 0 means nothing.
//
// Invariants:
//
//	total                 bytes ever written, monotonically increasing
//	filled                bytes currently retained (≤ len(buf))
//	total - filled         absolute offset of the OLDEST retained byte
//	start                 index in buf of that oldest byte
type procRing struct {
	mu     sync.Mutex
	buf    []byte
	start  int
	filled int
	total  int64
}

func newProcRing(size int) *procRing {
	if size < 1 {
		size = 1
	}
	return &procRing{buf: make([]byte, size)}
}

// Write implements io.Writer so the output pumps can be a plain io.Copy.
// It never fails and never blocks on a reader: overflow evicts the oldest
// bytes, which ReadFrom later reports as `dropped`.
func (r *procRing) Write(p []byte) (int, error) {
	n := len(p)
	if n == 0 {
		return 0, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	size := len(r.buf)
	r.total += int64(n)
	// A single write larger than the whole buffer: only its tail can survive,
	// and it survives as the entire buffer. Handled separately because the
	// wrap arithmetic below would otherwise copy the same bytes repeatedly.
	if n >= size {
		copy(r.buf, p[n-size:])
		r.start = 0
		r.filled = size
		return n, nil
	}
	w := (r.start + r.filled) % size
	c := copy(r.buf[w:], p)
	if c < n {
		copy(r.buf, p[c:])
	}
	if r.filled+n > size {
		// Overwrote the oldest bytes — advance start past them.
		r.start = (r.start + (r.filled + n - size)) % size
		r.filled = size
	} else {
		r.filled += n
	}
	return n, nil
}

// ReadFrom returns the retained bytes starting at absolute `offset`, capped at
// `limit` (≤0 means "everything retained"). It reports:
//
//	data    the bytes, starting at offset+dropped
//	next    the absolute offset to pass on the NEXT call
//	dropped how many bytes were evicted before the caller reached them
//
// dropped > 0 is a HOLE, not a hiccup: the caller fell behind the writer and
// those bytes are gone forever. It is surfaced rather than papered over so a
// caller does not silently concatenate across a gap and, say, ship a truncated
// build log that looks complete.
//
// A reader that is AHEAD of the writer (offset > total, e.g. stale client
// state) gets no data and its offset back unchanged — never a rewind, because
// rewinding would re-deliver output the caller has already seen.
func (r *procRing) ReadFrom(offset int64, limit int) (data []byte, next int64, dropped int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if offset < 0 {
		offset = 0
	}
	earliest := r.total - int64(r.filled)
	if offset < earliest {
		dropped = earliest - offset
		offset = earliest
	}
	if offset >= r.total {
		return nil, offset, dropped
	}
	avail := r.total - offset
	if limit > 0 && int64(limit) < avail {
		avail = int64(limit)
	}
	idx := (r.start + int(offset-earliest)) % len(r.buf)
	out := make([]byte, avail)
	c := copy(out, r.buf[idx:])
	if int64(c) < avail {
		copy(out[c:], r.buf)
	}
	return out, offset + avail, dropped
}

// Total is the absolute byte count ever written — what proc_list reports as
// stdout_len/stderr_len. It is NOT the retained length; a caller comparing it
// against its own offset learns how far behind it is.
func (r *procRing) Total() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.total
}

// snapshot returns the retained bytes in write order plus the absolute total,
// which is exactly what an agent_upgrade has to carry across the execve for
// logs to survive it. See handoff.go.
func (r *procRing) snapshot() (total int64, data []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]byte, r.filled)
	c := copy(out, r.buf[r.start:])
	if c < r.filled {
		copy(out[c:], r.buf)
	}
	return r.total, out
}

// restoreProcRing rebuilds a ring from a snapshot. `total` is preserved so
// offsets a caller is holding from BEFORE the upgrade still address the same
// bytes afterwards — handles are stable across a handover, and so are offsets.
func restoreProcRing(size int, total int64, data []byte) *procRing {
	r := newProcRing(size)
	if len(data) > len(r.buf) {
		data = data[len(data)-len(r.buf):]
	}
	copy(r.buf, data)
	r.filled = len(data)
	r.start = 0
	r.total = total
	return r
}

// ───────────────────── managed process ─────────────────────

type managedProc struct {
	mu sync.Mutex
	// Writes share one pipe/PTY and must not interleave or overwrite each
	// other's deadlines.
	stdinMu sync.Mutex
	// Lets an upgrade stop the old image's readers and wait until every byte
	// already read reached its ring before execve replaces the goroutines.
	pumpWG sync.WaitGroup

	handle    string
	pid       int
	argv      []string
	cwd       string
	startedAt time.Time
	pty       bool
	cols      int
	rows      int

	// cmd is nil for a process ADOPTED across an agent_upgrade: the new image
	// never forked it, so there is no exec.Cmd to Wait on. Such a process is
	// reaped with a targeted syscall.Wait4 instead — see reapAdopted().
	cmd *exec.Cmd

	// stdin is the write end of the child's stdin pipe, or the PTY master in
	// PTY mode (where it is the same *os.File as ptmx and stdoutR).
	stdin       *os.File
	stdinClosed bool
	ptmx        *os.File
	stdoutR     *os.File
	stderrR     *os.File

	stdout *procRing
	stderr *procRing
	// EOF is separate from `running`: cmd.Wait can finish before the output
	// pumps append their final bytes. proc_logs exposes the combined state so a
	// tail never guesses that one quiet poll means the logs are complete.
	stdoutEOF bool
	stderrEOF bool

	// timeoutMs is retained (not just consumed by the timer) so an
	// agent_upgrade can re-arm the REMAINING deadline in the new image —
	// otherwise a handover would silently grant every timed process an
	// unlimited lifetime.
	timeoutMs int

	running  bool
	exitCode int
	// exitSignal is the signal that killed the process, or 0. Kept alongside
	// exitCode rather than derived from it: 128+N is a lossy encoding once N can
	// exceed 127 (real-time signals) and it is indistinguishable from a program
	// that genuinely exited with status 143, so the raw number is retained and
	// reported separately.
	exitSignal syscall.Signal
	exitedAt   time.Time
	timedOut   bool
	// done is closed exactly once after exit status AND final output cleanup are
	// recorded. proc_wait therefore returns with stable final logs.
	done       chan struct{}
	doneClosed bool
}

// exitStatusOf decodes a wait status into the (exit_code, signal) pair this
// protocol reports. It is THE single definition of that encoding, shared by
// both reaping paths — the exec.Cmd.Wait reaper in doProcStart and the raw
// syscall.Wait4 reaper for adopted processes in handoff.go — because those two
// paths disagreeing is precisely the bug this exists to prevent.
//
// A signal-terminated process reports 128+N, the encoding every shell and every
// SDK already speaks (SIGTERM → 143, SIGKILL → 137). The obvious alternative,
// os.ProcessState.ExitCode()'s -1, is wrong twice over: it throws away WHICH
// signal killed the process, and it collides with the conventional
// "unknown/error" sentinel, so a caller could not tell a SIGTERM from an agent
// that lost the status. -1 is therefore reserved here for the genuinely-unknown
// case (ECHILD: the status was reaped by someone else before we asked).
func exitStatusOf(ws syscall.WaitStatus) (code int, sig syscall.Signal) {
	switch {
	case ws.Signaled():
		return 128 + int(ws.Signal()), ws.Signal()
	case ws.Exited():
		return ws.ExitStatus(), 0
	default:
		// Stopped/continued/anything else: not a terminal status, and the
		// callers loop rather than reach this. Report "unknown" if it ever does.
		return -1, 0
	}
}

// markExited records the direct child's terminal state immediately, while
// drained can still be false. completeExit closes `done` after descendant and
// output cleanup so proc_wait also guarantees final logs are available.
func (p *managedProc) markExited(code int, sig syscall.Signal) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.running {
		return false
	}
	p.running = false
	p.exitCode = code
	p.exitSignal = sig
	p.exitedAt = time.Now()
	return true
}

func (p *managedProc) completeExit() {
	p.mu.Lock()
	if p.doneClosed {
		p.mu.Unlock()
		return
	}
	p.doneClosed = true
	done := p.done
	p.mu.Unlock()
	close(done)
}

func (p *managedProc) outputDrained() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.stdoutEOF && p.stderrEOF
}

// finishProcessGroup closes the lifecycle represented by one managed handle.
// Children that stayed in the process group are still ours even after the
// original leader exits, so kill that group rather than leaving an untracked
// background child consuming the guest's resources. A child that deliberately
// called setsid(2) left the group and cannot be reached without a cgroup; after
// a bounded drain grace we sever inherited output fds so it also cannot keep a
// stream open forever.
func (p *managedProc) finishProcessGroup() {
	procHandoffGate.RLock()
	defer procHandoffGate.RUnlock()
	if p.pid <= 1 {
		return
	}
	members := processGroupMembers(p.pid)
	if err := p.signal(syscall.SIGKILL, true); err != nil && err != syscall.ESRCH {
		// There is no caller waiting for this cleanup result. The process record
		// still reports the direct child's real status; this is best-effort
		// containment of anything it left behind.
		fmt.Fprintf(os.Stderr, "[invm-agent] cleanup process group %d: %v\n", p.pid, err)
	}
	for pid := range processGroupMembers(p.pid) {
		members[pid] = struct{}{}
	}
	// The agent is commonly PID 1, so descendants whose shell exited reparent
	// here. Reap only PIDs proven to belong to this managed group; a global
	// wait4(-1) would steal statuses from exec.Cmd.Wait.
	for pid := range members {
		go reapManagedOrphan(pid)
	}
	// kill(2) only queues the signal. Do not close the handle lifecycle while a
	// same-group descendant is still schedulable: callers use proc_wait as the
	// point after which cleanup is complete, not merely requested.
	groupDeadline := time.Now().Add(procGroupExitGrace)
	for processGroupHasLiveMembers(p.pid) && time.Now().Before(groupDeadline) {
		time.Sleep(5 * time.Millisecond)
	}
	deadline := time.Now().Add(procOutputDrainGrace)
	for !p.outputDrained() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if p.outputDrained() {
		return
	}
	p.mu.Lock()
	stdoutR, stderrR, ptmx := p.stdoutR, p.stderrR, p.ptmx
	p.mu.Unlock()
	if stdoutR != nil {
		_ = stdoutR.Close()
	}
	if stderrR != nil && stderrR != stdoutR {
		_ = stderrR.Close()
	}
	if ptmx != nil && ptmx != stdoutR && ptmx != stderrR {
		_ = ptmx.Close()
	}
}

func processGroupMembers(pgid int) map[int]struct{} {
	out := map[int]struct{}{}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return out
	}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 1 || pid == pgid {
			continue
		}
		stat, err := os.ReadFile("/proc/" + entry.Name() + "/stat")
		if err != nil {
			continue
		}
		closeParen := strings.LastIndexByte(string(stat), ')')
		if closeParen < 0 {
			continue
		}
		fields := strings.Fields(string(stat[closeParen+1:]))
		if len(fields) < 3 {
			continue
		}
		gotPGID, err := strconv.Atoi(fields[2])
		if err == nil && gotPGID == pgid {
			out[pid] = struct{}{}
		}
	}
	return out
}

func processGroupHasLiveMembers(pgid int) bool {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return false
	}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 1 || pid == pgid {
			continue
		}
		stat, err := os.ReadFile("/proc/" + entry.Name() + "/stat")
		if err != nil {
			continue
		}
		closeParen := strings.LastIndexByte(string(stat), ')')
		if closeParen < 0 {
			continue
		}
		fields := strings.Fields(string(stat[closeParen+1:]))
		if len(fields) < 3 {
			continue
		}
		gotPGID, err := strconv.Atoi(fields[2])
		if err == nil && gotPGID == pgid && fields[0] != "Z" && fields[0] != "X" {
			return true
		}
	}
	return false
}

func reapManagedOrphan(pid int) {
	for {
		var ws syscall.WaitStatus
		_, err := syscall.Wait4(pid, &ws, 0, nil)
		if err == syscall.EINTR {
			continue
		}
		return // success or ECHILD (another real parent owns it)
	}
}

// signal delivers sig to the process, or to its whole process group when
// group is true. The group form is the one that actually stops a shell that
// spawned children: signalling only the direct child leaves the tree running
// and reparented to PID 1 (which is this agent).
//
// Every managed process leads its own group — non-PTY procs get Setpgid, PTY
// procs get Setsid (which implies a new group) — so the group id is the pid.
func (p *managedProc) signal(sig syscall.Signal, group bool) error {
	if group {
		return syscall.Kill(-p.pid, sig)
	}
	return syscall.Kill(p.pid, sig)
}

// armTimeout SIGKILLs the process group after d and marks the record
// timed_out. d ≤ 0 fires immediately, which is the case after an
// agent_upgrade whose handover outlived the process's remaining budget.
//
// The timer is cancelled when the process exits on its own: a long-lived agent
// that has churned thousands of short-lived processes must not be sitting on
// thousands of armed timers.
func (p *managedProc) armTimeout(d time.Duration) {
	fire := func() {
		p.mu.Lock()
		if !p.running {
			p.mu.Unlock()
			return
		}
		p.timedOut = true
		p.mu.Unlock()
		_ = p.signal(syscall.SIGKILL, true)
	}
	if d <= 0 {
		go fire()
		return
	}
	timer := time.AfterFunc(d, fire)
	go func() { <-p.done; timer.Stop() }()
}

// pump copies one output stream into its ring until EOF. EOF here means every
// holder of the write end is gone, which is normally the process exiting; a
// setsid(2)-detached grandchild can hold it open longer, and that is fine —
// unlike doExec, nothing is waiting on this to return a reply.
func (p *managedProc) pump(f *os.File, ring *procRing) {
	if f == nil || ring == nil {
		return
	}
	_, _ = io.Copy(ring, f)
	// Release the fd once the stream is finished. Also clears it from the
	// handoff state: an fd we no longer hold must not be passed to the new
	// image, which would then dup a closed number.
	p.mu.Lock()
	switch f {
	case p.stdoutR:
		p.stdoutR = nil
		p.stdoutEOF = true
	case p.stderrR:
		p.stderrR = nil
		p.stderrEOF = true
	}
	ptmx := p.ptmx
	p.mu.Unlock()
	if f != ptmx {
		// The PTY master is also the stdin side; closing it here would make
		// proc_stdin fail for a process that is still alive behind a detached
		// child. Leave it to releaseFDs().
		_ = f.Close()
	}
}

// waitPumpsQuiesced waits for this record's output pumps to finish, bounded.
// It reports whether they actually did.
//
// The bound is the whole point, and it is not a timeout in the ordinary
// "something is slow" sense. The handoff barrier closes a pump's read
// descriptor to wake it; that works for a pipe and CANNOT work for a PTY
// master, which Go leaves in blocking mode outside the netpoller — a read(2)
// already parked in the kernel is unreachable from this process, so the pump
// goroutine does not exit until the execve replaces the whole image. An
// unbounded Wait here therefore does not wait, it deadlocks, and it deadlocks
// while holding procHandoffGate exclusively: every proc_* verb takes that lock
// to read, so ONE PTY process turned an operator upgrade into a guest whose
// entire managed-process surface stopped answering, permanently, while exec and
// files kept working and the box still reported healthy. Live-reproduced on
// 2026-08-12 before this bound existed.
//
// Returning false is safe to proceed on. A pump parked in read(2) is holding no
// bytes — everything it has consumed is already in the ring, because pump writes
// to the ring synchronously — so the snapshot taken after this call is complete
// as of now. What is given up is only the guarantee about bytes the child writes
// in the sliver between the snapshot and the execve, which the goroutine would
// have consumed and had nowhere to put. Losing a few bytes of terminal output in
// a sub-millisecond window is the correct trade against bricking the guest.
func (p *managedProc) waitPumpsQuiesced(d time.Duration) bool {
	done := make(chan struct{})
	// This goroutine outlives the function when the wait does not converge. That
	// is deliberate and bounded: the success path exec's moments later and takes
	// the whole image with it, and the abort path leaks one goroutine per
	// non-interruptible stream per abandoned upgrade — an operator action, not a
	// request path. Blocking to avoid it is the bug this function exists to fix.
	go func() { p.pumpWG.Wait(); close(done) }()
	select {
	case <-done:
		return true
	case <-time.After(d):
		return false
	}
}

func (p *managedProc) startPumps() {
	p.mu.Lock()
	stdoutR, stderrR := p.stdoutR, p.stderrR
	stdout, stderr := p.stdout, p.stderr
	p.mu.Unlock()
	if stdoutR != nil && stdout != nil {
		p.pumpWG.Add(1)
		go func() { defer p.pumpWG.Done(); p.pump(stdoutR, stdout) }()
	}
	if stderrR != nil && stderr != nil && stderrR != stdoutR {
		p.pumpWG.Add(1)
		go func() { defer p.pumpWG.Done(); p.pump(stderrR, stderr) }()
	}
}

// releaseFDs closes everything the record still owns. Called when the record is
// GC'd, never before: proc_logs must keep working for the whole retention
// window, and it reads from the rings, not the fds.
func (p *managedProc) releaseFDs() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, f := range []*os.File{p.stdoutR, p.stderrR, p.stdin, p.ptmx} {
		if f != nil {
			_ = f.Close()
		}
	}
	p.stdoutR, p.stderrR, p.stdin, p.ptmx = nil, nil, nil, nil
	p.stdinClosed = true
}

func (p *managedProc) info() procInfo {
	p.mu.Lock()
	defer p.mu.Unlock()
	pi := procInfo{
		Handle:    p.handle,
		Pid:       p.pid,
		Cmd:       p.argv,
		StartedAt: p.startedAt.Unix(),
		Running:   p.running,
		ExitCode:  p.exitCode,
		Signal:    int(p.exitSignal),
		PTY:       p.pty,
		TimedOut:  p.timedOut,
		StdoutLen: p.stdout.Total(),
		StderrLen: p.stderr.Total(),
	}
	if !p.exitedAt.IsZero() {
		pi.ExitedAt = p.exitedAt.Unix()
	}
	return pi
}

// procInfo is one row of proc_list. Field names are the wire contract; the
// bools and exit_code are deliberately NOT omitempty, because a list row is
// only ever read as a whole and a caller reading `running` or `timed_out` must
// be able to tell false from absent — `omitempty` on a bool erases exactly the
// half of the answer that says "this process has exited".
//
// `signal` is the one exception, and it is safe as omitempty for a reason that
// does not apply to the bools: 0 is not a signal any process can be killed by,
// so absent and 0 mean the same thing (not signal-terminated) and no
// information is lost. It carries WHICH signal ended the process, so a caller
// does not have to reverse the 128+N arithmetic in exit_code — and can tell a
// real `exit 143` apart from a SIGTERM.
type procInfo struct {
	Handle    string   `json:"handle"`
	Pid       int      `json:"pid"`
	Cmd       []string `json:"cmd"`
	StartedAt int64    `json:"started_at"`
	Running   bool     `json:"running"`
	ExitCode  int      `json:"exit_code"`
	Signal    int      `json:"signal,omitempty"`
	ExitedAt  int64    `json:"exited_at"`
	PTY       bool     `json:"pty"`
	TimedOut  bool     `json:"timed_out"`
	StdoutLen int64    `json:"stdout_len"`
	StderrLen int64    `json:"stderr_len"`
}

// ───────────────────── registry ─────────────────────

type procRegistry struct {
	mu    sync.Mutex
	procs map[string]*managedProc
	// starting counts slots RESERVED by a proc_start that has been admitted but
	// has not forked yet. Without it the cap is a check-then-act race: N
	// concurrent proc_starts each read count() == max-1, each decide there is
	// room, and the guest ends up with max+N-1 live processes. That is not a
	// theoretical window — 24 simultaneous starts against PT_PROC_MAX=4
	// produced 24 running processes. The cap exists to stop a caller forking a
	// guest to death, so it has to hold under exactly the concurrency that
	// would do it.
	starting int
}

// procReg is the process-side of the agent's state. It is deliberately a
// package-level singleton: it IS the agent's ownership of those processes, and
// there is exactly one agent per guest.
var procReg = &procRegistry{procs: map[string]*managedProc{}}

// The final handoff takes the write side. Process starts and exit cleanup take
// the read side, so no process or output descriptor appears or disappears in
// the snapshot-to-exec window.
var procHandoffGate sync.RWMutex

// Lock order is always registry.mu → managedProc.mu. Never the reverse: the
// janitor walks the map holding registry.mu and then touches each record.

func (reg *procRegistry) get(handle string) *managedProc {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	return reg.procs[handle]
}

func (reg *procRegistry) add(p *managedProc) {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	reg.procs[p.handle] = p
}

func (reg *procRegistry) all() []*managedProc {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	out := make([]*managedProc, 0, len(reg.procs))
	for _, p := range reg.procs {
		out = append(out, p)
	}
	return out
}

func (reg *procRegistry) count() int {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	return len(reg.procs)
}

// gcExited drops records whose retention window has elapsed. Returns how many
// went. Running processes are never touched, however old.
func (reg *procRegistry) gcExited(now time.Time) int {
	procHandoffGate.RLock()
	defer procHandoffGate.RUnlock()
	retain := procRetention()
	reg.mu.Lock()
	dead := reg.gcExitedLocked(now, retain)
	reg.mu.Unlock()
	for _, p := range dead {
		p.releaseFDs()
	}
	return len(dead)
}

// gcExitedLocked is the sweep itself, with reg.mu already held, so admit() can
// do it as part of one atomic capacity decision. It only unlinks; closing the
// fds is left to the caller because releaseFDs must not run under reg.mu (lock
// order is registry.mu → managedProc.mu, and a close is a syscall we have no
// reason to serialise the whole registry behind).
func (reg *procRegistry) gcExitedLocked(now time.Time, retain time.Duration) []*managedProc {
	var dead []*managedProc
	for h, p := range reg.procs {
		p.mu.Lock()
		expired := !p.running && !p.exitedAt.IsZero() && now.Sub(p.exitedAt) >= retain
		p.mu.Unlock()
		if expired {
			dead = append(dead, p)
			delete(reg.procs, h)
		}
	}
	return dead
}

// reclaimLocked frees slots for a new process when the registry is at its cap,
// by evicting exited records OLDEST-EXIT-FIRST and ignoring the retention
// window. reg.mu must be held; the returned records still own their fds and are
// released by the caller, outside the lock.
//
// Retention is a courtesy to a reconnecting caller; capacity is not. The
// protocol promises that a rejected proc_start means 64 genuinely-RUNNING
// processes, so an exited record must never be the reason a start fails. A
// `want` below zero therefore means "evict every exited record": the registry
// is over its cap even after the sweep, and holding a corpse in preference to
// admitting live work is the wrong way round.
func (reg *procRegistry) reclaimLocked(want int) []*managedProc {
	type victim struct {
		handle string
		p      *managedProc
		at     time.Time
	}
	var exited []victim
	for h, p := range reg.procs {
		p.mu.Lock()
		if !p.running {
			exited = append(exited, victim{h, p, p.exitedAt})
		}
		p.mu.Unlock()
	}
	sort.Slice(exited, func(i, j int) bool { return exited[i].at.Before(exited[j].at) })
	var dead []*managedProc
	for _, v := range exited {
		if len(reg.procs) <= want {
			break
		}
		delete(reg.procs, v.handle)
		dead = append(dead, v.p)
	}
	return dead
}

// admit reserves one slot for a proc_start, or refuses. Retention sweep,
// forced reclaim of exited records and the capacity test all happen under a
// SINGLE hold of reg.mu, which is the only way the cap actually caps: the
// previous shape (gcExited → count → reclaim → count → fork → add) released
// the lock between the test and the insert, so every concurrent caller passed
// the same test.
//
// Returns the live count observed, purely so the rejection can say how many
// processes are actually running.
func (reg *procRegistry) admit(max int, now time.Time) (int, bool) {
	retain := procRetention()
	reg.mu.Lock()
	// Expired records go first — an expired record must never be the reason a
	// start fails.
	dead := reg.gcExitedLocked(now, retain)
	if len(reg.procs)+reg.starting >= max {
		// Still full: sacrifice exited-but-retained records regardless of the
		// retention window, oldest exit first. The protocol promises a
		// rejection means max_procs genuinely-RUNNING processes.
		dead = append(dead, reg.reclaimLocked(max-1-reg.starting)...)
	}
	live := len(reg.procs) + reg.starting
	ok := live < max
	if ok {
		reg.starting++
	}
	reg.mu.Unlock()
	for _, p := range dead {
		p.releaseFDs()
	}
	return live, ok
}

// commitStart publishes a started process and releases the slot admit()
// reserved for it. Insert and release are one critical section so the total
// (records + reservations) never dips and lets an extra caller in.
func (reg *procRegistry) commitStart(p *managedProc) {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	reg.procs[p.handle] = p
	if reg.starting > 0 {
		reg.starting--
	}
}

// abandonStart releases a reservation for a start that failed before it forked
// (bad argv, no pipes, no entropy). Forgetting this would leak capacity: the
// registry would refuse work forever while holding no processes at all.
func (reg *procRegistry) abandonStart() {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	if reg.starting > 0 {
		reg.starting--
	}
}

// startProcJanitor runs the retention sweep. One goroutine for the life of the
// agent; it holds no reference to any connection, which is the point — records
// must expire whether or not anyone is still talking to us.
func startProcJanitor() {
	go func() {
		t := time.NewTicker(procJanitorInterval)
		defer t.Stop()
		for range t.C {
			procReg.gcExited(time.Now())
		}
	}()
}

// ───────────────────── knobs ─────────────────────

func envInt(key string, def int) int {
	v := os.Getenv(key)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return def
	}
	return n
}

func procBufBytes() int { return envInt("PT_PROC_BUF_BYTES", defaultProcBufBytes) }
func procMax() int      { return envInt("PT_PROC_MAX", defaultMaxProcs) }
func procRetention() time.Duration {
	return time.Duration(envInt("PT_PROC_RETAIN_SEC", defaultRetainSec)) * time.Second
}

// newProcHandle mints an opaque per-boot handle. crypto/rand rather than a
// counter: handles are the only authorization a caller needs to signal a
// process, so they must not be guessable by a neighbouring process that can
// reach the agent.
func newProcHandle() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("entropy unavailable: %w", err)
	}
	return "p_" + hex.EncodeToString(b[:]), nil
}

// ───────────────────── verbs ─────────────────────

func doProcStart(r req) resp {
	procHandoffGate.RLock()
	defer procHandoffGate.RUnlock()
	if len(r.Cmd) == 0 {
		return resp{OK: false, Error: "empty cmd"}
	}
	cwd := r.Cwd
	if cwd == "" {
		cwd = "/"
	}
	if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
		return resp{OK: false, Error: "cwd not a directory: " + cwd}
	}

	// Capacity, decided atomically. Expired records go first; if that is not
	// enough, exited records are sacrificed regardless of retention, so a
	// rejection means the guest really is running max_procs processes. The slot
	// is RESERVED until the fork succeeds — see admit().
	max := procMax()
	n, ok := procReg.admit(max, time.Now())
	if !ok {
		return resp{OK: false, Error: fmt.Sprintf("process registry full (%d running, max %d)", n, max)}
	}
	// From here on every early return has to give the slot back.
	admitted := true
	defer func() {
		if admitted {
			procReg.abandonStart()
		}
	}()

	handle, err := newProcHandle()
	if err != nil {
		return resp{OK: false, Error: err.Error()}
	}

	bufBytes := procBufBytes()
	p := &managedProc{
		handle:    handle,
		argv:      append([]string(nil), r.Cmd...),
		cwd:       cwd,
		startedAt: time.Now(),
		pty:       r.PTY,
		stdout:    newProcRing(bufBytes),
		stderr:    newProcRing(bufBytes),
		running:   true,
		// PTYs merge stderr into stdout and therefore have no stderr pump.
		stderrEOF: r.PTY,
		done:      make(chan struct{}),
		// Set BEFORE the record is published. Assigning it after
		// procReg.add(p) was a genuine data race (proven by -race against a
		// concurrent captureHandoffState, which reads it under p.mu): the
		// record is reachable from the registry the instant it is added, and
		// an agent_upgrade, proc_list or the janitor can be walking it on
		// another goroutine before the assignment lands.
		timeoutMs: r.TimeoutMs,
	}

	cmd := exec.Command(r.Cmd[0], r.Cmd[1:]...)
	cmd.Dir = cwd
	cmd.Env = append(childEnv(os.Environ()), r.Env...)

	if r.PTY {
		cols, rows := r.Cols, r.Rows
		if cols <= 0 {
			cols = 80
		}
		if rows <= 0 {
			rows = 24
		}
		// A PTY-backed program that sees no TERM renders as a dumb teletype
		// (no clear, no colour, readline in fallback mode) — same value the
		// legacy pty op sets.
		cmd.Env = append(cmd.Env, "TERM=xterm-256color")
		// StartWithSize sets Setsid+Setctty. Do NOT also set Setpgid: after
		// setsid(2) the child is a session leader and setpgid(2) on a session
		// leader fails with EPERM, which would kill every PTY start. The
		// session gives it its own process group anyway (pgid == pid), so
		// group signalling works identically.
		var ptmx *os.File
		if cmd, err = startWork(cmd, func(cmd *exec.Cmd) (err error) { // control.go
			ptmx, err = pty.StartWithSize(cmd, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)})
			return err
		}); err != nil {
			return resp{OK: false, Error: err.Error(), ExitCode: 127}
		}
		p.cmd = cmd
		p.pid = cmd.Process.Pid
		p.cols, p.rows = cols, rows
		// One fd plays three roles in PTY mode: the master IS stdin, IS the
		// output source, and IS the resize target. stderr stays empty by
		// construction — a terminal merges the two streams, and the protocol
		// says so explicitly.
		p.ptmx, p.stdin, p.stdoutR = ptmx, ptmx, ptmx
	} else {
		inR, inW, e1 := os.Pipe()
		outR, outW, e2 := os.Pipe()
		errR, errW, e3 := os.Pipe()
		if e1 != nil || e2 != nil || e3 != nil {
			for _, f := range []*os.File{inR, inW, outR, outW, errR, errW} {
				if f != nil {
					_ = f.Close()
				}
			}
			return resp{OK: false, Error: "pipe alloc failed", ExitCode: -1}
		}
		cmd.Stdin, cmd.Stdout, cmd.Stderr = inR, outW, errW
		// Own process group so proc_signal/proc_kill can reach the whole tree.
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if cmd, err = startWork(cmd, (*exec.Cmd).Start); err != nil { // control.go
			for _, f := range []*os.File{inR, inW, outR, outW, errR, errW} {
				_ = f.Close()
			}
			// Shell convention: 127 = command not found, matching doExec.
			return resp{OK: false, Error: err.Error(), ExitCode: 127}
		}
		// Drop the ends the child owns. If the parent kept the write ends, the
		// read ends would never EOF and the pumps would run forever.
		_ = inR.Close()
		_ = outW.Close()
		_ = errW.Close()
		p.cmd = cmd
		p.pid = cmd.Process.Pid
		p.stdin, p.stdoutR, p.stderrR = inW, outR, errR
	}

	procReg.commitStart(p)
	admitted = false // the reservation became a record
	p.startPumps()

	// THE critical difference from doExec: nothing here kills the process when
	// the RPC returns. The reaper only records the status.
	go func() {
		err := cmd.Wait()
		code, sig := 0, syscall.Signal(0)
		if ee, ok := err.(*exec.ExitError); ok {
			// NOT ee.ExitCode(): it answers -1 for every signal death, which
			// discards the signal AND collides with the "unknown" sentinel. A
			// SIGTERMed process reported exit_code -1 — observed live — so a
			// caller could not tell a clean shutdown from a lost status. The raw
			// WaitStatus has the signal in it; exitStatusOf turns it into the
			// 128+N encoding every shell and SDK already speaks, and the adopted
			// reaper in handoff.go decodes the identical struct through the
			// identical function so the two paths cannot drift.
			if ws, ok := ee.Sys().(syscall.WaitStatus); ok {
				code, sig = exitStatusOf(ws)
			} else {
				code = ee.ExitCode()
			}
		} else if err != nil {
			// Not an ExitError at all: the wait itself failed, so the status is
			// genuinely unknown. -1 is reserved for exactly this.
			code = -1
		}
		if !p.markExited(code, sig) {
			return
		}
		// cmd.Wait only describes the original child. `drained:false` remains
		// explicit while the rest of its group and output are being closed.
		p.finishProcessGroup()
		p.completeExit()
	}()

	if r.TimeoutMs > 0 {
		p.armTimeout(time.Duration(r.TimeoutMs) * time.Millisecond)
	}

	return resp{OK: true, Handle: p.handle, Pid: p.pid}
}

func doProcList() resp {
	all := procReg.all()
	out := make([]procInfo, 0, len(all))
	for _, p := range all {
		out = append(out, p.info())
	}
	// Stable, oldest-first: a map walk is randomised, and a caller diffing two
	// list replies should not see phantom reordering.
	sort.Slice(out, func(i, j int) bool {
		if out[i].StartedAt != out[j].StartedAt {
			return out[i].StartedAt < out[j].StartedAt
		}
		return out[i].Handle < out[j].Handle
	})
	return resp{OK: true, Procs: out}
}

func doProcLogs(r req) resp {
	p := procReg.get(r.Handle)
	if p == nil {
		return resp{OK: false, Error: "unknown handle"}
	}
	limit := int(r.Limit)
	if limit <= 0 {
		limit = defaultLogsLimit
	}
	if limit > maxLogsLimit {
		limit = maxLogsLimit
	}
	p.mu.Lock()
	running, code, timedOut, sig := p.running, p.exitCode, p.timedOut, p.exitSignal
	drained := p.stdoutEOF && p.stderrEOF
	p.mu.Unlock()
	// Sample EOF before reading the rings. A pump appends its final bytes before
	// setting EOF; sampling it afterwards could certify an earlier, empty read
	// as drained and make a tail stop before collecting those final bytes.
	so, soNext, soDrop := p.stdout.ReadFrom(r.Offset, limit)
	se, seNext, seDrop := p.stderr.ReadFrom(r.StderrOffset, limit)
	out := resp{
		OK: true,
		// Both bools go out EXPLICITLY, including when false. A caller tailing
		// logs decides whether to keep polling on `running`, and with the old
		// `bool,omitempty` the "stop, it is finished" answer was the one that
		// disappeared from the JSON.
		Running:       boolPtr(running),
		Drained:       boolPtr(drained),
		ExitCode:      code,
		Signal:        int(sig),
		TimedOut:      boolPtr(timedOut),
		StdoutOffset:  soNext,
		StderrOffset:  seNext,
		StdoutDropped: soDrop,
		StderrDropped: seDrop,
	}
	// base64, NOT a raw JSON string. Process output is arbitrary bytes; the
	// legacy exec verb puts them straight into a JSON string, where every
	// invalid UTF-8 sequence is silently replaced with U+FFFD — so a caller
	// reading a binary artifact or a latin-1 log got corrupted bytes with no
	// indication anything had happened.
	if len(so) > 0 {
		out.Stdout = base64.StdEncoding.EncodeToString(so)
	}
	if len(se) > 0 {
		out.Stderr = base64.StdEncoding.EncodeToString(se)
	}
	return out
}

// writeStdinBounded writes to a managed process's stdin without letting a child
// that has stopped reading park a guest handler forever.
//
// The obvious bound — SetWriteDeadline — is not available on every stream we
// own, and discovering that the hard way is what this function exists to stop.
// Go registers a pipe with its netpoller, so a deadline works there. A PTY
// MASTER ADOPTED ACROSS AN UPGRADE does not: the new image rebuilds it with
// os.NewFile over a character device, which Go leaves in blocking mode outside
// the poller, and SetWriteDeadline answers "file type does not support
// deadline". Treating that as a failed write is how every PTY process in a guest
// silently lost its stdin the moment its agent was upgraded — the terminal was
// fine, only our ability to put a clock on it was missing.
//
// So: use the deadline when the file supports one (no goroutine, no allocation
// on the common path), and a watchdog when it does not. The watchdog cannot
// cancel the write — that is exactly the capability that is absent — so a
// timed-out write leaves one goroutine parked until the child drains its
// terminal or dies. That is bounded by the process's own lifetime, and it is the
// same trade the output pumps make for the same reason.
func writeStdinBounded(w *os.File, b []byte, d time.Duration) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	if err := w.SetWriteDeadline(time.Now().Add(d)); err == nil {
		defer func() { _ = w.SetWriteDeadline(time.Time{}) }()
		return w.Write(b)
	}
	type result struct {
		n   int
		err error
	}
	ch := make(chan result, 1)
	go func() {
		n, err := w.Write(b)
		ch <- result{n, err}
	}()
	select {
	case res := <-ch:
		return res.n, res.err
	case <-time.After(d):
		return 0, fmt.Errorf("stdin write timed out after %s: the process is not reading its input", d)
	}
}

func doProcStdin(r req) resp {
	procHandoffGate.RLock()
	defer procHandoffGate.RUnlock()
	p := procReg.get(r.Handle)
	if p == nil {
		return resp{OK: false, Error: "unknown handle"}
	}
	var data []byte
	if r.Data != "" {
		var err error
		data, err = base64.StdEncoding.DecodeString(r.Data)
		if err != nil {
			return resp{OK: false, Error: "data must be base64: " + err.Error()}
		}
	}
	p.mu.Lock()
	w, closed, isPTY := p.stdin, p.stdinClosed, p.pty
	p.mu.Unlock()
	if closed || w == nil {
		return resp{OK: false, Error: "stdin closed"}
	}
	p.stdinMu.Lock()
	defer p.stdinMu.Unlock()
	written := 0
	if len(data) > 0 {
		n, err := writeStdinBounded(w, data, procStdinWriteTimeout)
		written = n
		if err != nil {
			return resp{OK: false, Error: err.Error(), Written: written}
		}
	}
	if r.CloseStdin {
		if isPTY {
			// There is no way to close "just stdin" on a PTY: the master is the
			// whole terminal, and closing it would tear down the output side
			// and SIGHUP the session. The terminal's own EOF is ^D (EOT, 0x04)
			// in canonical mode, which is precisely the EOF a line-reading
			// program is waiting for — so that is what close_stdin means here.
			if _, err := writeStdinBounded(w, []byte{0x04}, procStdinWriteTimeout); err != nil {
				return resp{OK: false, Error: err.Error(), Written: written}
			}
		} else {
			p.mu.Lock()
			p.stdinClosed = true
			p.stdin = nil
			p.mu.Unlock()
			if err := w.Close(); err != nil {
				return resp{OK: false, Error: err.Error(), Written: written}
			}
		}
	}
	return resp{OK: true, Written: written}
}

func doProcSignal(r req) resp {
	p := procReg.get(r.Handle)
	if p == nil {
		return resp{OK: false, Error: "unknown handle"}
	}
	if r.Signal <= 0 || r.Signal > 64 {
		return resp{OK: false, Error: "invalid signal"}
	}
	// group defaults to TRUE when absent — hence the pointer. Signalling only
	// the direct child is almost never what a caller means: `sh -c "npm start"`
	// forwards nothing, so a SIGTERM to the shell alone leaves the server
	// running and reparented to this agent.
	group := r.Group == nil || *r.Group
	p.mu.Lock()
	running := p.running
	p.mu.Unlock()
	if !running {
		return resp{OK: false, Error: "process not running"}
	}
	if err := p.signal(syscall.Signal(r.Signal), group); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return resp{OK: true}
}

func doProcKill(r req) resp {
	p := procReg.get(r.Handle)
	if p == nil {
		return resp{OK: false, Error: "unknown handle"}
	}
	p.mu.Lock()
	running := p.running
	p.mu.Unlock()
	if !running {
		// Idempotent by design: "make sure this is dead" has already succeeded.
		// The record is retained either way, so the caller can still read the
		// exit code and the tail of the logs.
		return resp{OK: true}
	}
	if err := p.signal(syscall.SIGKILL, true); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	// Bare {"ok":true}, the same reply as the already-dead case. Reporting
	// running:true here (the process is briefly still alive — SIGKILL is
	// asynchronous) made the answer differ depending on whether the caller
	// happened to lose the race, so a caller polling proc_kill saw the field
	// appear and disappear and could reasonably read the absence as "kill
	// declined". Liveness is what proc_list and proc_wait are for.
	return resp{OK: true}
}

func doProcResize(r req) resp {
	p := procReg.get(r.Handle)
	if p == nil {
		return resp{OK: false, Error: "unknown handle"}
	}
	p.mu.Lock()
	ptmx := p.ptmx
	p.mu.Unlock()
	if ptmx == nil {
		return resp{OK: false, Error: "not a pty"}
	}
	cols, rows := r.Cols, r.Rows
	if cols <= 0 || rows <= 0 || cols > 0xffff || rows > 0xffff {
		return resp{OK: false, Error: "invalid size"}
	}
	if err := pty.Setsize(ptmx, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)}); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	p.mu.Lock()
	p.cols, p.rows = cols, rows
	p.mu.Unlock()
	return resp{OK: true}
}

func doProcWait(r req) resp {
	p := procReg.get(r.Handle)
	if p == nil {
		return resp{OK: false, Error: "unknown handle"}
	}
	ms := r.TimeoutMs
	if ms <= 0 {
		ms = defaultWaitMs
	}
	if ms > maxWaitMs {
		ms = maxWaitMs
	}
	timer := time.NewTimer(time.Duration(ms) * time.Millisecond)
	defer timer.Stop()
	select {
	case <-p.done:
		p.mu.Lock()
		code, sig := p.exitCode, p.exitSignal
		p.mu.Unlock()
		// running:false and timed_out:false are stated OUT LOUD, not omitted.
		// This reply is the one a caller acts on — "it is done, here is the
		// status" — and under the old bool+omitempty it consisted of an exit
		// code with no indication of what it referred to.
		//
		// NOTE: timed_out is deliberately NOT set from the process's own
		// timeout. On this verb it means "the WAIT timed out" — a caller that
		// sees running:false must be able to trust exit_code. Whether the
		// process itself was killed by its timeout_ms is reported by proc_list.
		return resp{OK: true, Running: boolPtr(false), TimedOut: boolPtr(false), ExitCode: code, Signal: int(sig)}
	case <-timer.C:
		return resp{OK: true, Running: boolPtr(true), TimedOut: boolPtr(true)}
	}
}

// doAgentInfo is the capability probe. Cheap and side-effect free by contract:
// callers run it once per boot to decide whether this guest understands
// managed processes at all, and an agent too old to know the verb answers
// "unknown op: agent_info", which IS the negative version signal.
func doAgentInfo() resp {
	return resp{
		OK:           true,
		AgentVersion: agentVersion,
		ImageSHA256:  currentAgentImageSHA256(),
		// Coarse feature tags, not a version number. Add tags, never remove or
		// repurpose them — a caller gates behaviour on membership.
		Caps:      guestCaps(), // volshare.go
		Pid:       os.Getpid(),
		UptimeSec: int64(time.Since(agentStartedAt).Seconds()),
		ProcCount: procReg.count(),
	}
}
