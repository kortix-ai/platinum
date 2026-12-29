//go:build linux

package main

// The agent starts while a VM's hypervisor is slow: /proc/<pid>/cmdline does not
// answer within procReadTimeout. Rig 2026-12-29: that VM was taken for gone. Its
// volumes were closed under it, a start put a second VM on the same disk, and a
// delete said "done" while the first one ran on.

import (
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	sentry "github.com/getsentry/sentry-go"
)

const (
	inItsScope  = "0::/pt.slice/pt-vms.slice/pt-vm-sbx_slow-17.scope"
	inNoVMScope = "0::/system.slice/platinum-host-agent.service"
)

// slowVM is a VM of an earlier agent. Neither its argv nor its API answers this
// one, which has looked at no hypervisor yet.
func slowVM(t *testing.T, cgroup string) untrackedVM {
	t.Helper()
	v := newUntrackedVM(t, "sbx_slow", false)
	releaseIP(1<<8 | 7)
	v.slow(t, cgroup)
	t.Setenv("PATH", t.TempDir()) // no ch-remote
	return v
}

// apiSock puts a socket into the jail as a hypervisor leaves it: with a listener,
// or without one once it was killed.
func apiSock(t *testing.T, jail string, listening bool) {
	t.Helper()
	sock := filepath.Join(jail, "api.sock")
	_ = os.Remove(sock)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	if !listening {
		_ = ln.Close()
	}
	t.Cleanup(func() { _ = ln.Close() })
}

// It is held, and keeps its socket, its volumes and its address. A sandbox that
// is really stopped is not held: it could not be started then.
func TestAVMThatIsSlowAtTheAgentsStartIsHeld(t *testing.T) {
	for name, cgroup := range map[string]string{"in its scope": inItsScope, "in no VM's scope": inNoVMScope} {
		t.Run(name, func(t *testing.T) {
			v := slowVM(t, cgroup)
			apiSock(t, v.jail, true)
			stopped := sweepTestJail(t, "sbx_stopped")
			t.Cleanup(func() { dropPending("sbx_stopped") })
			apiSock(t, stopped, false)
			writeStopMeta(t, dataRoot, "sbx_stopped", untrackedIP) // the address went to the other one since
			alerts := initWithCapture(t)

			recoverRunningVMs()
			volReconcileStartup(nil)
			time.Sleep(100 * time.Millisecond) // for a close that must not come
			waitReaped(t, v.id)

			v.wantKept(t)
			if _, err := os.Stat(filepath.Join(v.jail, "api.sock")); err != nil {
				t.Errorf("its socket: %v", err)
			}
			if _, err := os.Stat(filepath.Join(stopped, "api.sock")); isPendingRecovery("sbx_stopped") || !os.IsNotExist(err) {
				t.Errorf("the stopped sandbox is held=%v, its socket: %v", isPendingRecovery("sbx_stopped"), err)
			}
			// Whose VM it is tells its address too. Where nothing does, an alert says so.
			own, taken := cgroup == inItsScope, precheckResumeIP("sbx_stopped", untrackedIP) != nil
			told := slices.ContainsFunc(alerts.events, func(e *sentry.Event) bool { return e.Tags["where"] == "ip-reserve-unresolved" })
			if own && !taken || own == told {
				t.Errorf("its address kept from the stopped sandbox=%v, an alert about it=%v", taken, told)
			}
		})
	}
}

// One whose API answers is a normal VM again, and its end is noticed.
func TestASlowVMThatAnswersIsWatched(t *testing.T) {
	v := slowVM(t, inItsScope)
	answeringCH(t, v, "Running")
	recoverRunningVMs()
	if !isTracked(v.id) || isPendingRecovery(v.id) {
		t.Fatalf("tracked=%v held=%v", isTracked(v.id), isPendingRecovery(v.id))
	}
	v.endByItself(t)
	_, _ = syscall.Wait4(v.pid, nil, 0, nil) // no zombie: it is no child of an agent that found it
	for end := time.Now().Add(15 * time.Second); isTracked(v.id); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("it is still on the books")
		}
	}
}

// Nobody else closes the volumes of a VM that no agent had when it ended. Under
// one that may still run they stay open.
func TestVolumesOfAVMThatNoAgentHadAreClosedOnceItHasEnded(t *testing.T) {
	for name, c := range map[string]struct {
		cgroup string
		end    func(t *testing.T, v untrackedVM)
	}{
		"it ended before the agent's start": {inNoVMScope, func(t *testing.T, v untrackedVM) {
			volReconcileStartup(nil)
			time.Sleep(100 * time.Millisecond)
			waitReaped(t, v.id)
			if got := v.calls(); len(got) != 0 {
				t.Fatalf("volume calls %q while nothing proves that it has ended", got)
			}
			v.endByItself(t)
		}},
		"the orphan sweep ended it": {inItsScope, func(t *testing.T, v untrackedVM) {
			kill := killPid
			killPid = func(p *os.Process) error {
				if p.Pid != v.pid {
					t.Errorf("killed %d", p.Pid) // never another one of this machine
					return nil
				}
				return kill(p)
			}
			t.Cleanup(func() { killPid = kill })
			other := filepath.Join(chProcRoot, "9000100") // one that nothing places saves no orphan
			if err := os.MkdirAll(filepath.Join(other, "cmdline"), 0o755); err != nil {
				t.Fatal(err)
			}
			sweepOrphanCH()
			for end := time.Now().Add(5 * time.Second); !v.ended() && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
			}
			_ = os.RemoveAll(other)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			v := slowVM(t, c.cgroup)
			c.end(t, v)
			volCloseLeftOpen() // the retry loop's next pass
			waitReaped(t, v.id)
			if got := strings.Join(v.calls(), ","); got != "commit without a freeze,close" || *v.aliveAtCommit {
				t.Fatalf("volume calls %q, still running at the commit: %v", got, *v.aliveAtCommit)
			}
		})
	}
}
