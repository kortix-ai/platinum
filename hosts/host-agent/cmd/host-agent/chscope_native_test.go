package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"github.com/godbus/dbus/v5"
	"io"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestNativeCreateScopePropertiesMatchLaunchLimits(t *testing.T) {
	for _, tc := range []struct {
		cpu, cpuMax, ram int
		weight, quota    uint64
	}{{4, 4, 8192, 400, 4000000}, {0, 0, 0, 100, 1000000}, {1, 1, 512, 100, 1000000},
		// A burst VM (cpu_burst.go): weighted as its charge, capped at its threads.
		{1, 4, 2048, 100, 4000000}} {
		props, err := nativeVMScopeProperties("pt-vm-sbx_a-1.scope", 123, tc.cpu, tc.cpuMax, tc.ram)
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]any{}
		for _, p := range props {
			got[p.Name] = p.Value.Value()
		}
		// Before=: a VM scope stops after the agent when the host goes down (hot_pause.go).
		want := map[string]any{"PIDs": []uint32{123}, "Slice": "pt-vms.slice", "CollectMode": "inactive-or-failed", "CPUWeight": tc.weight, "CPUQuotaPerSecUSec": tc.quota, "IOWeight": uint64(100), "TasksMax": uint64(1024),
			"Before": []string{hostAgentUnit}}
		if tc.ram > 0 {
			want["MemoryHigh"] = uint64(tc.ram*2+192) * 1024 * 1024
			want["MemoryMax"] = uint64(tc.ram*2+256) * 1024 * 1024
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("properties %+v, want %+v", got, want)
		}
	}
}

func nativeGateFixture(t *testing.T) (*os.File, *os.File, *os.File, []string) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close(); w.Close() })
	f, err := os.CreateTemp(t.TempDir(), "native.log")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return r, w, f, []string{"/bin/sh", "-c", chGateScript, "pt-ch-gate"}
}

func TestNativeCreateGateCannotExecUntilScopeAcceptedAndReleased(t *testing.T) {
	r, w, f, argv := nativeGateFixture(t)
	sentinel := filepath.Join(t.TempDir(), "executed")
	var admittedPID int
	cmd, err := startNativeCreateGate(argv, r, f, "sbx_native", 4, 8192, func(ctx context.Context, unit string, pid, cpu, cpuMax, ram int) error {
		admittedPID = pid
		if !strings.HasPrefix(unit, "pt-vm-sbx_native-") || !strings.HasSuffix(unit, ".scope") || cpu != 4 || cpuMax != 4 || ram != 8192 {
			t.Fatalf("bad scope inputs %s/%d/%d/%d", unit, cpu, cpuMax, ram)
		}
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("no timeout")
		}
		if _, err := os.Stat(sentinel); !os.IsNotExist(err) {
			t.Fatal("CH executed before scope admission")
		}
		if _, err := os.Stat("/proc/" + itoaNative(pid) + "/exe"); err != nil {
			t.Fatal(err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	r.Close()
	// Even successful admission must not release the command.
	if _, err := os.Stat(sentinel); !os.IsNotExist(err) {
		t.Fatal("gate ran before release")
	}
	_, err = w.WriteString(chExecLine("/bin/sh", []string{"-c", `printf '%s' "$$" > "$1"`, "sh", sentinel}) + "\n")
	if err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		t.Fatal(err)
	}
	w.Close()
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(sentinel)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != itoaNative(admittedPID) {
		t.Fatalf("scope pid %d != executed pid %s", admittedPID, b)
	}
}

func itoaNative(pid int) string { // keep pid formatting consistent with proc paths
	return fmt.Sprint(pid)
}

func TestNativeCreateScopeFailureKillsAndReapsGateBeforeFallback(t *testing.T) {
	for _, why := range []error{errors.New("scope refused"), context.DeadlineExceeded} {
		t.Run(why.Error(), func(t *testing.T) {
			r, w, f, argv := nativeGateFixture(t)
			var pid int
			cmd, err := startNativeCreateGate(argv, r, f, "sbx_failure", 2, 2048, func(_ context.Context, _ string, p, cpu, cpuMax, ram int) error { pid = p; return why })
			if cmd != nil || !errors.Is(err, why) {
				t.Fatalf("cmd=%v err=%v", cmd, err)
			}
			if err := syscall.Kill(pid, 0); err != syscall.ESRCH {
				t.Fatalf("failed gate still exists: %v", err)
			}
			if _, err := w.WriteString("exec /bin/true\n"); err == nil { // parent's reader is still open, so close it then verify
				r.Close()
				if _, err := w.WriteString("exec /bin/true\n"); err == nil {
					t.Fatal("gate left a pipe reader")
				}
			}
		})
	}
}

func TestNativeCreateGateDoesNotInheritAgentCredentials(t *testing.T) {
	t.Setenv("GH_TOKEN", "must-not-be-in-child")
	r, w, f, argv := nativeGateFixture(t)
	cmd, err := startNativeCreateGate(argv, r, f, "sbx_env", 1, 1024, func(context.Context, string, int, int, int, int) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	r.Close()
	if _, err = w.WriteString(chExecLine("/bin/sh", []string{"-c", `test -z "$GH_TOKEN"`}) + "\n"); err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		t.Fatal(err)
	}
	w.Close()
	if err := cmd.Wait(); err != nil {
		t.Fatal("credential leaked", err)
	}
}

func TestNativeCreateScopeRejectsUncontainedPID(t *testing.T) {
	if err := verifyNativeScopePID(os.Getpid(), "pt-vm-nonexistent.scope"); err == nil {
		t.Fatal("accepted wrong scope")
	}
	if err := verifyNativeScopePID(2147483647, "pt-vm-missing.scope"); err == nil {
		t.Fatal("accepted missing pid")
	}
}

func TestNativeCreateScopePreservesResumePath(t *testing.T) {
	b, err := os.ReadFile("chprelaunch.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	// Native admission for CREATE (nil arguments) only; a restore asks for it
	// explicitly (prelaunchRestoreCH). systemd-run (scopedCmd) stays the fallback.
	if !strings.Contains(s, "return prelaunchCHVia(sandboxID, cpu, ramMb, args, chLog, kind, args == nil)") ||
		!strings.Contains(s, "p.start(func() *exec.Cmd { return prelaunchVia.scoped(sandboxID, cpu, ramMb, gate) }, chLog)") ||
		!strings.Contains(s, "}{nativeCreateScope, scopedCmd}") {
		t.Fatal("resume must retain classic launcher and fallback")
	}
}

// Bounds malformed bus endpoints in hosts without systemd as well as in CI.
func TestNativeCreateBusCancelledDialIsBounded(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	c, err := newCreateScopeBus(ctx)
	if c != nil {
		c.Close()
	}
	if err == nil {
		t.Fatal("cancelled dial succeeded")
	}
	if time.Since(start) > time.Second {
		t.Fatal("cancelled dial stalled")
	}
}

func scopeJobSignal(job dbus.ObjectPath, unit, result string) *dbus.Signal {
	return &dbus.Signal{Path: scopeManagerPath, Name: scopeManager + "JobRemoved", Body: []any{uint32(9), job, unit, result}}
}
func TestNativeScopeJobMatchesBufferedCompletion(t *testing.T) {
	signals := make(chan *dbus.Signal, 4)
	job := dbus.ObjectPath("/org/freedesktop/systemd1/job/42")
	signals <- scopeJobSignal("/org/freedesktop/systemd1/job/41", "other.scope", "done")
	signals <- scopeJobSignal(job, "test.scope", "done") // may arrive before RPC response
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := awaitNativeScopeJob(ctx, signals, job, "test.scope"); err != nil {
		t.Fatal(err)
	}
}
func TestNativeScopeJobRejectsFailureWrongUnitAndDisconnect(t *testing.T) {
	job := dbus.ObjectPath("/org/freedesktop/systemd1/job/42")
	for _, tc := range []struct{ name, unit, result string }{
		{"failed", "test.scope", "failed"}, {"cancelled", "test.scope", "canceled"}, {"wrong-unit", "other.scope", "done"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			signals := make(chan *dbus.Signal, 1)
			signals <- scopeJobSignal(job, tc.unit, tc.result)
			if err := awaitNativeScopeJob(context.Background(), signals, job, "test.scope"); err == nil {
				t.Fatal("accepted invalid completion")
			}
		})
	}
	signals := make(chan *dbus.Signal)
	close(signals)
	if err := awaitNativeScopeJob(context.Background(), signals, job, "test.scope"); err == nil {
		t.Fatal("accepted disconnected bus")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := awaitNativeScopeJob(ctx, make(chan *dbus.Signal), job, "test.scope"); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
func TestNativeScopeAdmissionLockRespectsCancellation(t *testing.T) {
	c := newNativeScopeClient()
	<-c.token
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := c.admit(ctx, "test.scope", 1, 1, 1, 1); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	c.token <- struct{}{}
}
func TestNativeScopeSetupBoundsStalledAuthentication(t *testing.T) {
	path := filepath.Join(t.TempDir(), "pid1.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		buf := make([]byte, 1024)
		for {
			if _, err := conn.Read(buf); err != nil {
				return
			}
		} // never send AUTH response
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	start := time.Now()
	c, err := dialCreateScopeBus(ctx, path)
	if c != nil {
		c.Close()
	}
	if err == nil {
		t.Fatal("stalled authentication succeeded")
	}
	if time.Since(start) > time.Second {
		t.Fatal("authentication escaped setup deadline")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("socket leaked after auth timeout")
	}
}
func TestNativeScopeDBusPropertySignature(t *testing.T) {
	props, err := nativeVMScopeProperties("pt-vm-sbx_a-1.scope", 123, 4, 4, 8192)
	if err != nil {
		t.Fatal(err)
	}
	if got := dbus.SignatureOf("test.scope", "fail", props, []nativeScopeAux{}).String(); got != "ssa(sv)a(sa(sv))" {
		t.Fatalf("wrong wire signature: %s", got)
	}
}

// PID 1 can authenticate and then stall while setting up subscription. The
// connection is not reusable until Subscribe succeeds; that RPC is bounded too.
func TestNativeScopeSetupBoundsStalledSubscription(t *testing.T) {
	path := filepath.Join(t.TempDir(), "pid1.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		r := bufio.NewReader(conn)
		if _, err = r.ReadByte(); err != nil {
			return
		}
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				return
			}
			switch {
			case line == "AUTH\r\n":
				io.WriteString(conn, "REJECTED EXTERNAL\r\n")
			case strings.HasPrefix(line, "AUTH EXTERNAL"):
				io.WriteString(conn, "DATA\r\n")
			case strings.HasPrefix(line, "DATA"):
				io.WriteString(conn, "OK 0123456789abcdef0123456789abcdef\r\n")
			case strings.HasPrefix(line, "NEGOTIATE_UNIX_FD"):
				io.WriteString(conn, "ERROR unsupported\r\n")
			case line == "BEGIN\r\n":
				io.Copy(io.Discard, r)
				return // never reply to Subscribe
			default:
				return
			}
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	start := time.Now()
	c, err := dialCreateScopeBus(ctx, path)
	if c != nil {
		c.Close()
	}
	if err == nil {
		t.Fatal("stalled subscription succeeded")
	}
	if time.Since(start) > time.Second {
		t.Fatal("subscription escaped setup deadline")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("socket leaked after subscription timeout")
	}
}
