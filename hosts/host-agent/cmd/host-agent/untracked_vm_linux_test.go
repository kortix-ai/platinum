//go:build linux

package main

// A VM that is not in vms[] can still run: a restarted agent holds the ones
// that have not answered it yet (recovery_pending.go). Rig 2026-12-28: a delete
// in that window answered "done" at once, the program went on writing and
// serving for 9 s, and the last writes a volume had confirmed were lost.

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// untrackedVM is a sandbox whose hypervisor runs here and is not in vms[],
// with an address and one volume. aliveAtCommit says whether it still ran when
// its volume made the final commit.
type untrackedVM struct {
	id, jail      string
	pid           int
	calls         func() []string
	aliveAtCommit *bool
}

const untrackedIP = "10.42.1.7"

func newUntrackedVM(t *testing.T, id string, held bool) untrackedVM {
	t.Helper()
	withPool(t, t.TempDir())
	v := untrackedVM{id: id, jail: sweepTestJail(t, id), aliveAtCommit: new(bool)}
	if err := os.WriteFile(filepath.Join(v.jail, "api.sock"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	writeStopMeta(t, dataRoot, id, untrackedIP) // it was resumed here once
	v.pid = startJailCH(t, v.jail)
	ipMu.Lock()
	usedIPs[1<<8|7] = true
	ipMu.Unlock()
	if held {
		addPending(id, &pendingVM{apiSock: filepath.Join(v.jail, "api.sock"), jailDir: v.jail, ip: untrackedIP, ipOct: 1<<8 | 7})
	}
	t.Cleanup(func() { dropPending(id) })
	v.calls = recordingVold(t, id, "vm_"+id, func() { *v.aliveAtCommit = !decoyKilledByOthers(v.pid) })
	noteTeardownSandbox(t, id)
	recordVolReports(t)
	stubPing(t, true)
	return v
}

// ended: the process is gone, or a zombie of this test.
func (v untrackedVM) ended() bool { return decoyKilledByOthers(v.pid) }

func (v untrackedVM) wantEnded(t *testing.T) {
	t.Helper()
	if !v.ended() {
		t.Fatal("the VM still runs")
	}
	if isPendingRecovery(v.id) || isReserved(untrackedIP) {
		t.Fatalf("held=%v address reserved=%v after the VM ended", isPendingRecovery(v.id), isReserved(untrackedIP))
	}
	if got := strings.Join(v.calls(), ","); !strings.HasPrefix(got, "commit,") || !strings.HasSuffix(got, "close") || !*v.aliveAtCommit {
		t.Fatalf("volume calls %q, VM up at the commit: %v; want a commit with a freeze while it is up, the close last", got, *v.aliveAtCommit)
	}
}

// wantKept: nothing of a VM that may still run was taken away.
func (v untrackedVM) wantKept(t *testing.T) {
	t.Helper()
	if got := strings.Join(v.calls(), ","); strings.Contains(got, "close") || strings.Contains(got, "without a freeze") {
		t.Fatalf("volume calls %q under a VM that may still write", got)
	}
	if _, err := os.Stat(filepath.Join(v.jail, "stop-snap", "stop-meta.json")); err != nil {
		t.Fatalf("its files were removed: %v", err)
	}
	if !isPendingRecovery(v.id) || !isReserved(untrackedIP) {
		t.Fatalf("held=%v address reserved=%v; want both", isPendingRecovery(v.id), isReserved(untrackedIP))
	}
}

// quickDeafKill is withDeafKill without the wait for the kill to take effect.
func quickDeafKill(t *testing.T) {
	t.Helper()
	withDeafKill(t)
	prev := chKillVerifyTimeout
	chKillVerifyTimeout = 200 * time.Millisecond
	t.Cleanup(func() { chKillVerifyTimeout = prev })
}

func deleteAnswer(t *testing.T, id string) (done bool, errorMessage string) {
	t.Helper()
	completions := handlerTestCP(t)
	runHandlerWithin(t, 30*time.Second, hostCommand{ID: "cmd_" + id, SandboxID: &id, Op: "sandbox.delete",
		Payload: json.RawMessage(`{"sandboxId":"` + id + `"}`)})
	got := completions()
	if len(got) != 1 {
		t.Fatalf("completions %v", got)
	}
	errorMessage, _ = got[0]["errorMessage"].(string)
	update, _ := got[0]["sandboxStateUpdate"].(map[string]any)
	if (got[0]["status"] == "done") != (update["state"] == "deleted") {
		t.Fatalf("completion %v", got[0])
	}
	return got[0]["status"] == "done", errorMessage
}

func TestDeleteEndsAVMThatIsNotTracked(t *testing.T) {
	for name, held := range map[string]bool{"held for recovery": true, "not known at all": false} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackeddelete", held)
			if done, why := deleteAnswer(t, v.id); !done {
				t.Fatalf("not deleted: %s", why)
			}
			v.wantEnded(t)
			if _, err := os.Stat(v.jail); !os.IsNotExist(err) {
				t.Fatalf("its files are still there: %v", err)
			}
		})
	}
}

// It ended by itself before the retry loop looked again: the address goes back
// all the same, and nobody is there to freeze.
func TestDeleteOfAHeldVMThatEndedByItself(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedended", true)
	_ = killPid(v.pid)
	for end := time.Now().Add(5 * time.Second); !v.ended() && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
	}
	if done, why := deleteAnswer(t, v.id); !done {
		t.Fatalf("not deleted: %s", why)
	}
	if isPendingRecovery(v.id) || isReserved(untrackedIP) {
		t.Fatalf("held=%v address reserved=%v", isPendingRecovery(v.id), isReserved(untrackedIP))
	}
	if got := strings.Join(v.calls(), ","); !strings.HasPrefix(got, "commit without a freeze,") {
		t.Fatalf("volume calls %q", got)
	}
}

func TestDeleteWaitsWhileNothingProvesTheVMGone(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedproc", true)
	prev := procReadFile
	procReadFile = func(path string) ([]byte, error) {
		if strings.HasPrefix(path, "/proc/"+strconv.Itoa(v.pid)+"/") {
			return nil, errors.New("denied")
		}
		return prev(path)
	}
	t.Cleanup(func() { procReadFile = prev })
	if done, why := deleteAnswer(t, v.id); done || !strings.HasPrefix(why, "sandbox.delete deferred: ") {
		t.Fatalf("done=%v, %q", done, why)
	}
	v.wantKept(t)
}

// A kill that has not worked yet: none of these may say that the VM has ended.
func TestAVMThatOutlivesTheKillIsNotReportedGone(t *testing.T) {
	for name, end := range map[string]func(t *testing.T, v untrackedVM) string{
		"delete": func(t *testing.T, v untrackedVM) string {
			done, why := deleteAnswer(t, v.id)
			if done || !strings.HasPrefix(why, "sandbox.delete deferred: ") {
				t.Fatalf("done=%v, %q", done, why)
			}
			return why
		},
		"stop of a root volume": func(t *testing.T, v untrackedVM) string {
			stubNormalStop(t, nil, 0, false, 0, &hungSteps{at: map[string]time.Duration{}})
			err := stopRootVolume(v.id)
			if err == nil || errors.Is(err, errAlreadyStopped) {
				t.Fatalf("stopped: %v", err)
			}
			return err.Error()
		},
		"stop of a root volume whose guest does not answer": func(t *testing.T, v untrackedVM) string {
			stubPing(t, false)
			err := stopRootVolume(v.id)
			if err == nil || errors.Is(err, errAlreadyStopped) {
				t.Fatalf("stopped: %v", err)
			}
			return err.Error()
		},
		"restore in place": func(t *testing.T, v untrackedVM) string {
			_, err := restoreVM(v.id, "snap_none", 3, false, "", "", "", 0, nil)
			if err == nil {
				t.Fatal("restored")
			}
			return err.Error()
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackeddeaf", true)
			quickDeafKill(t)
			why := end(t, v)
			if v.ended() {
				t.Skip("another process killed the decoy")
			}
			if !strings.Contains(why, "survived SIGKILL") {
				t.Fatalf("the answer does not say why: %q", why)
			}
			v.wantKept(t)
		})
	}
}

// A tracked hypervisor that is stuck in its own exit runs no vCPU any more: its
// sandbox is deleted, as before.
func TestDeleteOfATrackedVMStuckInItsExitIsDone(t *testing.T) {
	withPool(t, t.TempDir())
	const id = "sbx_trackedexit"
	jail := sweepTestJail(t, id)
	if err := os.WriteFile(filepath.Join(jail, "api.sock"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := startProcessGroup(t)
	release := make(chan struct{})
	withReapTimings(t, 50*time.Millisecond, 200*time.Millisecond, func(*os.Process) { <-release })
	t.Cleanup(func() { close(release); _, _ = cmd.Process.Wait() })
	track(t, id, &vmEntry{cmd: cmd, jailDir: jail, apiSock: filepath.Join(jail, "api.sock"), ip: untrackedIP})
	if done, why := deleteAnswer(t, id); !done {
		t.Fatalf("not deleted: %s", why)
	}
}

func TestDeleteOfATrackedVMThatOutlivesTheKillIsNotDone(t *testing.T) {
	v := newUntrackedVM(t, "sbx_trackeddeaf", false)
	track(t, v.id, &vmEntry{jailDir: v.jail, apiSock: filepath.Join(v.jail, "api.sock"), ip: untrackedIP})
	quickDeafKill(t)
	done, why := deleteAnswer(t, v.id)
	if v.ended() {
		t.Skip("another process killed the decoy")
	}
	if done || !strings.Contains(why, "outlived the kill") || strings.Contains(strings.Join(v.calls(), ","), "close") {
		t.Fatalf("done=%v, %q, volume calls %v", done, why, v.calls())
	}
}

func TestStopOfARootVolumeEndsAVMThatIsNotTracked(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedroot", true)
	handlerTestCP(t)
	prev := normalStopSync
	normalStopSync = func(string, time.Duration) (any, error) { return nil, nil }
	t.Cleanup(func() { normalStopSync = prev })
	if err := stopRootVolume(v.id); err != nil {
		t.Fatalf("stop: %v", err)
	}
	v.wantEnded(t)
}

func TestRestoreInPlaceEndsAVMThatIsNotTracked(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedrestore", true)
	if _, err := restoreVM(v.id, "snap_none", 3, false, "", "", "", 0, nil); err == nil {
		t.Fatal("restored a snapshot that does not exist")
	}
	if !v.ended() || isPendingRecovery(v.id) {
		t.Fatalf("ended=%v held=%v: a second VM would start beside it", v.ended(), isPendingRecovery(v.id))
	}
}

func TestStaleReapOfAHeldVMFreezesItsVolumes(t *testing.T) {
	const id = "sbx_untrackedreap"
	guestLog(t, id, nil)
	calls := recordingVold(t, id, "vm_reap")
	noteTeardownSandbox(t, id)
	recordVolReports(t)
	addPending(id, &pendingVM{})
	t.Cleanup(func() { dropPending(id) })
	volReapStaleVM(id, beat()[id])
	waitReaped(t, id)
	if got := strings.Join(calls(), ","); got != "commit,hold,close" {
		t.Fatalf("volume calls %q; want the commit with a freeze: its guest answers", got)
	}
}

func detachAnswer(v untrackedVM) (code any, errorMessage string) {
	res, errorMessage, _ := handleVolCommand(context.Background(), hostCommand{ID: "cmd_untrackeddetach", Op: "volume.unmount",
		Payload: json.RawMessage(`{"sandboxId":"` + v.id + `","mountId":"vm_` + v.id + `"}`)})
	r, _ := res.(map[string]any)
	return r["code"], errorMessage
}

// The disk of a VM that cannot be adopted yet cannot be taken out either: the
// detach changes nothing until the VM is adopted or gone.
func TestDetachFromAVMThatIsNotTrackedChangesNothing(t *testing.T) {
	for name, held := range map[string]bool{"held for recovery": true, "not known at all": false} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackeddetach", held)
			// volume_unavailable is what the control plane sends again (vol/hostApi.ts).
			if code, _ := detachAnswer(v); code != "volume_unavailable" || len(v.calls()) != 0 {
				t.Fatalf("answer %v, volume calls %v", code, v.calls())
			}
			_ = killPid(v.pid)
			for end := time.Now().Add(5 * time.Second); !v.ended() && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
			}
			if _, errorMessage := detachAnswer(v); errorMessage != "" || !strings.HasSuffix(strings.Join(v.calls(), ","), "close") {
				t.Fatalf("after the VM ended: %q, volume calls %v", errorMessage, v.calls())
			}
		})
	}
}

// Its hypervisor answers by now: the VM is adopted on the spot and the detach
// goes to its guest, which is not there in this test.
func TestDetachAdoptsAHeldVMThatAnswers(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedanswers", true)
	handlerTestCP(t)
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "ch-remote"), []byte(`#!/bin/sh
echo '{"state":"Running","config":{"net":[{"tap":"pt-tap-1","mac":"02:42:00:00:01:07"}],"cpus":{"boot_vcpus":1},"memory":{"size":536870912}}}'
`), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	egressRehydrateRetrying.Store(true) // an adoption starts this loop; it would outlive the test
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, v.id)
		vmsMu.Unlock()
		markPolicyHydrated(v.id)
		markLeaseHydrated(v.id)
		egressRehydrateRetrying.Store(false)
	})
	code, _ := detachAnswer(v)
	if _, ok := tracked(v.id); !ok || isPendingRecovery(v.id) || code != errGuestUnavailable || len(v.calls()) != 0 {
		t.Fatalf("adopted=%v held=%v, answer %v, volume calls %v", ok, isPendingRecovery(v.id), code, v.calls())
	}
}

// Its guest answers, so a share is taken out of it as out of any other.
func TestShareDetachFromAVMThatIsNotTrackedAsksItsGuest(t *testing.T) {
	volShareTestEnv(t)
	v := newUntrackedVM(t, "sbx_untrackedshare", true)
	asked, busy := 0, true
	volShareGuestFn = func(_ context.Context, sandboxID string, r volGuestReq, _ time.Duration) (volGuestResp, error) {
		if sandboxID != v.id || r.Op != "vol_share_unmount" || r.MountPath != "/shared" {
			t.Errorf("guest call %s %+v", sandboxID, r)
		}
		asked++
		return volGuestResp{OK: !busy, Error: "busy"}, nil
	}
	volShareRegister(v.id, volShareAtt{AttachmentID: "vm_share", Kind: sharedfsKind, VolumeID: "vol_1", MountPath: "/shared"})
	detach := func() error {
		_, err := volCmdShareDetach(context.Background(), json.RawMessage(`{"sandboxId":"`+v.id+`","attachmentId":"vm_share"}`))
		return err
	}
	if err := detach(); err == nil || asked != 1 || len(volSharesOf(v.id)) != 1 {
		t.Fatalf("detach %v, guest asked %d times, still served: %d; its guest refused", err, asked, len(volSharesOf(v.id)))
	}
	busy = false
	if err := detach(); err != nil || asked != 2 || len(volSharesOf(v.id)) != 0 {
		t.Fatalf("detach %v, guest asked %d times, still served: %d", err, asked, len(volSharesOf(v.id)))
	}
}
