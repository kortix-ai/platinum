package main

import (
	"io"
	"maps"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// A stand-in for cloud-hypervisor: the test binary, run again under its name. It has
// what this agent goes by, the name, the argv and a vCPU thread, and it gets into the
// states that a real one only gets into on a bad day.
//
// One state cannot be made in a test: a thread that no signal wakes. A SIGKILL is taken
// and not acted on then, for hours in the worst case (procread.go, ch_stuck_exit.go).
// withDeafKill stands in for that, around a process that really goes on.

// What a stand-in does besides sleeping.
const (
	withVCPU     = "vcpu"      // one thread is named as a vCPU's
	mainGone     = "main-gone" // its main thread leaves, the others go on
	deafToTERM   = "deaf"      // it takes no notice of SIGTERM
	slowToTERM   = "slow"      // it takes slowExit to leave after a SIGTERM
	withLog      = "log"       // it writes its log into its jail, as startCH has it
	slowExit     = 300 * time.Millisecond
	fakeCHEnv    = "PT_TEST_FAKE_CH"
	fakeCHLength = 5 * time.Minute // should its test never end it
)

func init() {
	how, ok := os.LookupEnv(fakeCHEnv)
	if !ok {
		return
	}
	is := func(what string) bool { return slices.Contains(strings.Split(how, ","), what) }
	if is(withVCPU) {
		named := make(chan struct{})
		go func() {
			runtime.LockOSThread()
			name := []byte("vcpu0\x00")
			_ = unix.Prctl(unix.PR_SET_NAME, uintptr(unsafe.Pointer(&name[0])), 0, 0, 0)
			close(named)
			time.Sleep(2 * fakeCHLength)
		}()
		<-named
	}
	term := make(chan os.Signal, 1)
	if is(deafToTERM) || is(slowToTERM) {
		signal.Notify(term, syscall.SIGTERM)
	}
	go func() {
		over := time.After(fakeCHLength)
		if is(slowToTERM) {
			select {
			case <-term:
				time.Sleep(slowExit)
			case <-over:
			}
		} else {
			<-over
		}
		os.Exit(0)
	}()
	_, _ = os.NewFile(3, "ready").Write([]byte{1})
	if is(mainGone) { // an init function runs on the main thread
		_, _, _ = syscall.Syscall(syscall.SYS_EXIT, 0, 0, 0)
	}
	time.Sleep(2 * fakeCHLength)
}

// ownProcs is the /proc of every look in this test binary (TestMain): the stand-ins that
// it started. The hypervisors of the machine are somebody else's, maybe those of a test
// run beside this one. One of them that is just leaving would make a look here unsure, and
// a mistake here would end it.
var ownProcs string

// own has the looks see a process for as long as the test runs.
func own(t *testing.T, pid int) {
	t.Helper()
	p := strconv.Itoa(pid)
	if err := os.Symlink(filepath.Join("/proc", p), filepath.Join(ownProcs, p)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(filepath.Join(ownProcs, p)) })
}

// startFakeCH starts a stand-in on a jail, how as above, with more at the end of its argv.
func startFakeCH(t *testing.T, jailDir, how string, more ...string) *exec.Cmd {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(t.TempDir(), "cloud-hypervisor")
	if err := os.Symlink(self, bin); err != nil {
		t.Fatal(err)
	}
	r, ready, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	cmd := exec.Command(bin, append([]string{"--api-socket", filepath.Join(jailDir, "api.sock"), "--seccomp", "true"}, more...)...)
	cmd.Env = append(os.Environ(), fakeCHEnv+"="+how, "GOMAXPROCS=2", "GOGC=off")
	cmd.ExtraFiles = []*os.File{ready}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} // as startScoped does
	if strings.Contains(how, withLog) {
		log := openLogShared(jailDir, "ch.log")
		defer log.Close()
		cmd.Stdout = log
	}
	err = cmd.Start()
	_ = ready.Close()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() })
	own(t, cmd.Process.Pid)
	if _, err := io.ReadFull(r, make([]byte, 1)); err != nil {
		t.Fatalf("the stand-in hypervisor did not come up: %v", err)
	}
	pid := strconv.Itoa(cmd.Process.Pid)
	for end := time.Now().Add(5 * time.Second); strings.Contains(how, mainGone) && !procExiting(pid); time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("its main thread does not leave")
		}
	}
	return cmd
}

// startJailCH is startFakeCH for a hypervisor in good health.
func startJailCH(t *testing.T, jailDir string, more ...string) (pid int) {
	t.Helper()
	return startFakeCH(t, jailDir, withVCPU, more...).Process.Pid
}

// jailCHArgs is the part of a hypervisor's argv that names its guest's address and TAP,
// as startCH writes it; nothing without an address.
func jailCHArgs(ip string) []string {
	if ip == "" {
		return nil
	}
	return []string{"--cmdline", "console=ttyS0 pt_ip=" + ip, "--net", "tap=tap0"}
}

// processGone: no thread of it is left, or only its zombie, which waits for this test.
func processGone(pid int) bool {
	b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return true
	}
	tasks, _ := os.ReadDir(filepath.Join("/proc", strconv.Itoa(pid), "task"))
	st, _, _ := parseProcStat(string(b))
	return st == 'Z' && len(tasks) <= 1
}

// withDeafKill has every signal to a hypervisor taken and none acted on until heal. Then
// they act, as a pending one does once its thread wakes. Nobody follows the end of a VM
// meanwhile but the test itself (followNow): the timings are short, and the followers
// sleep.
func withDeafKill(t *testing.T) (heal func()) {
	t.Helper()
	withReapTimings(t, 20*time.Millisecond, 200*time.Millisecond)
	old := signalCH
	var mu sync.Mutex
	var pending []func()
	healed := false
	signalCH = func(p *os.Process, sig syscall.Signal) error {
		mu.Lock()
		defer mu.Unlock()
		if healed {
			return old(p, sig)
		}
		pending = append(pending, func() { _ = old(p, sig) })
		return nil
	}
	t.Cleanup(func() { signalCH = old })
	return func() {
		mu.Lock()
		defer mu.Unlock()
		healed = true
		for _, act := range pending {
			act()
		}
	}
}

// withReapTimings bounds the wait for a VM to end, and has its follower sleep.
func withReapTimings(t *testing.T, grace, reap time.Duration) {
	t.Helper()
	g, r, l, e := chTermGrace, chReapTimeout, vmLookTimeout, endingEvery
	chTermGrace, chReapTimeout, vmLookTimeout, endingEvery = grace, reap, min(reap, l), time.Hour
	t.Cleanup(func() {
		dropEndings()
		chTermGrace, chReapTimeout, vmLookTimeout, endingEvery = g, r, l, e
	})
}

// dropEndings forgets every VM that is ending, for good.
func dropEndings() {
	vmsMu.Lock()
	all := slices.Collect(maps.Values(endingVMs))
	vmsMu.Unlock()
	for _, e := range all {
		e.turn <- struct{}{}
		vmsMu.Lock()
		e.settled = true
		if endingVMs[e.sandboxID] == e {
			delete(endingVMs, e.sandboxID)
		}
		vmsMu.Unlock()
		<-e.turn
	}
}

// followNow makes the pass over an ending VM that its follower makes every few seconds.
func followNow(id string) {
	vmsMu.Lock()
	e := endingVMs[id]
	vmsMu.Unlock()
	if e != nil {
		e.turn <- struct{}{}
		e.followOnce(currentStuckWatch())
	}
}

// followToItsEnd makes them until nothing of the VM is left.
func followToItsEnd(t *testing.T, id string) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); vmEnding(id); time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the VM does not end")
		}
		followNow(id)
	}
}

// signalsSent notes every signal to a hypervisor, and lets it through.
func signalsSent(t *testing.T) func() []syscall.Signal {
	t.Helper()
	var mu sync.Mutex
	var sent []syscall.Signal
	old := signalCH
	signalCH = func(p *os.Process, sig syscall.Signal) error {
		mu.Lock()
		sent = append(sent, sig)
		mu.Unlock()
		return old(p, sig)
	}
	t.Cleanup(func() { signalCH = old })
	return func() []syscall.Signal {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(sent)
	}
}

// onlyThese has every look of a test see these processes and no other one of this
// machine, each in the cgroup named for it. No other one is signalled either.
func onlyThese(t *testing.T, cgroups map[int]string) (proc string) {
	t.Helper()
	proc = t.TempDir()
	for pid, cgroup := range cgroups {
		dir, real := filepath.Join(proc, strconv.Itoa(pid)), filepath.Join("/proc", strconv.Itoa(pid))
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, f := range []string{"comm", "cmdline", "stat", "task", "fd"} {
			if err := os.Symlink(filepath.Join(real, f), filepath.Join(dir, f)); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(dir, "cgroup"), []byte(cgroup+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	old, through := chProcRoot, signalCH
	chProcRoot = proc
	signalCH = func(p *os.Process, sig syscall.Signal) error {
		if _, ours := cgroups[p.Pid]; !ours {
			t.Errorf("signalled %d, which is not this test's", p.Pid)
			return nil
		}
		return through(p, sig)
	}
	t.Cleanup(func() { chProcRoot, signalCH = old, through })
	return proc
}

// inScopeOf is the cgroup of a VM's hypervisor.
func inScopeOf(vm string) string { return "0::/pt.slice/pt-vms.slice/pt-vm-" + vm + "-17.scope" }

const inNoScope = "0::/system.slice/platinum-host-agent.service"
