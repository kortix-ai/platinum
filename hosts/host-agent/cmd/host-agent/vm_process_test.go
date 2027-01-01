package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func openedVMProc(t *testing.T, pid int) *vmProc {
	t.Helper()
	p, err := openVMProc(pid)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.release)
	return p
}

func endsWithin(t *testing.T, p *vmProc, d time.Duration) {
	t.Helper()
	if ended, err := p.waitEnd(d); !ended || err != nil || p.state() != vmEnded {
		t.Fatalf("ended=%v, %v, state %v", ended, err, p.state())
	}
}

// The main thread of a process can be gone while another one of it runs on, and that
// one can be a vCPU's or hold the disk. /proc/<pid>/stat says "zombie" then, which used
// to be taken for its end.
func TestAHypervisorWithoutItsMainThreadStillRuns(t *testing.T) {
	pid := startFakeCH(t, t.TempDir(), withVCPU+","+mainGone).Process.Pid
	p := openedVMProc(t, pid)
	if !procExiting(strconv.Itoa(pid)) {
		t.Fatal("its main thread is still there")
	}
	if ended, err := p.waitEnd(50 * time.Millisecond); ended || err != nil || p.state() != vmRunning {
		t.Fatalf("ended=%v, %v, state %v: it runs on", ended, err, p.state())
	}
	if err := p.kill(); err != nil {
		t.Fatal(err)
	}
	endsWithin(t, p, 10*time.Second)
}

// A SIGKILL that was taken is an answer only once no vCPU is left: a thread that is on
// its way out cannot enter the guest, one that is not may.
func TestWhatASIGKILLProves(t *testing.T) {
	refused := errors.New("not taken")
	for name, c := range map[string]struct {
		how  string
		err  error
		want vmState
	}{
		"taken, no vCPU left":         {"", nil, vmKilled},
		"taken, a vCPU left":          {withVCPU, nil, vmRunning},
		"not taken":                   {"", refused, vmRunning},
		"taken, its main thread gone": {withVCPU + "," + mainGone, nil, vmRunning},
	} {
		t.Run(name, func(t *testing.T) {
			p := openedVMProc(t, startFakeCH(t, t.TempDir(), c.how).Process.Pid)
			if got := p.state(); got != vmRunning {
				t.Fatalf("state %v before", got)
			}
			old := signalCH
			signalCH = func(*os.Process, syscall.Signal) error { return c.err }
			t.Cleanup(func() { signalCH = old })
			if err := p.kill(); err != c.err || p.state() != c.want {
				t.Fatalf("%v, state %v; want %v, state %v", err, p.state(), c.err, c.want)
			}
		})
	}
}

// One that ended before the signal is no failure, and there is no handle to be had of
// it: not of a zombie that waits for its parent, not of a number that nobody has.
func TestAHypervisorThatHasEnded(t *testing.T) {
	cmd := startFakeCH(t, t.TempDir(), withVCPU)
	pid := cmd.Process.Pid
	p := openedVMProc(t, pid)
	child := &vmProc{pid: pid, p: cmd.Process}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	endsWithin(t, p, 10*time.Second)
	endsWithin(t, child, 10*time.Second)
	if !procExiting(strconv.Itoa(pid)) {
		t.Fatal("no zombie of it")
	}
	for _, what := range []string{"a zombie", "nobody"} {
		if v, err := openVMProc(pid); !errors.Is(err, os.ErrProcessDone) {
			t.Fatalf("%s: %v, %v", what, v, err)
		}
		_, _ = cmd.Process.Wait() // reaped: the second round
	}
	for name, v := range map[string]*vmProc{"by a look": p, "this agent's child": child} {
		if err := v.kill(); err != nil || v.state() != vmEnded {
			t.Fatalf("%s: %v, state %v", name, err, v.state())
		}
	}
}

// Whose a hypervisor is says its log, without a look at its memory: whatever has become of
// the file, and for as long as any thread of it is left.
func TestTheLogOfAHypervisorSaysWhoseItIs(t *testing.T) {
	const id = "sbx_log"
	withDataRoot(t, t.TempDir())
	for _, how := range []string{withVCPU, withVCPU + "," + mainGone} {
		jail := vmJail(t, id)
		pid, log := strconv.Itoa(startFakeCH(t, jail, how+","+withLog).Process.Pid), filepath.Join(jail, "ch.log")
		for _, now := range []struct {
			it string
			do func() error
		}{
			{"is there", func() error { return nil }},
			{"was renamed", func() error { return os.Rename(log, log+".prev") }},
			{"was removed with its jail", func() error { return os.RemoveAll(jail) }},
		} {
			if err := now.do(); err != nil {
				t.Fatal(err)
			}
			if got := chLogVM(pid); got != id {
				t.Errorf("%s, its log %s: %q", how, now.it, got)
			}
		}
	}
	if got := chLogVM(strconv.Itoa(startJailCH(t, vmJail(t, id)))); got != "" {
		t.Errorf("one that writes no log: %q", got)
	}
}

// Each hypervisor found is asked again once its handle is open. Its number may be
// somebody else's by then.
func TestALookOpensOnlyTheVMsOwn(t *testing.T) {
	withDataRoot(t, t.TempDir())
	const id = "sbx_look1"
	jail := vmJail(t, id)
	pid := startJailCH(t, jail)
	startJailCH(t, vmJail(t, id+"0")) // its name begins the same
	look := func() ([]int, bool) {
		procs, sure := vmLook(id)
		pids := []int{}
		for _, p := range procs {
			pids = append(pids, p.pid)
			p.release()
		}
		return pids, sure
	}
	if got, sure := look(); !slices.Equal(got, []int{pid}) || !sure {
		t.Fatalf("%v sure=%v, want %d alone", got, sure, pid)
	}
	old, asked := procReadFile, 0
	procReadFile = func(path string) ([]byte, error) {
		b, err := old(path)
		if strings.HasPrefix(path, filepath.Join(ownProcs, strconv.Itoa(pid))+"/") {
			if asked++; asked > 1 {
				b = []byte(strings.Replace(string(b), id, "sbx_other", 1))
			}
		}
		return b, err
	}
	t.Cleanup(func() { procReadFile = old })
	if got, sure := look(); len(got) != 0 || !sure || asked != 2 {
		t.Fatalf("%v sure=%v after %d reads: the process is another VM's by now", got, sure, asked)
	}
}

// taskFixture writes a thread into a made-up /proc.
func (f *chFixture) task(pid, comm string, st byte, flags int) {
	f.t.Helper()
	dir := filepath.Join(f.proc, pid, "task", strconv.Itoa(len(comm)*100+flags))
	if err := errors.Join(os.MkdirAll(dir, 0o755), os.WriteFile(filepath.Join(dir, "stat"), []byte(statLine(comm, st, flags, 0)), 0o644)); err != nil {
		f.t.Fatal(err)
	}
}

func statLine(comm string, st byte, flags, exitCode int) string {
	return "7 (" + comm + ") " + string(st) + " 1 7 7 0 -1 " + strconv.Itoa(flags) + strings.Repeat(" 0", 42) + " " + strconv.Itoa(exitCode) + "\n"
}

// Its scope says whose a hypervisor is, then its log, then its argv. What none of them tells
// is not known, unless no vCPU of it is left to run a guest.
func TestWhoseAHypervisorIs(t *testing.T) {
	f := newCHFixture(t)
	const ch = "cloud-hyperviso"
	argv := func(sock string) []string { return []string{"/usr/local/bin/cloud-hypervisor", "--api-socket", sock} }
	logOf := func(vm string) string { return filepath.Join(jailDirFor(vm), "ch.log") }
	for i, c := range []struct {
		name, comm, cgroup string
		log                string   // where its output goes
		argv               []string // nil: it does not answer
		exiting, vcpu      bool
		vm                 string
		known              bool
	}{
		{name: "in its scope, its argv does not answer", comm: ch, cgroup: inScopeOf("sbx_A"), vm: "sbx_A", known: true},
		{name: "in its scope, its memory gone", comm: ch, cgroup: inScopeOf("sbx_A"), argv: []string{}, exiting: true, vcpu: true, vm: "sbx_A", known: true},
		{name: "a scope and another one's jail", comm: ch, cgroup: inScopeOf("sbx_A"), argv: argv(f.sock("sbx_B")), vm: "sbx_A", known: true},
		{name: "a build VM", comm: ch, cgroup: "0::/pt.slice/pt-builds.slice/pt-vm-buildvm-1-17.scope", vm: "buildvm-1", known: true},
		{name: "a scope and another one's log", comm: ch, cgroup: inScopeOf("sbx_A"), log: logOf("sbx_B"), vm: "sbx_A", known: true},
		{name: "by its log, its argv does not answer", comm: ch, cgroup: inNoScope, log: logOf("sbx_A"), vcpu: true, vm: "sbx_A", known: true},
		{name: "another agent's log, its argv does not answer", comm: ch, cgroup: inNoScope, log: "/elsewhere/vms/sbx_A/ch.log", vcpu: true},
		{name: "another program's log in a jail", comm: "virtiofsd", cgroup: inNoScope, log: logOf("sbx_A"), known: true},
		{name: "by its socket", comm: ch, cgroup: inNoScope, log: "/dev/null", argv: argv(f.sock("sbx_A")), vm: "sbx_A", known: true},
		{name: "in the scope of a check", comm: ch, cgroup: inScopeOf(preflightVM), argv: argv(f.sock("sbx_A")), vm: "sbx_A", known: true},
		{name: "another agent's", comm: ch, cgroup: inNoScope, argv: argv("/elsewhere/vms/sbx_A/api.sock"), known: true},
		{name: "not a hypervisor, on a jail's socket", comm: ch, cgroup: inNoScope, argv: []string{"/bin/sh", "--api-socket", f.sock("sbx_A")}, known: true},
		{name: "another program in its scope", comm: "virtiofsd", cgroup: inScopeOf("sbx_A"), known: true},
		{name: "in no scope, its argv does not answer", comm: ch, cgroup: inNoScope, vcpu: true},
		{name: "in no scope, its memory gone, a vCPU left", comm: ch, cgroup: inNoScope, argv: []string{}, exiting: true, vcpu: true},
		{name: "in no scope, its memory gone, no vCPU left", comm: ch, cgroup: inNoScope, argv: []string{}, exiting: true, known: true},
	} {
		pid := strconv.Itoa(9000100 + i)
		f.proc_(pid, c.comm, c.argv, c.cgroup)
		dir := filepath.Join(f.proc, pid)
		var err error
		switch {
		case c.argv == nil:
			err = errors.Join(os.Remove(dir+"/cmdline"), os.Mkdir(dir+"/cmdline", 0o755))
		case len(c.argv) == 0:
			err = os.WriteFile(dir+"/cmdline", nil, 0o644)
		}
		if c.log != "" {
			err = errors.Join(err, os.Mkdir(dir+"/fd", 0o755), os.Symlink(c.log, dir+"/fd/1"))
		}
		st, flags := byte('S'), 0
		if c.exiting {
			st, flags = 'Z', pfExiting
		}
		if err := errors.Join(err, os.WriteFile(dir+"/stat", []byte(statLine(ch, st, flags, 0)), 0o644)); err != nil {
			t.Fatal(err)
		}
		f.task(pid, "disk0_q0", 'D', pfExiting)
		if c.vcpu {
			f.task(pid, "vcpu0", 'S', 0)
		}
		if vm, known := chOf(pid); vm != c.vm || known != c.known {
			t.Errorf("%s: %q known=%v, want %q known=%v", c.name, vm, known, c.vm, c.known)
		}
	}
	if vm, known := chOf("9000999"); vm != "" || !known {
		t.Errorf("one that is gone: %q known=%v", vm, known)
	}
}

// Which thread of a hypervisor can still run its guest, and when it is on its way out.
func TestAHypervisorOnItsWayOut(t *testing.T) {
	f := newCHFixture(t)
	for i, c := range []struct {
		name        string
		stat        string
		vcpu        string // its vCPU thread, "" for none
		dying, left bool
	}{
		{"it runs", statLine("cloud-hyperviso", 'S', 0, 0), statLine("vcpu1", 'S', 0, 0), false, true},
		{"stopped by a signal", statLine("cloud-hyperviso", 'T', 0, int(syscall.SIGSTOP)), statLine("vcpu1", 'T', 0, 0), false, true},
		{"killed, a thread not awake yet", statLine("cloud-hyperviso", 'S', 0, int(syscall.SIGKILL)), statLine("vcpu1", 'D', 0, 0), true, true},
		{"killed, its vCPU in its exit", statLine("cloud-hyperviso", 'D', 0, int(syscall.SIGKILL)), statLine("vcpu1", 'D', pfExiting, 0), true, false},
		{"its main thread gone, the vCPU not", statLine("cloud-hyperviso", 'Z', pfExiting, 0), statLine("vcpu1", 'R', 0, 0), true, true},
		{"nothing but threads of its devices", statLine("cloud-hyperviso", 'Z', pfExiting, 9), "", true, false},
		{"a vCPU that cannot be read", statLine("cloud-hyperviso", 'S', 0, 0), "7 (vcpu1", false, true},
	} {
		pid := strconv.Itoa(9000200 + i)
		f.proc_(pid, "cloud-hyperviso", nil, inNoScope)
		f.task(pid, "disk0_q0", 'D', 0)
		dir := filepath.Join(f.proc, pid)
		err := os.WriteFile(dir+"/stat", []byte(c.stat), 0o644)
		if c.vcpu != "" {
			err = errors.Join(err, os.Mkdir(dir+"/task/8", 0o755), os.WriteFile(dir+"/task/8/stat", []byte(c.vcpu), 0o644))
		}
		if err != nil {
			t.Fatal(err)
		}
		if got := chDying(9000200 + i); got != c.dying {
			t.Errorf("%s: on its way out=%v, want %v", c.name, got, c.dying)
		}
		if got := vcpuLeft(pid); got != c.left {
			t.Errorf("%s: a vCPU left=%v, want %v", c.name, got, c.left)
		}
	}
	if !chDying(9000999) || vcpuLeft("9000999") {
		t.Error("one that is gone counts as there")
	}
	// Of two hypervisors of a VM, the one on its way out is not the one to ask.
	for i, st := range []struct {
		state byte
		flags int
	}{{'Z', pfExiting}, {'S', 0}} {
		pid := 9000400 + i
		f.ch(strconv.Itoa(pid), "sbx_restarted", false)
		if err := os.WriteFile(filepath.Join(f.proc, strconv.Itoa(pid), "stat"), []byte(statLine("cloud-hyperviso", st.state, st.flags, 0)), 0o644); err != nil {
			t.Fatal(err)
		}
		if want := i * pid; vmPid("sbx_restarted") != want {
			t.Errorf("asked %d, want %d", vmPid("sbx_restarted"), want)
		}
	}
	for i, unreadable := range []func(dir string) error{
		func(dir string) error { return os.WriteFile(dir+"/task", nil, 0o644) },
		func(dir string) error { return os.MkdirAll(dir+"/task/8/stat", 0o755) },
	} {
		pid := strconv.Itoa(9000300 + i)
		f.proc_(pid, "cloud-hyperviso", nil, inNoScope)
		if err := unreadable(filepath.Join(f.proc, pid)); err != nil {
			t.Fatal(err)
		}
		if !vcpuLeft(pid) {
			t.Errorf("%d: what cannot be read says that no vCPU is left", i)
		}
	}
}

// A hypervisor holds its root disk by a lock of the open file (F_OFD_SETLK), which
// flock, asked before, does not see. The lock goes when nothing has that file open any
// more, a request under way included.
func TestTheRootDiskIsFreeOnceItsLockIs(t *testing.T) {
	jail := t.TempDir()
	if !rootDiskFree(jail) {
		t.Fatal("a jail without a disk of its own")
	}
	letGo := lockRootDisk(t, jail)
	if rootDiskFree(jail) {
		t.Fatal("said to be free under its lock")
	}
	letGo()
	if !rootDiskFree(jail) {
		t.Fatal("not free after its lock has gone")
	}
}

// lockRootDisk makes a root disk and holds it as a hypervisor does, or as a write that
// it left behind.
func lockRootDisk(t *testing.T, jail string) (letGo func()) {
	t.Helper()
	f, err := os.OpenFile(filepath.Join(jail, "rootfs.ext4"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.Close() })
	lock := unix.Flock_t{Type: unix.F_WRLCK}
	if err := unix.FcntlFlock(f.Fd(), unix.F_OFD_SETLK, &lock); err != nil {
		t.Fatal(err)
	}
	return func() { _ = f.Close() }
}
