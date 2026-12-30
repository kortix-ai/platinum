package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Whose hypervisor a process is, and whether its VM can still run. Every stop,
// delete, sweep, start and recovery of this agent asks here, and nowhere else.
//
// "The process is gone" is not one question. A hypervisor whose main thread has
// left can have another one writing; one that was killed can sit in the kernel for
// hours behind a flush that no device answers, and never run its guest again; and
// one that has ended can have left a write behind that is still under way (io_uring,
// AIO). So there are four answers, and what each allows:
//
//	             volumes closed,      address, TAP and files given
//	             "stopped"/"deleted"  back, started here again
//	not known    no                   no
//	running      no                   no
//	killed       yes                  no
//	ended        yes                  once its root disk is let go (rootDiskFree)
//
// A volume is let go when its daemon has answered the close, which fails or
// finishes every request first: that answer is asked for apart from this one.

// vmState is what is known of one hypervisor.
type vmState int

const (
	vmUnknown vmState = iota // nothing tells
	vmRunning
	// vmKilled: the kernel has taken our SIGKILL and no vCPU thread is left. Its
	// guest does not run again, but it still has its files, its TAP and its address.
	vmKilled
	// vmEnded: every thread of it has gone.
	vmEnded
)

// vmProc is a hypervisor by its handle (a pidfd). The handle stays this process's
// when the kernel gives its number to another, so neither a signal nor an answer can
// be about anybody else.
type vmProc struct {
	pid    int
	p      *os.Process
	killed atomic.Bool
}

// openVMProc takes the handle of a process. os.ErrProcessDone says that there is
// none; any other error that nothing can be told about it.
func openVMProc(pid int) (*vmProc, error) {
	p, err := os.FindProcess(pid)
	if err != nil {
		return nil, err
	}
	if err := p.Signal(syscall.Signal(0)); errors.Is(err, os.ErrProcessDone) {
		return nil, err
	}
	v := &vmProc{pid: pid, p: p}
	// Without a handle Go goes by the number, which may be another process's by now.
	ended, err := v.waitEnd(0)
	if ended {
		err = os.ErrProcessDone // only its parent has still to look
	}
	if err != nil {
		v.release()
		return nil, err
	}
	return v, nil
}

// release lets go of the handle. Not for the one of this agent's own child: its Wait
// needs it.
func (v *vmProc) release() { _ = v.p.Release() }

// waitEnd waits up to d for the last thread of the process to go: that, and not the
// end of its main thread, is what makes a pidfd readable. d = 0 is one look.
func (v *vmProc) waitEnd(d time.Duration) (ended bool, err error) {
	for deadline := time.Now().Add(d); ; {
		slice := min(max(time.Until(deadline), 0), time.Second)
		var n int
		var perr error
		herr := v.p.WithHandle(func(fd uintptr) {
			n, perr = unix.Poll([]unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}, int(slice.Milliseconds()))
		})
		switch {
		case errors.Is(herr, os.ErrProcessDone):
			return true, nil // reaped: it was this agent's own child
		case herr != nil:
			return false, herr
		case perr != nil && perr != unix.EINTR:
			return false, perr
		case n > 0:
			return true, nil
		}
		if !time.Now().Before(deadline) {
			return false, nil
		}
	}
}

func (v *vmProc) ended() bool {
	ended, err := v.waitEnd(0)
	return ended && err == nil
}

func (v *vmProc) state() vmState {
	ended, err := v.waitEnd(0)
	switch {
	case err != nil:
		return vmUnknown
	case ended:
		return vmEnded
	case v.killed.Load() && !vcpuLeft(strconv.Itoa(v.pid)):
		return vmKilled
	}
	return vmRunning
}

// kill sends SIGKILL. nil says that the kernel has taken it, or that the process
// has ended, and never that it has ended because of it.
func (v *vmProc) kill() error {
	switch err := signalCH(v.p, syscall.SIGKILL); {
	case err == nil:
		v.killed.Store(true)
		return nil
	case errors.Is(err, os.ErrProcessDone):
		return nil
	default:
		return err
	}
}

// killIf sends SIGKILL to a process that is no VM's hypervisor, if it still is the one
// that is meant once its handle is open: its number may be another's by then.
func killIf(pid int, still func() bool) {
	p, err := openVMProc(pid)
	if err != nil {
		return // gone, or nothing tells who it is
	}
	defer p.release()
	if still() {
		_ = p.kill()
	}
}

// signalCH is indirected so a test can stand in what cannot be manufactured: a signal
// that the kernel does not take, or one that ends nothing.
var signalCH = func(p *os.Process, sig syscall.Signal) error { return p.Signal(sig) }

// chDying reports whether a hypervisor is on its way out for good. The kernel shows
// the signal that ends a process as its exit code from the moment it has taken it,
// long before the last thread has gone, however that thread is stuck.
func chDying(pid int) bool {
	p := strconv.Itoa(pid)
	b, err := os.ReadFile(filepath.Join(chProcRoot, p, "stat"))
	return err != nil && procGone(err) || procExiting(p) || procExitCode(string(b)) == int(syscall.SIGKILL)
}

// allDying reports whether each of the hypervisors is: true for none.
func allDying(pids []int) bool {
	return !slices.ContainsFunc(pids, func(pid int) bool { return !chDying(pid) })
}

// vcpuLeft reports whether a process has a vCPU thread ("vcpu<n>") that has not
// begun its exit. One that has does not enter the guest again. What cannot be read
// counts as one.
func vcpuLeft(pid string) bool {
	dir := filepath.Join(chProcRoot, pid, "task")
	tasks, err := os.ReadDir(dir)
	if err != nil {
		return !procGone(err)
	}
	for _, t := range tasks {
		b, err := os.ReadFile(filepath.Join(dir, t.Name(), "stat"))
		if err != nil {
			if procGone(err) {
				continue
			}
			return true
		}
		if _, comm, ok := strings.Cut(string(b), "("); !ok || strings.HasPrefix(comm, "vcpu") {
			if st, flags, ok := parseProcStat(string(b)); !ok || !statExiting(st, flags) {
				return true
			}
		}
	}
	return false
}

// procGone reports whether err, from a read below /proc/<pid>, says that the
// process is not there any more.
func procGone(err error) bool { return os.IsNotExist(err) || errors.Is(err, syscall.ESRCH) }

// chOf names the VM whose hypervisor a process is, or "" when it is none of this
// agent's. known is false when nothing tells, which is no "none".
//
// Its scope says it first, then the log in the VM's jail that startCH gives it: the
// kernel knows both also of a process whose memory cannot be read (procread.go) or has
// gone. One with neither goes by its --api-socket. One that nothing places, in its own
// exit and without a vCPU, runs no guest any more, whoever's it was.
func chOf(pid string) (vm string, known bool) {
	if !procMayBeCH(chProcRoot, pid) {
		return "", true // comm rules it out without touching its memory
	}
	if vm, err := scopeVM(pid); err == nil && vm != "" {
		return vm, true
	} else if err != nil && procGone(err) {
		return "", true
	}
	if vm := chLogVM(pid); vm != "" {
		return vm, true
	}
	argv, err := procReadFileBounded(filepath.Join(chProcRoot, pid, "cmdline"))
	if err == nil && len(argv) > 0 {
		return chArgvVM(argv), true
	}
	return "", procGone(err) || procExiting(pid) && !vcpuLeft(pid)
}

// chLogVM names the VM in whose jail a process writes its output, "" for one that writes
// it anywhere else. The file may have been renamed or removed since.
func chLogVM(pid string) string {
	dir := filepath.Join(chProcRoot, pid)
	out, err := os.Readlink(filepath.Join(dir, "fd/1"))
	if err != nil { // its main thread has gone: any other one has the same files
		tasks, _ := os.ReadDir(filepath.Join(dir, "task"))
		for i := 0; err != nil && i < len(tasks); i++ {
			out, err = os.Readlink(filepath.Join(dir, "task", tasks[i].Name(), "fd/1"))
		}
	}
	if jail := filepath.Dir(out); filepath.Dir(jail) == filepath.Join(dataRoot, "vms") {
		return filepath.Base(jail)
	}
	return ""
}

// chArgvVM names the VM a hypervisor's argv serves, "" for any other argv. A
// hypervisor by its argv[0] alone: the launcher in front of it (systemd-run,
// setpriv) carries the same --api-socket.
func chArgvVM(argv []byte) string {
	fields := strings.Split(strings.TrimRight(string(argv), "\x00"), "\x00")
	if !isCHArgv0(fields[0]) {
		return ""
	}
	for i, f := range fields {
		if f == "--api-socket" && i+1 < len(fields) {
			return sandboxOfSock(fields[i+1])
		}
	}
	return ""
}

func isCHArgv0(argv0 string) bool {
	return argv0 == chBinary || filepath.Base(argv0) == "cloud-hypervisor"
}

// scopeVM names the VM whose scope a process sits in (pt-vm-<vm>-<ns>.scope,
// launchCHAs), "" for a process in none.
func scopeVM(pid string) (string, error) {
	b, err := os.ReadFile(filepath.Join(chProcRoot, pid, "cgroup"))
	if err != nil {
		return "", err
	}
	_, unit, _ := strings.Cut(string(b), "/pt-vm-")
	unit, _, _ = strings.Cut(unit, ".scope")
	vm := unit[:max(strings.LastIndexByte(unit, '-'), 0)]
	if vm == preflightVM {
		return "", nil
	}
	return vm, nil
}

// hypervisorsAmong sorts the hypervisors among the processes by VM. sure is false
// when one of them could not be told, so that a VM without a process here may still
// have one.
func hypervisorsAmong(procs []string) (byVM map[string][]int, sure bool) {
	byVM, sure = map[string][]int{}, true
	for _, p := range procs {
		pid, err := strconv.Atoi(p)
		if err != nil || pid <= 0 {
			continue
		}
		vm, known := chOf(p)
		if !known {
			chUnreadPid.Store(int64(pid))
			sure = false
		} else if vm != "" {
			byVM[vm] = append(byVM[vm], pid)
		}
	}
	return byVM, sure
}

// chUnreadPid is the last process that a look could not place (-1: /proc itself),
// chUnreadTold the one last alerted about.
var chUnreadPid, chUnreadTold atomic.Int64

// scanVMs is hypervisorsAmong for every process of the host.
func scanVMs() (byVM map[string][]int, sure bool) {
	ents, err := os.ReadDir(chProcRoot)
	if err != nil {
		chUnreadPid.Store(-1)
		return nil, false
	}
	procs := make([]string, len(ents))
	for i, e := range ents {
		procs[i] = e.Name()
	}
	return hypervisorsAmong(procs)
}

// vmPids is the hypervisors of one VM. While the scopes are proven to hold every
// hypervisor (chscope.go) only its own are read: 25 us, against 19 ms for all of
// /proc on a prod host.
func vmPids(vm string) (pids []int, sure bool) {
	if chScopeExact.Load() {
		if procs, ok := chScopeProcs(chScopeDirOf(chScopeDir, vm), vm); ok {
			found, sure := hypervisorsAmong(procs)
			return found[vm], sure
		}
	}
	found, sure := scanVMs()
	return found[vm], sure
}

// vmPid is one running hypervisor of the VM, 0 when none is surely there.
func vmPid(vm string) int {
	pids, _ := vmPids(vm)
	for _, pid := range pids {
		if !procExiting(strconv.Itoa(pid)) {
			return pid
		}
	}
	return 0
}

// chPidOfSock is vmPid for the socket of the VM's hypervisor.
func chPidOfSock(apiSock string) int { return vmPid(sandboxOfSock(apiSock)) }

// firstPid is one of the hypervisors that a look found, 0 when it found none.
func firstPid(pids []int) int {
	if len(pids) == 0 {
		return 0
	}
	return pids[0]
}

// vmLook opens the hypervisors of the VM. sure is false when there may be one that
// is not among them.
//
// Each is looked at again once its handle is open: only a process that surely is the
// VM's then is handed out, so that nothing else is ever signalled.
func vmLook(vm string) (procs []*vmProc, sure bool) {
	pids, sure := vmPids(vm)
	for _, pid := range pids {
		p, err := openVMProc(pid)
		if errors.Is(err, os.ErrProcessDone) {
			continue
		}
		if err != nil {
			chUnreadPid.Store(int64(pid))
			sure = false
			continue
		}
		whose, known := chOf(strconv.Itoa(pid))
		if whose != vm {
			p.release()
			if !known {
				chUnreadPid.Store(int64(pid))
				sure = false
			}
			continue
		}
		procs = append(procs, p)
	}
	return procs, sure
}

// rootDiskFree reports whether the last hypervisor of a jail has let go of its root
// disk. A request it left behind keeps the disk's file open, and with it the lock the
// hypervisor took (an open file description lock, which flock does not see), until it
// has landed. True for a jail without a disk of its own (a root volume: vold answers
// for that).
func rootDiskFree(jailDir string) bool {
	f, err := os.Open(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil {
		return os.IsNotExist(err)
	}
	defer f.Close()
	lock := unix.Flock_t{Type: unix.F_WRLCK}
	return unix.FcntlFlock(f.Fd(), unix.F_OFD_GETLK, &lock) == nil && lock.Type == unix.F_UNLCK
}
