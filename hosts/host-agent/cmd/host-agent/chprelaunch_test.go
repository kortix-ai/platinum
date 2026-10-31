package main

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The gate, driven directly (no systemd in tests): the same /bin/sh script and
// pipe as a real prelaunch, launched by a plain exec instead of systemd-run.
// gateOut is the launch's ch.log: startScoped points the launcher's output there.
type gateOut struct{ f *os.File }

func (g gateOut) String() string { b, _ := os.ReadFile(g.f.Name()); return string(b) }
func (g gateOut) Len() int       { return len(g.String()) }

func startTestGate(t *testing.T, out *gateOut) *chPrelaunch {
	t.Helper()
	f, err := os.CreateTemp(t.TempDir(), "ch.log")
	if err != nil {
		t.Fatal(err)
	}
	out.f = f
	p := &chPrelaunch{sandboxID: "sbx_gatetest", ready: make(chan struct{}), bin: "/bin/sh"}
	go p.start(func() *exec.Cmd { return exec.Command("/bin/sh", "-c", chGateScript, "pt-ch-gate") }, f)
	<-p.ready
	if p.err != nil {
		t.Fatalf("gate did not start: %v", p.err)
	}
	return p
}

func waitExit(t *testing.T, cmd *exec.Cmd) int {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode()
		}
		if err != nil {
			t.Fatalf("wait: %v", err)
		}
		return 0
	case <-time.After(5 * time.Second):
		t.Fatal("the gate did not exit")
		return -1
	}
}

func TestChExecLineCarriesEveryWordThroughTheGateUnchanged(t *testing.T) {
	words := []string{"plain", "two words", "it's", `back\slash`, "$HOME", "`id`", "*", "a;b|c&d", "--restore", "source_url=file:///var/x,resume=true"}
	var out gateOut
	p := startTestGate(t, &out)
	// Hand the gate a shell that prints each argument bracketed: what CH would get in argv.
	args := append([]string{"-c", `for a; do printf '[%s]' "$a"; done; printf '\n'`, "sh"}, words...)
	if _, err := p.release(args); err != nil {
		t.Fatalf("release: %v", err)
	}
	if code := waitExit(t, p.cmd); code != 0 {
		t.Fatalf("exit %d: %s", code, out.String())
	}
	want := "[" + strings.Join(words, "][") + "]\n"
	if out.String() != want {
		t.Fatalf("argv changed on the way through the gate:\n got %q\nwant %q", out.String(), want)
	}
}

func TestReleaseExecsInPlace(t *testing.T) {
	var out gateOut
	p := startTestGate(t, &out)
	pid := p.cmd.Process.Pid
	if _, err := p.release([]string{"-c", `printf '%s' "$$"`}); err != nil {
		t.Fatalf("release: %v", err)
	}
	waitExit(t, p.cmd)
	// The process the launcher started is the one that ran the command: the same
	// pid, so its scope, uid and limits are the ones systemd-run and setpriv gave it.
	if got, _ := strconv.Atoi(out.String()); got != pid {
		t.Fatalf("the command ran as pid %q, the launcher was %d", out.String(), pid)
	}
}

func TestAbortEndsTheGateWithoutRunningAnything(t *testing.T) {
	var out gateOut
	p := startTestGate(t, &out)
	cmd := p.cmd
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	p.w.Close() // what abort does: EOF on the pipe
	p.w = nil
	select {
	case err := <-done:
		ee, ok := err.(*exec.ExitError)
		if !ok || ee.ExitCode() != 75 {
			t.Fatalf("gate exit = %v, want 75 (abort)", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the gate outlived its pipe")
	}
	if out.Len() != 0 {
		t.Fatalf("an aborted gate ran something: %q", out.String())
	}
	p.cmd = nil // already reaped here
	p.abort()
	p.abort() // idempotent
}

func TestReleaseOntoADeadGateFailsAndRunsNothing(t *testing.T) {
	var out gateOut
	p := startTestGate(t, &out)
	_ = p.cmd.Process.Signal(syscall.SIGKILL)
	_, _ = p.cmd.Process.Wait()
	time.Sleep(20 * time.Millisecond)
	if _, err := p.release([]string{"-c", "echo ran"}); err == nil {
		t.Fatal("release onto a dead gate must fail: CH never ran, the caller cleans up")
	}
	if strings.Contains(out.String(), "ran") {
		t.Fatal("a dead gate ran the command")
	}
	p.abort() // after a failed release: a no-op
}

func TestAbortAfterReleaseIsANoOp(t *testing.T) {
	var out gateOut
	p := startTestGate(t, &out)
	if _, err := p.release([]string{"-c", "exit 0"}); err != nil {
		t.Fatalf("release: %v", err)
	}
	p.abort() // the deferred abort in the resume runs after a release
	if code := waitExit(t, p.cmd); code != 0 {
		t.Fatalf("a released CH was disturbed by the abort: exit %d", code)
	}
}

func TestTheGateIsNeverTakenForAHypervisor(t *testing.T) {
	exe := []string{setprivBinary, "--reuid=1000", "--no-new-privs", "--", "/usr/local/lib/pt/cloud-hypervisor-capfree"}
	gate := chGateArgv(exe)
	for _, a := range gate {
		if strings.Contains(a, "cloud-hypervisor") {
			t.Fatalf("the gate's argv names the hypervisor (%q): `pgrep -f cloud-hypervisor` and cmdline scans would count it", a)
		}
	}
	if gate[0] != setprivBinary || gate[3] != "--" || gate[4] != "/bin/sh" {
		t.Fatalf("the privilege drop must wrap the gate, as it wrapped CH: %v", gate)
	}
	if scopeTarget(append([]string{"systemd-run", "--scope", "--"}, gate...)) != "/bin/sh" {
		t.Fatal("startScoped must confirm the launch on the gate, the program setpriv execs")
	}
	if isCHArgv0("/bin/sh") || isCHArgv0("pt-ch-gate") {
		t.Fatal("the CH argv0 match must not take the gate for a hypervisor")
	}
}

// The resume: prelaunch before the network, release where startCH was, an abort
// on every other exit.
func TestResumePrelaunchesBeforeTheNetworkAndReleasesAtTheSpawn(t *testing.T) {
	src, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	fn := string(src)
	fn = fn[strings.Index(fn, "func loadAndResumeLocked("):]
	at := func(s string) int {
		i := strings.Index(fn, s)
		if i < 0 {
			t.Fatalf("%q not found in loadAndResumeLocked", s)
		}
		return i
	}
	pre, abort, net := at("pre := prelaunchCH(sandboxID, meta.Cpu, meta.RamMb, args, chLog)"), at("defer pre.abort()"), at("prepareTapNetwork(sandboxID,")
	cfg, consume, warm, rel := at("rewriteSnapConfigForRestore("), at("consumeStopSnapMemoryImage(snapDir)"), at("<-syncWarmDone"), at("cmd, err = pre.release(args)")
	if !(pre < abort && abort < net && net < cfg && cfg < consume && consume < warm && warm < rel) {
		t.Fatalf("order: prelaunch %d, abort %d, network %d, config %d, consume %d, warm %d, release %d", pre, abort, net, cfg, consume, warm, rel)
	}
	if !strings.Contains(fn, "cmd, err = startCH(sandboxID, meta.Cpu, meta.RamMb, args, chLog)") {
		t.Fatal("PT_CH_PRELAUNCH=0 (pre == nil) must keep the classic launch")
	}
}

func TestReleaseRefusesArgumentsTheGateCannotCarry(t *testing.T) {
	var out gateOut
	p := startTestGate(t, &out)
	pid := p.cmd.Process.Pid
	if _, err := p.release([]string{"-c", "echo first\necho second"}); err != errPrelaunchArgs {
		t.Fatalf("release with a newline argument = %v, want errPrelaunchArgs (the caller then uses startCH)", err)
	}
	// release ended the gate and reaps it in the background (the EOF exit itself
	// is TestAbortEndsTheGateWithoutRunningAnything): it must be gone, having run nothing.
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat("/proc/" + strconv.Itoa(pid)); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the gate outlived a refused release")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if out.Len() != 0 {
		t.Fatalf("a refused release ran something: %q", out.String())
	}
}

// The create: prelaunch once its jail exists (no GPUs), release where startCH
// was, startCH when the gate cannot carry the arguments.
func TestCreatePrelaunchesAfterTheJailAndReleasesAtTheSpawn(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	fn := string(src)
	fn = fn[strings.Index(fn, "func startVMAt("):]
	fn = fn[:strings.Index(fn, "\n}\n")]
	at := func(s string) int {
		i := strings.Index(fn, s)
		if i < 0 {
			t.Fatalf("%q not found in startVMAt", s)
		}
		return i
	}
	jail, pre, abort := at("os.MkdirAll(jailDir, chPerVMPrivateDirPerm())"), at("pre = prelaunchCH(sandboxID, cpu, ramMb, nil, chLog)"), at("defer pre.abort()")
	tap, rel, classic := at("prepareTapNetwork(sandboxID, tapName"), at("cmd, err = pre.release(args)"), at("cmd, err = startCH(sandboxID, cpu, ramMb, args, chLog)")
	if !(jail < pre && pre < abort && abort < tap && tap < rel && rel < classic) {
		t.Fatalf("order: jail %d, prelaunch %d, abort %d, tap %d, release %d, classic %d", jail, pre, abort, tap, rel, classic)
	}
	if !strings.Contains(fn[:pre], "if gpus == 0 {") {
		t.Fatal("a launch with GPUs must keep the classic path")
	}
	if !strings.Contains(fn, "if pre == nil || errors.Is(err, errPrelaunchArgs) {") {
		t.Fatal("startCH must take over when there is no prelaunch or the gate refused the arguments")
	}
}
