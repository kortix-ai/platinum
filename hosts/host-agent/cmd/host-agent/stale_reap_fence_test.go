package main

// The stale reap and the commands that boot or stop the same sandbox take turns
// (staleReapFence), and a guest with GPUs is synced before its VM is killed:
// its sandbox may only be stopped, and its disk is what the next start boots.

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// startOn runs the lifecycle half of a sandbox.start as handle() does: the
// hold first, then the fence. It returns with both still held.
func startOn(t *testing.T, id string, resume func() (string, error)) (snapshotStartLifecycleResult, func()) {
	t.Helper()
	release := holdBootAgainstStaleReap(id, time.Now().Add(time.Minute))
	r, err := runSnapshotStartLifecycle(id, filepath.Join(dataRoot, "vms", id), nil, nil, resume)
	if err != nil {
		t.Error(err)
	}
	return r, release
}

func waitReaped(t *testing.T, id string) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(2 * time.Millisecond) {
		if _, running := volReaping.Load(id); !running {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the reap did not finish")
		}
	}
}

func isTracked(id string) bool {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	return vms[id] != nil
}

// The heartbeat's check has passed, and a start is answered with the VM before
// the reap takes it off the books. The start has not returned, so the VM and
// its command count are still those the beat reported.
func TestStaleReapSparesAVMAStartWasJustAnsweredWith(t *testing.T) {
	withDataRoot(t, t.TempDir())
	const id = "sbx_fence_adopted"
	track(t, id, &vmEntry{ip: "10.42.0.50"})
	reported := beat()[id]
	if !stillStale(id, reported) {
		t.Fatal("nothing has touched the sandbox yet")
	}
	r, release := startOn(t, id, func() (string, error) { t.Error("resumed a running VM"); return "", nil })
	if !r.AlreadyRunning {
		t.Fatalf("start: %+v", r)
	}
	volReapStaleVM(id, reported) // the start has the fence
	waitReaped(t, id)
	if !isTracked(id) {
		t.Fatal("reaped the VM a start holding the fence was answered with")
	}
	r.releaseLifecycle()
	volReapStaleVM(id, reported) // the start is still running
	waitReaped(t, id)
	if reapStaleVM(id, reported) == nil || !isTracked(id) {
		t.Fatal("reaped the VM a start still running was answered with")
	}
	release()
	volReapStaleVM(id, reported) // it has returned
	waitReaped(t, id)
	if !isTracked(id) {
		t.Fatal("reaped the VM a start was answered with")
	}
	volReapStaleVM(id, beat()[id])
	waitReaped(t, id)
	if isTracked(id) {
		t.Fatal("not reaped on the next beat; the deferral must not become a cancel")
	}
}

// atTheKill runs wait as a hypervisor is about to be signalled.
func atTheKill(t *testing.T, wait func()) {
	t.Helper()
	old := signalCH
	signalCH = func(p *os.Process, sig syscall.Signal) error { wait(); return old(p, sig) }
	t.Cleanup(func() { signalCH = old })
}

// A start that comes once the kill has begun boots only after the reap is done
// with the jail and the volumes.
func TestAStartDuringTheStaleReapBootsAfterIt(t *testing.T) {
	withDataRoot(t, t.TempDir())
	const id = "sbx_fence_after"
	calls := recordingVold(t, id, "vm_fence_after")
	noteTeardownSandbox(t, id)
	recordVolReports(t)
	killing, exit := make(chan struct{}), make(chan struct{})
	told := sync.OnceFunc(func() { close(killing) })
	atTheKill(t, func() { told(); <-exit })
	jail := vmJail(t, id)
	track(t, id, &vmEntry{cmd: startFakeCH(t, jail, withVCPU), jailDir: jail})

	volReapStaleVM(id, beat()[id])
	<-killing
	started := make(chan string, 1)
	go func() {
		r, release := startOn(t, id, func() (string, error) { started <- strings.Join(calls(), ","); return "", nil })
		r.releaseLifecycle()
		release()
	}()
	time.Sleep(200 * time.Millisecond) // for a start that does not wait
	close(exit)
	if got := <-started; !strings.HasSuffix(got, "close") {
		t.Errorf("the start booted after %q; want the volumes closed first", got)
	}
	waitReaped(t, id)
}

// A command past its deadline may be wedged with the fence in hand, and killing
// its VM is what frees it. Anyone else's fence is waited out.
func TestStaleReapPassesOnlyAnExpiredHoldersFence(t *testing.T) {
	const id = "sbx_fence_wedged"
	track(t, id, &vmEntry{})
	defer lockSnapLifecycle(id)()
	volReapStaleVM(id, beat()[id])
	waitReaped(t, id)
	if !isTracked(id) {
		t.Fatal("reaped under a fence someone holds")
	}
	defer holdBootAgainstStaleReap(id, time.Now().Add(-time.Second))()
	volReapStaleVM(id, beat()[id])
	waitReaped(t, id)
	if isTracked(id) {
		t.Fatal("a wedged command kept its VM for good")
	}
}

// A VM whose disk does not answer takes a minute to end, and a volume daemon
// that is coming back can take as long to list what is open. The heartbeat
// waits for neither, and the second sandbox not for the first.
func TestTheHeartbeatWaitsForNoStaleReap(t *testing.T) {
	ids := []string{"sbx_beat_first", "sbx_beat_second"}
	for name, slow := range map[string]func(t *testing.T, wait func()){
		"a VM that does not end": func(t *testing.T, wait func()) {
			atTheKill(t, wait)
			for _, id := range ids {
				jail := vmJail(t, id)
				track(t, id, &vmEntry{cmd: startFakeCH(t, jail, withVCPU), jailDir: jail})
			}
		},
		"a volume daemon that does not answer": func(t *testing.T, wait func()) {
			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { wait(); _, _ = w.Write([]byte("[]")) }))
			sock := filepath.Join(t.TempDir(), "vold.sock")
			ln, err := net.Listen("unix", sock)
			if err != nil {
				t.Fatal(err)
			}
			srv.Listener = ln
			srv.Start()
			t.Cleanup(srv.Close)
			setVoldClient(t, vold.NewClient(sock))
			for _, id := range ids {
				noteTeardownSandbox(t, id)
				track(t, id, &vmEntry{})
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			withDataRoot(t, t.TempDir())
			began, goOn, applied := make(chan struct{}, 8), make(chan struct{}), make(chan struct{})
			slow(t, func() { began <- struct{}{}; <-goOn })
			go func() { applyStaleList(ids, beat()); close(applied) }()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			in3s := func(ch <-chan struct{}, or string) {
				select {
				case <-ch:
				case <-ctx.Done():
					t.Error(or)
				}
			}
			in3s(applied, "the heartbeat waits for a reap")
			in3s(began, "no reap began")
			in3s(began, "the second reap waits for the first")
			close(goOn)
			<-applied
			for _, id := range ids {
				waitReaped(t, id)
				if isTracked(id) {
					t.Errorf("%s was not reaped", id)
				}
			}
		})
	}
}

// A bounded number run at once. The next one is not reaped then, and is on the
// beat that finds room.
func TestAStaleReapThatFindsNoRoomIsLeftToTheNextBeat(t *testing.T) {
	const id = "sbx_beat_full"
	track(t, id, &vmEntry{})
	for range cap(staleReapSlots) {
		staleReapSlots <- struct{}{}
	}
	volReapStaleVM(id, beat()[id])
	waitReaped(t, id)
	if !isTracked(id) {
		t.Error("reaped with no room")
	}
	for range cap(staleReapSlots) {
		<-staleReapSlots
	}
	volReapStaleVM(id, beat()[id])
	waitReaped(t, id)
	if isTracked(id) {
		t.Error("not reaped once there was room")
	}
	if n := len(staleReapSlots); n != 0 {
		t.Errorf("%d reaps still count as running", n)
	}
}

// guestLog is a guest that answers and records what it was asked to run, with
// whether its VM was still there.
func guestLog(t *testing.T, id string, onSync func()) func() []string {
	t.Helper()
	var mu sync.Mutex
	var ran []string
	fakeGuest(t, id, func(req map[string]json.RawMessage, c net.Conn) {
		var cmd []string
		_ = json.Unmarshal(req["cmd"], &cmd)
		if len(cmd) > 0 {
			what := cmd[len(cmd)-1]
			if !isTracked(id) && !isPendingRecovery(id) {
				what += " after the kill"
			}
			mu.Lock()
			ran = append(ran, what)
			mu.Unlock()
			if onSync != nil {
				onSync()
			}
		}
		_ = writeJSON(c, map[string]any{"ok": true})
	})
	return func() []string { mu.Lock(); defer mu.Unlock(); return append([]string(nil), ran...) }
}

func TestStaleReapSyncsAGuestWithGPUsFirst(t *testing.T) {
	const id = "sbx_fence_sync"
	for name, c := range map[string]struct {
		have func(t *testing.T)
		want string
	}{
		"with GPUs": {func(t *testing.T) { track(t, id, &vmEntry{gpus: 1}) }, "sync"},
		"with GPUs, and answering again after a hang": {func(t *testing.T) {
			track(t, id, &vmEntry{gpus: 1})
			now := time.Now()
			t.Cleanup(func() { guestLiveNow = time.Now; forgetGuestLiveness(id) })
			guestLiveNow = func() time.Time { return now.Add(-90 * time.Second) }
			noteGuestProbe(id, true)
			guestLiveNow = func() time.Time { return now }
			noteGuestProbe(id, false)
			noteGuestProbe(id, false)
			if !guestHung(id) {
				t.Fatal("the probe's record should still say hung")
			}
		}, "sync"},
		"without GPUs": {func(t *testing.T) { track(t, id, &vmEntry{}) }, ""},
		"held for re-adoption, GPUs unknown": {func(t *testing.T) {
			addPending(id, &pendingVM{})
			t.Cleanup(func() { dropPending(id) })
		}, "sync"},
	} {
		t.Run(name, func(t *testing.T) {
			ran := guestLog(t, id, nil)
			c.have(t)
			volReapStaleVM(id, beat()[id])
			waitReaped(t, id)
			if got := strings.Join(ran(), ","); got != c.want {
				t.Fatalf("the guest ran %q, want %q", got, c.want)
			}
			if isTracked(id) || isPendingRecovery(id) {
				t.Fatal("not reaped")
			}
		})
	}
}

// The sync takes time too: a start that comes meanwhile keeps the VM.
func TestAStartDuringTheStaleReapsSyncKeepsTheVM(t *testing.T) {
	const id = "sbx_fence_sync_start"
	release := func() {}
	guestLog(t, id, func() { release = holdBootAgainstStaleReap(id, time.Now().Add(time.Minute)) })
	track(t, id, &vmEntry{gpus: 1, ip: "10.42.0.51"})
	volReapStaleVM(id, beat()[id])
	waitReaped(t, id)
	r, done := startOn(t, id, func() (string, error) { t.Error("the VM was reaped under the start"); return "", nil })
	r.releaseLifecycle()
	done()
	release()
	if !r.AlreadyRunning {
		t.Fatalf("start: %+v", r)
	}
}

// A guest that cannot be reached is reaped all the same, and its volumes are
// saved as they are: a freeze would wait on it.
func TestStaleReapOfAnUnreachableGPUGuestIsBounded(t *testing.T) {
	withDataRoot(t, t.TempDir())
	const id = "sbx_fence_mute"
	calls := recordingVold(t, id, "vm_fence_mute")
	noteTeardownSandbox(t, id)
	recordVolReports(t)
	track(t, id, &vmEntry{gpus: 1})
	t0 := time.Now()
	volReapStaleVM(id, beat()[id])
	waitReaped(t, id)
	if isTracked(id) || time.Since(t0) > 6*time.Second {
		t.Fatalf("tracked=%v after %s", isTracked(id), time.Since(t0))
	}
	if got := strings.Join(calls(), ","); got != "commit without a freeze,hold,close" {
		t.Fatalf("calls %q", got)
	}
}

// The control plane names a stopped sandbox with GPUs only to an agent that
// says it reaps this way.
func TestSourceGuardHeartbeatAdvertisesTheStaleReap(t *testing.T) {
	if !strings.Contains(stripGoComments(readSource(t, "main.go")), `body["staleReapV"] = staleReapWireVersion`) {
		t.Fatal("the heartbeat does not send staleReapV")
	}
}
