package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// A template restore's prelaunch (PT_RESTORE_PRELAUNCH=1, chprelaunch.go), driven
// without systemd: prelaunchVia's admit and scoped launcher are fakes, the gate is
// the real /bin/sh script, and "CH" is /bin/sh (asCH), so the release runs a
// command that says which pid ran it.

type restoreSeams struct {
	mu        sync.Mutex
	admitted  []int    // pids handed to the native admit
	units     []string // their unit names
	scoped    int      // gates launched behind systemd-run instead
	admitErr  error    // what the native admit answers
	scopedErr bool     // fail the test when the systemd-run launcher is used
	t         *testing.T
}

func withRestoreSeams(t *testing.T, flag string) *restoreSeams {
	t.Helper()
	t.Setenv("PT_RESTORE_PRELAUNCH", flag)
	t.Setenv("PT_CH_PRELAUNCH", "")
	t.Setenv("PT_CH_PRIVDROP", "")
	t.Setenv("PT_CH_UID", "")
	t.Setenv(chUIDPerVMEnv, "")
	oldVia, oldMode, oldRoot := prelaunchVia, useSystemdRunV.Load(), dataRoot
	t.Cleanup(func() {
		prelaunchVia, dataRoot = oldVia, oldRoot
		useSystemdRunV.Store(oldMode)
	})
	useSystemdRunV.Store(true) // a host whose VMs get pt-vms.slice scopes
	dataRoot = t.TempDir()
	s := &restoreSeams{t: t}
	prelaunchVia.admit = func(ctx context.Context, unit string, pid, cpu, cpuMax, ramMb int) error {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.admitted = append(s.admitted, pid)
		s.units = append(s.units, unit)
		return s.admitErr
	}
	prelaunchVia.scoped = func(sandboxID string, cpu, ramMb int, argv []string) *exec.Cmd {
		s.mu.Lock()
		s.scoped++
		bad := s.scopedErr
		s.mu.Unlock()
		if bad {
			t.Errorf("the restore's gate went through systemd-run (%v), not the native admit", argv)
		}
		// What scopedCmd runs, minus systemd-run: startScoped has no scope to confirm.
		return exec.Command(argv[0], argv[1:]...)
	}
	return s
}

func (s *restoreSeams) snapshot() (admitted []int, units []string, scoped int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]int(nil), s.admitted...), append([]string(nil), s.units...), s.scoped
}

func restoreChLog(t *testing.T) *os.File {
	t.Helper()
	f, err := os.CreateTemp(t.TempDir(), "ch.log")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

// asCH points a settled prelaunch's exec at /bin/sh in place of the CH binary
// (with no privilege drop the gate execs chBinary itself).
func asCH(t *testing.T, p *chPrelaunch) {
	t.Helper()
	if p.bin != chBinary {
		t.Fatalf("the gate would exec %q, want %q (no privilege drop configured)", p.bin, chBinary)
	}
	p.bin = "/bin/sh"
}

func gateAlive(pid int) bool {
	state, _, ok := procStatComm(pid)
	return ok && state != 'Z'
}

// Flag off (unset, or anything but "1"): no gate, no scope request, and the
// restore takes the classic launch at its spawn, exactly as before.
func TestRestorePrelaunchOffByDefaultKeepsTheClassicLaunch(t *testing.T) {
	for _, v := range []string{"", "0", "true", "yes", " 1"} {
		s := withRestoreSeams(t, v)
		s.scopedErr = true
		if p := prelaunchRestoreCH("sbx_restoreoff", 2, 2048, restoreChLog(t)); p != nil {
			p.abort()
			t.Fatalf("PT_RESTORE_PRELAUNCH=%q started a prelaunch: it is off by default", v)
		}
		if a, _, n := s.snapshot(); len(a) != 0 || n != 0 {
			t.Fatalf("PT_RESTORE_PRELAUNCH=%q asked systemd for a scope (native %v, systemd-run %d)", v, a, n)
		}
	}
	// PT_CH_PRELAUNCH=0, the kill switch of every prelaunch, wins over the flag.
	withRestoreSeams(t, "1")
	t.Setenv("PT_CH_PRELAUNCH", "0")
	if p := prelaunchRestoreCH("sbx_restoreoff", 2, 2048, restoreChLog(t)); p != nil {
		p.abort()
		t.Fatal("PT_CH_PRELAUNCH=0 must turn the restore's prelaunch off too")
	}
}

// Under PT_CH_UID_PER_VM a restore keeps the classic launch: a gate allocated
// its uid at the jail would outlive the allocator's launch grace behind a slow
// reflink, and its reconcile kills a uid's non-CH processes after that.
func TestRestorePrelaunchStaysOffWithAUidPerVM(t *testing.T) {
	s := withRestoreSeams(t, "1")
	t.Setenv(chUIDPerVMEnv, "1")
	newPerVMHarness(t) // a working allocator: the uid would be handed out if this launch asked
	if p := prelaunchRestoreCH("sbx_restorepervm", 2, 2048, restoreChLog(t)); p != nil {
		p.abort()
		t.Fatal("PT_CH_UID_PER_VM=1: the restore must launch classic, its uid allocated at the spawn")
	}
	if a, _, n := s.snapshot(); len(a) != 0 || n != 0 {
		t.Fatalf("a scope was asked for (native %v, systemd-run %d)", a, n)
	}
}

// A gate that died while the restore cloned (killed, OOM) never read its
// go-ahead: release says so (errPrelaunchGone), and restoreCloneFrom launches
// classic instead of failing the restore.
func TestRestorePrelaunchDeadGateLetsTheClassicLaunchTakeOver(t *testing.T) {
	withRestoreSeams(t, "1")
	log := restoreChLog(t)
	p := prelaunchRestoreCH("sbx_restoredead", 1, 1024, log)
	if p == nil {
		t.Fatal("no prelaunch with the flag on")
	}
	<-p.ready
	if p.err != nil {
		t.Fatalf("prelaunch: %v", p.err)
	}
	_ = p.cmd.Process.Signal(syscall.SIGKILL)
	_, _ = p.cmd.Process.Wait()
	_, err := p.release([]string{"-c", "echo ran"})
	if !errors.Is(err, errPrelaunchGone) {
		t.Fatalf("release onto a dead gate = %v, want errPrelaunchGone (CH never ran: the classic launch may take over)", err)
	}
	if b, _ := os.ReadFile(log.Name()); strings.Contains(string(b), "ran") {
		t.Fatal("a dead gate ran the command")
	}
}

// Flag on: the gate is admitted into its pt-vm-<sandbox>-* scope through the
// agent's own PID 1 connection, then waits there, running nothing, until the
// go-ahead; the go-ahead runs CH's command as the admitted pid, so CH is in the
// scope that was made for the gate.
func TestRestorePrelaunchAdmitsTheGateNativelyAndItWaitsForTheGoAhead(t *testing.T) {
	s := withRestoreSeams(t, "1")
	s.scopedErr = true
	p := prelaunchRestoreCH("sbx_restoreon", 2, 2048, restoreChLog(t))
	if p == nil {
		t.Fatal("PT_RESTORE_PRELAUNCH=1 on a host with VM scopes must prelaunch the restore")
	}
	<-p.ready
	if p.err != nil {
		t.Fatalf("prelaunch: %v", p.err)
	}
	admitted, units, scoped := s.snapshot()
	if len(admitted) != 1 || admitted[0] != p.cmd.Process.Pid || scoped != 0 || p.via != "native" {
		t.Fatalf("admitted %v (gate pid %d), systemd-run launches %d, via %q: want the gate admitted natively", admitted, p.cmd.Process.Pid, scoped, p.via)
	}
	if !strings.HasPrefix(units[0], "pt-vm-sbx_restoreon-") || !strings.HasSuffix(units[0], ".scope") {
		t.Fatalf("scope %q: a restore's CH keeps its pt-vm-<sandbox>-<ns> scope (listing, sweeps and reconcilers read it)", units[0])
	}
	asCH(t, p)
	sentinel := filepath.Join(t.TempDir(), "ran")
	// The restore clones its rootfs, makes its TAP and config: the gate holds.
	time.Sleep(150 * time.Millisecond)
	if !gateAlive(p.cmd.Process.Pid) {
		t.Fatal("the gate did not wait for its go-ahead")
	}
	if _, err := os.Stat(sentinel); !os.IsNotExist(err) {
		t.Fatal("the gate ran something before its go-ahead")
	}
	cmd, err := p.release([]string{"-c", `printf '%s' "$$" > "$1"`, "sh", sentinel})
	if err != nil {
		t.Fatalf("release: %v", err)
	}
	if code := waitExit(t, cmd); code != 0 {
		t.Fatalf("released command exit %d", code)
	}
	b, err := os.ReadFile(sentinel)
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := strconv.Atoi(string(b)); got != admitted[0] {
		t.Fatalf("CH's command ran as pid %s, the admitted gate was %d: it would not be in its scope", b, admitted[0])
	}
}

// A restore that fails before its go-ahead (clone, TAP, config) ends its gate
// with the deferred abort: the gate exits without running anything, so its
// scope empties and is collected.
func TestRestorePrelaunchAbortBeforeTheGoAheadEndsTheGate(t *testing.T) {
	s := withRestoreSeams(t, "1")
	log := restoreChLog(t)
	p := prelaunchRestoreCH("sbx_restorefail", 1, 1024, log)
	if p == nil {
		t.Fatal("no prelaunch with the flag on")
	}
	<-p.ready
	if p.err != nil {
		t.Fatalf("prelaunch: %v", p.err)
	}
	pid := p.cmd.Process.Pid
	if a, _, _ := s.snapshot(); len(a) != 1 || a[0] != pid {
		t.Fatalf("admitted %v, gate %d", a, pid)
	}
	p.abort() // restoreCloneFrom's deferred abort on a failure before the release
	deadline := time.Now().Add(5 * time.Second)
	for gateAlive(pid) {
		if time.Now().After(deadline) {
			t.Fatal("the gate outlived the failed restore")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if b, _ := os.ReadFile(log.Name()); len(b) != 0 {
		t.Fatalf("an aborted gate ran something: %q", b)
	}
	p.abort() // idempotent
}

// When PID 1 refuses the native admission, the gate that asked is killed and
// reaped, and a new one is launched behind systemd-run (startScoped, with its
// scope relaunches): the restore still gets a prelaunch.
func TestRestorePrelaunchFallsBackToSystemdRunWhenTheNativeAdmitFails(t *testing.T) {
	s := withRestoreSeams(t, "1")
	s.admitErr = errors.New("Message recipient disconnected from message bus without replying")
	p := prelaunchRestoreCH("sbx_restorefallback", 2, 2048, restoreChLog(t))
	if p == nil {
		t.Fatal("no prelaunch with the flag on")
	}
	<-p.ready
	if p.err != nil {
		t.Fatalf("prelaunch: %v", p.err)
	}
	admitted, _, scoped := s.snapshot()
	if len(admitted) != 1 || scoped != 1 || p.via != "systemd-run" {
		t.Fatalf("native %v, systemd-run %d, via %q: want one refused admit, then systemd-run", admitted, scoped, p.via)
	}
	if err := syscall.Kill(admitted[0], 0); err != syscall.ESRCH {
		t.Fatalf("the refused gate %d still exists (%v): it must be killed and reaped before the fallback", admitted[0], err)
	}
	if p.cmd.Process.Pid == admitted[0] {
		t.Fatal("the fallback reused the refused gate")
	}
	asCH(t, p)
	cmd, err := p.release([]string{"-c", "exit 0"})
	if err != nil {
		t.Fatalf("release: %v", err)
	}
	if code := waitExit(t, cmd); code != 0 {
		t.Fatalf("exit %d", code)
	}
}

// The restore's native admission is its own: a resume's prelaunch (populated
// --restore arguments) keeps its systemd-run gate whatever the restore flag says.
func TestResumePrelaunchStaysOnSystemdRun(t *testing.T) {
	s := withRestoreSeams(t, "1")
	p := prelaunchCH("sbx_resume", 2, 2048, []string{"-v", "--api-socket", "/x/api.sock", "--restore", "source_url=file:///x/stop-snap"}, restoreChLog(t))
	if p == nil {
		t.Fatal("no resume prelaunch")
	}
	<-p.ready
	defer p.abort()
	if admitted, _, scoped := s.snapshot(); len(admitted) != 0 || scoped != 1 || p.via != "systemd-run" {
		t.Fatalf("resume: native %v, systemd-run %d, via %q", admitted, scoped, p.via)
	}
}

// restoreCloneFrom starts the gate as soon as its jail exists, before the rootfs
// clone, the TAP and the config it overlaps; releases it where startCH was; ends
// it on every exit before that; and keeps startCH for the flag off.
func TestRestoreClonePrelaunchesBeforeTheCloneAndReleasesAtTheSpawn(t *testing.T) {
	fn := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	at := func(s string) int {
		i := strings.Index(fn, s)
		if i < 0 {
			t.Fatalf("%q not found in restoreCloneFrom", s)
		}
		return i
	}
	jail, flag, pre, abort := at("os.MkdirAll(jailDir, chPerVMPrivateDirPerm())"), at("if restorePrelaunchEnabled() {"),
		at("pre = prelaunchRestoreCH(sandboxID, cpu, ramMb, chLog)"), at("defer func() { go pre.abort() }()")
	clone, tap, cfg, hot := at("cloneForkRootfs(img.rootfs, cloneRootfs)"), at("setupTAPDetached(tapName, newMac)"),
		at("patchSnapshotConfig(cfgBytes,"), at("templateHotPrepare(sandboxID, snapDir, cloneSnapDir, jailDir)")
	rel, classic := at("cmd, err = pre.release(args)"), at("cmd, err = startCH(sandboxID, cpu, ramMb, args, chLog)")
	if !(jail < flag && flag < pre && pre < abort && abort < clone && clone < tap && tap < cfg && cfg < hot && hot < rel && rel < classic) {
		t.Fatalf("order: jail %d, flag %d, prelaunch %d, abort %d, clone %d, tap %d, config %d, hot %d, release %d, classic %d",
			jail, flag, pre, abort, clone, tap, cfg, hot, rel, classic)
	}
	if !strings.Contains(fn, "if pre == nil || errors.Is(err, errPrelaunchArgs) || errors.Is(err, errPrelaunchGone) {") {
		t.Fatal("startCH must take over when there is no prelaunch (flag off), the gate refused the arguments or it died waiting")
	}
	if !strings.Contains(fn, " scope=%s netlocks=%s (oldIp=") {
		t.Fatal("the TOTAL line must say how CH got its scope (classic, native or systemd-run)")
	}
}
