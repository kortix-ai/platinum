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
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	sentry "github.com/getsentry/sentry-go"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// untrackedVM is a sandbox whose hypervisor runs here and is not in vms[],
// with an address and one volume. aliveAtCommit says whether it still ran when
// its volume made its first final commit.
type untrackedVM struct {
	id, jail      string
	cmd           *exec.Cmd
	pid           int
	calls         func() []string
	reports       func() map[string]vold.MountReport // the last one of each mount
	aliveAtCommit *bool
	asked         *sync.Map // every op its guest was asked for
	disks         *diskCH   // its hypervisor, as to the disks it has
}

const untrackedIP = "10.42.1.7"

func newUntrackedVM(t *testing.T, id string, held bool) untrackedVM {
	t.Helper()
	return newUntrackedVMLike(t, id, held, withVCPU)
}

// newUntrackedVMLike is newUntrackedVM for a hypervisor in the state how (fake_ch_test.go).
func newUntrackedVMLike(t *testing.T, id string, held bool, how string) untrackedVM {
	t.Helper()
	asked := &sync.Map{}
	fakeGuest(t, id, func(req map[string]json.RawMessage, c net.Conn) { // in a dataRoot of its own
		asked.Store(strings.Trim(string(req["op"]), `"`), true)
		_ = writeJSON(c, map[string]any{"ok": true})
	})
	withPool(t, dataRoot)
	v := untrackedVM{id: id, jail: sweepTestJail(t, id), aliveAtCommit: new(bool), asked: asked}
	v.disks = newDiskCH(t, filepath.Join(v.jail, "api.sock"), "vol-vm_"+id+"-g1")
	writeStopMeta(t, dataRoot, id, untrackedIP) // it was resumed here once
	v.cmd = startFakeCH(t, v.jail, how, jailCHArgs(untrackedIP)...)
	v.pid = v.cmd.Process.Pid
	ipMu.Lock() // the look at the running hypervisors at the agent's start
	usedIPs[1<<8|7] = true
	liveHeldIP[1<<8|7] = struct{}{}
	ipMu.Unlock()
	if held {
		addPending(id, &pendingVM{apiSock: filepath.Join(v.jail, "api.sock"), jailDir: v.jail, ip: untrackedIP, ipOct: 1<<8 | 7})
	}
	t.Cleanup(func() { dropPending(id); dropEndings() })
	var first sync.Once
	v.calls = recordingVold(t, id, "vm_"+id, func() { first.Do(func() { *v.aliveAtCommit = !v.ended() }) })
	noteTeardownSandbox(t, id)
	v.reports = recordVolReports(t)
	stubPing(t, true)
	return v
}

// track makes it a VM of this agent, as recovery rebuilds one: its process is no
// child of ours.
func (v untrackedVM) track(t *testing.T) {
	t.Helper()
	dropPending(v.id)
	track(t, v.id, &vmEntry{jailDir: v.jail, apiSock: filepath.Join(v.jail, "api.sock"), ip: untrackedIP})
}

func (v untrackedVM) ended() bool { return processGone(v.pid) }

// known: the agent has it on one of its books.
func (v untrackedVM) known() bool {
	return isTracked(v.id) || isPendingRecovery(v.id) || vmEnding(v.id)
}

// wantGone: the VM has ended and gave back what it ran on. Its address may be kept for
// the sandbox itself, which has a stop to resume.
func (v untrackedVM) wantGone(t *testing.T) {
	t.Helper()
	ipMu.Lock()
	_, live := liveHeldIP[1<<8|7]
	_, mine := stoppedIPOwner[1<<8|7][v.id]
	taken := live || usedIPs[1<<8|7] && !mine
	ipMu.Unlock()
	if !v.ended() || v.known() || taken {
		t.Fatalf("ended=%v on the books=%v address taken=%v", v.ended(), v.known(), taken)
	}
}

// wantEnded: and nothing of its volumes was lost.
func (v untrackedVM) wantEnded(t *testing.T) {
	t.Helper()
	v.wantGone(t)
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
	if !v.known() || !isReserved(untrackedIP) {
		t.Fatalf("on the books=%v address reserved=%v; want both", v.known(), isReserved(untrackedIP))
	}
}

// failedEnd is an attempt to end it that has not ended it.
func (v untrackedVM) failedEnd(t *testing.T) {
	t.Helper()
	if err := endVM(v.id, true, "test", nil); err == nil {
		t.Fatal("ended")
	}
}

// answer runs one command for the sandbox: whether it is done, the state it reports, and
// why it failed.
func answer(t *testing.T, id, op, more string) (done bool, state any, errorMessage string) {
	t.Helper()
	return answerWithin(t, 30*time.Second, hostCommand{SandboxID: &id, Op: op}, more)
}

func answerWithin(t *testing.T, limit time.Duration, c hostCommand, more string) (done bool, state any, errorMessage string) {
	t.Helper()
	c.ID, c.Payload = "cmd_"+*c.SandboxID, json.RawMessage(`{"sandboxId":"`+*c.SandboxID+`"`+more+`}`)
	completions := handlerTestCP(t)
	runHandlerWithin(t, limit, c)
	// What it tells the control plane besides, it says of no command.
	got := slices.DeleteFunc(completions(), func(c map[string]any) bool { return c["commandId"] == nil })
	if len(got) != 1 {
		t.Fatalf("completions %v", got)
	}
	update, _ := got[0]["sandboxStateUpdate"].(map[string]any)
	errorMessage, _ = got[0]["errorMessage"].(string)
	return got[0]["status"] == "done", update["state"], errorMessage
}

func deleteAnswer(t *testing.T, id string) (done bool, errorMessage string) {
	t.Helper()
	done, state, errorMessage := answer(t, id, "sandbox.delete", "")
	if done != (state == "deleted") {
		t.Fatalf("done=%v, state %v, %q", done, state, errorMessage)
	}
	if !done && !isDeferredNotFailed("sandbox.delete", errorMessage) {
		t.Fatalf("%q counts as a failure and raises an alert", errorMessage)
	}
	return done, errorMessage
}

// loseSocket removes the name of its API socket. The hypervisor goes on.
func (v untrackedVM) loseSocket(t *testing.T) {
	t.Helper()
	if err := os.Remove(filepath.Join(v.jail, "api.sock")); err != nil {
		t.Fatal(err)
	}
}

// watchTAP calls taken for the last step of a TAP's teardown.
func watchTAP(t *testing.T, tap string, taken func()) {
	t.Helper()
	prev := tryEgressChainAbsent
	tryEgressChainAbsent = func(chain string) bool {
		if chain == egressChainName(tap) {
			taken()
		}
		return true
	}
	t.Cleanup(func() { tryEgressChainAbsent = prev })
}

func TestDeleteEndsAVMThatIsNotTracked(t *testing.T) {
	for name, held := range map[string]bool{"held for recovery": true, "not known at all": false} {
		for socket, gone := range map[string]bool{"": false, ", its socket gone": true} {
			t.Run(name+socket, func(t *testing.T) {
				v := newUntrackedVM(t, "sbx_untrackeddelete", held)
				if gone {
					v.loseSocket(t)
				}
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
}

// customersDisk puts a root disk into the VM's jail; kept says that it is still there.
func (v untrackedVM) customersDisk(t *testing.T) (kept func() bool) {
	t.Helper()
	disk, holds := filepath.Join(v.jail, "rootfs.ext4"), "all that the customer has"
	writeRestoreTestFile(t, disk, holds)
	return func() bool { b, _ := os.ReadFile(disk); return string(b) == holds }
}

// What a restored VM runs on stands in no file of its jail here: only the held
// entry knows it. It goes back once, the TAP first: a start that is given the
// address brings up a TAP of the same name. Its disk goes with a delete and with
// nothing else: the control plane may have only marked the sandbox failed-start.
func TestAHeldVMsNetworkGoesBackOnceTheTAPFirst(t *testing.T) {
	const tap = "pt-tap-held"
	for name, end := range map[string]func(t *testing.T, v untrackedVM){
		"delete": func(t *testing.T, v untrackedVM) {
			if done, why := deleteAnswer(t, v.id); !done {
				t.Fatalf("not deleted: %s", why)
			}
		},
		"stale reap": func(t *testing.T, v untrackedVM) {
			if err := reapStaleVM(v.id, beat()[v.id]); err != nil {
				t.Fatal(err)
			}
		},
		"unanswering for too long": func(t *testing.T, v untrackedVM) {
			pendingMu.Lock()
			pendingVMs[v.id].firstSeen = time.Now().Add(-recovery.PendingMaxHeld)
			pendingMu.Unlock()
			pendingRetryOnce(time.Second)
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackednet", true)
			kept := v.customersDisk(t)
			if err := os.RemoveAll(filepath.Join(v.jail, "stop-snap")); err != nil {
				t.Fatal(err)
			}
			pendingMu.Lock()
			pendingVMs[v.id].tap = tap
			pendingMu.Unlock()
			tapGone, early := false, false
			watchTAP(t, tap, func() { tapGone, early = true, early || !isReserved(untrackedIP) })
			// The next sandbox gets the address as soon as it is free.
			givenAway := false
			log.SetOutput(writerFunc(func(b []byte) (int, error) {
				if !givenAway && !isReserved(untrackedIP) {
					givenAway = true
					ipMu.Lock()
					usedIPs[1<<8|7] = true
					ipMu.Unlock()
				}
				return len(b), nil
			}))
			t.Cleanup(func() { log.SetOutput(os.Stderr) })
			end(t, v)
			if !v.ended() || v.known() {
				t.Fatalf("ended=%v on the books=%v", v.ended(), v.known())
			}
			if !tapGone || early {
				t.Fatalf("TAP taken down=%v, its address free before=%v", tapGone, early)
			}
			if !givenAway || !isReserved(untrackedIP) {
				t.Fatalf("address given back=%v, still the next sandbox's=%v", givenAway, isReserved(untrackedIP))
			}
			if there, deleted := kept(), name == "delete"; there == deleted {
				t.Fatalf("its disk is there=%v, deleted=%v", there, deleted)
			}
		})
	}
}

// The record of a stopped sandbox names the address and the TAP it had. Another
// VM has them by now, and nothing that happens to the stopped one takes them away.
func TestTheRecordOfAnEarlierStopGivesNothingBack(t *testing.T) {
	const id = "sbx_untrackedhistory"
	// Its socket's file is still there: the hypervisor was killed.
	stopAgain := func(t *testing.T, jail string, want error, wantMeta string) {
		t.Helper()
		if err := pauseAndSave(id, "again"); !errors.Is(err, want) {
			t.Fatalf("a second stop: %v", err)
		}
		if meta, _ := os.ReadFile(filepath.Join(jail, "stop-snap", "stop-meta.json")); !strings.Contains(string(meta), wantMeta) {
			t.Fatalf("stop-meta %s, want %s", meta, wantMeta)
		}
	}
	for name, end := range map[string]func(t *testing.T, jail string, neighbour untrackedVM){
		"a delete while a process cannot be read": func(t *testing.T, _ string, neighbour untrackedVM) {
			readable := neighbour.unreadable(t)
			if done, _ := deleteAnswer(t, id); done {
				t.Fatal("deleted, though nothing proves that its VM has ended")
			}
			readable()
			followToItsEnd(t, id)
		},
		"a second stop": func(t *testing.T, jail string, _ untrackedVM) {
			stopAgain(t, jail, errAlreadyStopped, `"tap":"tap0"`) // its memory image stays good
		},
		"a stop after a later VM ended by itself": func(t *testing.T, jail string, _ untrackedVM) {
			later := time.Now().Add(time.Minute)
			if err := os.Chtimes(filepath.Join(jail, "api.sock"), later, later); err != nil {
				t.Fatal(err)
			}
			stopAgain(t, jail, nil, `"disk_only":true`) // that VM has run on the image's disk
		},
	} {
		t.Run(name, func(t *testing.T) {
			neighbour := newUntrackedVM(t, "sbx_untrackedneighbour", false)
			neighbour.track(t)
			jail := sweepTestJail(t, id)
			if err := os.WriteFile(filepath.Join(jail, "api.sock"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			writeStopMeta(t, dataRoot, id, untrackedIP)
			watchTAP(t, "tap0", func() { t.Error("the neighbour's TAP was taken down") })
			end(t, jail, neighbour)
			if !isReserved(untrackedIP) {
				t.Fatal("the neighbour's address went back to the pool")
			}
		})
	}
}

// A VM that this agent did not know names an address that another sandbox has by
// now. Found and ended, it takes neither that address away nor a TAP of the same
// name.
func TestAVMFoundLateGivesBackOnlyWhatIsItsOwn(t *testing.T) {
	for name, givenOn := range map[string]func(){
		"an address this agent never saw a VM on": func() {
			ipMu.Lock()
			delete(liveHeldIP, 1<<8|7)
			ipMu.Unlock()
		},
		"one given back since this agent's start": func() {
			releaseIP(1<<8 | 7)
			ipMu.Lock()
			usedIPs[1<<8|7] = true
			ipMu.Unlock()
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedlate", false)
			givenOn()
			watchTAP(t, "tap0", func() { t.Error("the other sandbox's TAP was taken down") })
			if done, why := deleteAnswer(t, v.id); !done {
				t.Fatalf("not deleted: %s", why)
			}
			if !v.ended() || !isReserved(untrackedIP) {
				t.Fatalf("ended=%v, address still reserved=%v", v.ended(), isReserved(untrackedIP))
			}
		})
	}
}

// It ended by itself before the retry loop looked again: the address goes back
// all the same, and nobody is there to freeze.
func TestDeleteOfAHeldVMThatEndedByItself(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedended", true)
	v.endByItself(t)
	if done, why := deleteAnswer(t, v.id); !done {
		t.Fatalf("not deleted: %s", why)
	}
	v.wantGone(t)
	if got := strings.Join(v.calls(), ","); !strings.HasPrefix(got, "commit without a freeze,") {
		t.Fatalf("volume calls %q", got)
	}
}

// slow has the VM's process be the only one there is, in that cgroup, and one whose argv
// does not answer, until it is given back.
func (v untrackedVM) slow(t *testing.T, cgroup string) (answers func()) {
	t.Helper()
	argv := filepath.Join(onlyThese(t, map[int]string{v.pid: cgroup}), strconv.Itoa(v.pid), "cmdline")
	real, err := os.Readlink(argv)
	if err := errors.Join(err, os.Remove(argv), os.Mkdir(argv, 0o755)); err != nil { // no file: reading it fails
		t.Fatal(err)
	}
	return func() {
		if err := errors.Join(os.Remove(argv), os.Symlink(real, argv)); err != nil {
			t.Fatal(err)
		}
	}
}

// unreadable is slow for a process that its cgroup does not place either.
func (v untrackedVM) unreadable(t *testing.T) (readable func()) {
	t.Helper()
	withReapTimings(t, 20*time.Millisecond, 200*time.Millisecond)
	return v.slow(t, inNoScope)
}

// endByItself: its hypervisor crashes, and no zombie of it is left: it is no child of an
// agent that found it.
func (v untrackedVM) endByItself(t *testing.T) {
	t.Helper()
	_ = v.cmd.Process.Kill()
	_, _ = v.cmd.Process.Wait()
	stubPing(t, false)
}

func TestDeleteWaitsWhileNothingProvesTheVMGone(t *testing.T) {
	for name, tracked := range map[string]bool{"held for recovery": false, "tracked": true} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedproc", !tracked)
			if tracked {
				v.track(t)
			}
			readable := v.unreadable(t)
			if done, why := deleteAnswer(t, v.id); done || !strings.HasPrefix(why, "sandbox.delete deferred: ") {
				t.Fatalf("done=%v, %q", done, why)
			}
			v.wantKept(t)
			readable()
			followToItsEnd(t, v.id)
			closeLeft()
			v.wantEnded(t)
		})
	}
}

// The walk of /proc passes over a process whose argv did not answer once. That
// does not say that it has ended.
func TestAHeldVMThatTheWalkPassesOverIsKept(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedpassed", true)
	v.slow(t, inNoScope)
	pendingRetryOnce(time.Second)
	v.wantKept(t)
	if !isPendingRecovery(v.id) {
		t.Fatal("not held any more")
	}
	create := admitCreate(v.id)
	create.release()
	if create.verdict != createRefused {
		t.Errorf("a create beside it: %+v", create)
	}
	start := func() (string, error) { return "", errors.New("started") }
	if _, err := runSnapshotStartLifecycle(v.id, v.jail, nil, nil, start); !errors.Is(err, errEarlierVMRuns) {
		t.Errorf("a start beside it: %v", err)
	}
}

// One that answers a moment late costs a delete that moment, not the delete.
func TestADeleteWaitsForAProcessThatAnswersLate(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedlate", false)
	readable := v.unreadable(t)
	chReapTimeout, vmLookTimeout = 10*time.Second, 5*time.Second
	defer time.AfterFunc(300*time.Millisecond, readable).Stop()
	if done, why := deleteAnswer(t, "sbx_untrackedother"); !done {
		t.Fatal(why)
	}
}

// No VM starts beside a hypervisor that does not answer, also not for a sandbox without a
// disk here that one would have locked (a root volume). Its scope says whose it is, or the
// log in its jail, as with each that this agent starts. One with neither may be anybody's.
func TestNoVMStartsBesideOneThatCannotBeRead(t *testing.T) {
	const id = "sbx_untrackedscope"
	for name, c := range map[string]struct {
		how, cgroup string
		left        bool
	}{
		"in its scope":        {withVCPU, inScopeOf(id), true},
		"in another VM's":     {withVCPU, inScopeOf(id + "2"), false},
		"in none, by its log": {withVCPU + "," + withLog, inNoScope, true},
		"nothing says whose":  {withVCPU, inNoScope, true},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVMLike(t, id, false, c.how)
			v.slow(t, c.cgroup)
			create := admitCreate(id)
			create.release()
			_, err := runSnapshotStartLifecycle(id, v.jail, nil, nil, func() (string, error) { return "", errors.New("started") })
			if refused := errors.Is(err, errEarlierVMRuns); refused != c.left || (create.verdict == createRefused) != c.left || vmGone(id) == c.left {
				t.Errorf("a start %v, a create %+v, gone=%v", err, create, vmGone(id))
			}
		})
	}
}

// Nothing else of the host waits for it, whatever is asked of another sandbox: a process
// can stay like that for as long as the host is up. Its own delete ends it.
func TestAVMThatCannotBeReadHoldsUpNobodyElse(t *testing.T) {
	for name, run := range map[string]func(t *testing.T, id, jail string) error{
		"a second stop": func(t *testing.T, id, _ string) error {
			if err := pauseAndSave(id, "again"); !errors.Is(err, errAlreadyStopped) {
				return fmt.Errorf("not stopped already: %w", err)
			}
			return nil
		},
		"a restore in place": func(t *testing.T, id, _ string) error {
			_, err := restoreVM(id, "snap_none", 3, false, "", "", "", 0, nil)
			if err == nil || strings.Contains(err.Error(), "may still run") {
				return fmt.Errorf("it waits for a VM: %w", err)
			}
			return nil
		},
		"a stale reap": func(t *testing.T, id, _ string) error { return reapStaleVM(id, reportedVM{}) },
		"a look at what is held": func(t *testing.T, id, jail string) error {
			addPending(id, newHeldVM(id, 0))
			pendingRetryOnce(time.Second)
			if isPendingRecovery(id) {
				dropPending(id)
				return errors.New("still held")
			}
			return nil
		},
		"a delete": func(t *testing.T, id, _ string) error {
			if done, why := deleteAnswer(t, id); !done {
				return errors.New(why)
			}
			return nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			const id = "sbx_untrackedother"
			slow := newUntrackedVMLike(t, "sbx_untrackedslow", false, withVCPU+","+withLog)
			slow.unreadable(t)
			jail := vmJail(t, id)
			apiSock(t, jail, false) // its VM was killed once
			writeStopMeta(t, dataRoot, id, "10.42.1.8")
			if err := run(t, id, jail); err != nil {
				t.Error(err)
			}
			create := admitCreate(id)
			create.release()
			if create.verdict != createProceed || vmMayRun(id) || !vmGone(id) {
				t.Errorf("a create %+v, it may run=%v, gone=%v", create, vmMayRun(id), vmGone(id))
			}
			chReapTimeout = 10 * time.Second
			if done, why := deleteAnswer(t, slow.id); !done || !slow.ended() {
				t.Errorf("its own delete: done=%v, %s; ended=%v", done, why, slow.ended())
			}
		})
	}
}

// Asking about a sandbox that stopped long ago reads its scopes only, as long as
// they are proven to hold every hypervisor.
func TestALongStoppedSandboxCostsNoWalkOfProc(t *testing.T) {
	withPool(t, t.TempDir())
	proc, scopes := chProcRoot, chScopeDir
	chProcRoot, chScopeDir = filepath.Join(t.TempDir(), "none"), t.TempDir()
	chScopeExact.Store(true)
	t.Cleanup(func() { chProcRoot, chScopeDir = proc, scopes; chScopeExact.Store(false) })
	if vmMayRun("sbx_longstopped") {
		t.Fatal("a sandbox without a scope may run")
	}
	chScopeDir = filepath.Join(chScopeDir, "none")
	if !vmMayRun("sbx_longstopped") {
		t.Fatal("neither the scopes nor /proc could be read, and it is said to have ended")
	}
}

// A stop asks for the process too: with its socket's name gone it cannot be
// paused, and it is not stopped already either. One that a kill has failed on
// does not wait for recovery any more.
func TestStopEndsAVMWhoseSocketIsGone(t *testing.T) {
	for name, ending := range map[string]bool{"not known at all": false, "being ended": true} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedstop", ending)
			v.loseSocket(t)
			if ending {
				heal := withDeafKill(t)
				v.failedEnd(t)
				heal()
			}
			if err := pauseAndSave(v.id, "tok"); err != nil {
				t.Fatalf("stop: %v", err)
			}
			v.wantGone(t)
		})
	}
}

// A kill that has not worked yet: none of these may say that the VM has ended.
// The host's next pass ends it.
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
		"stale reap of a tracked one": func(t *testing.T, v untrackedVM) string {
			v.track(t)
			err := reapStaleVM(v.id, beat()[v.id])
			if err == nil {
				t.Fatal("reaped")
			}
			return err.Error()
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackeddeaf", true)
			kept := v.customersDisk(t)
			resetCellS3(t)
			mustMintCellS3(t, v.id, "org_1", untrackedIP)
			heal := withDeafKill(t)
			if why := end(t, v); !strings.Contains(why, "outlived SIGKILL") {
				t.Fatalf("the answer does not say why: %q", why)
			}
			v.wantKept(t)
			heal()
			followToItsEnd(t, v.id)
			v.wantGone(t)
			if isCellSandbox(v.id) {
				t.Fatal("its storage identity outlived the address it was bound to")
			}
			if !kept() {
				t.Fatal("its disk went with a VM that ended late")
			}
		})
	}
}

// snapshottingCH makes a VM's hypervisor take its memory image. then is run after
// it, in the image's folder. The refused commands fail.
func snapshottingCH(t *testing.T, then string, refused ...string) {
	t.Helper()
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "ch-remote"), []byte(`#!/bin/sh
case " `+strings.Join(refused, " ")+` " in *" $3 "*) exit 1;; esac
[ "$3" = snapshot ] || exit 0
cd "${4#file://}" && echo '{}' > config.json && echo ram > memory-ranges && echo '{}' > state.json; `+then+`
`), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
}

// A stop that is given up lets its guest run on, past the memory image it took.
// The next start must not resume that image over the disk written since.
func TestAStopThatIsGivenUpLeavesNoMemoryImage(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedgivenup", false)
	v.track(t)
	stopSnap := filepath.Join(v.jail, "stop-snap")
	// The stop cannot write down which one it is, its last step before the kill.
	snapshottingCH(t, "mkdir "+filepath.Base(snapshotIncarnationPath(stopSnap)))
	if err := pauseAndSave(v.id, "cmd_stop"); err == nil || v.ended() {
		t.Fatalf("not given up (%v)", err)
	}
	if _, err := os.Stat(filepath.Join(stopSnap, "stop-meta.json")); !os.IsNotExist(err) {
		t.Fatalf("its image is still there to resume (%v)", err)
	}
	soon(t, "its clock is set", func() bool { _, ok := v.asked.Load("clock_set"); return ok })
}

// soon waits for something that happens beside the test.
func soon(t *testing.T, what string, is func() bool) {
	t.Helper()
	for end := time.Now().Add(15 * time.Second); !is(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("it never came to it that %s", what)
		}
	}
}

// answeringCH makes the VM's hypervisor answer that it is in this state.
func answeringCH(t *testing.T, v untrackedVM, state string) {
	t.Helper()
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "ch-remote"), []byte(`#!/bin/sh
echo '{"state":"`+state+`","config":{"net":[{"tap":"pt-tap-1","mac":"02:42:00:00:01:07"}],"cpus":{"boot_vcpus":1},"memory":{"size":536870912}}}'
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
}

// waitingCH holds up every answer of a hypervisor: asked waits until one is wanted, and
// answer has them given, by the shell command then.
func waitingCH(t *testing.T, then string) (asked, answer func()) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "ch-remote"), []byte(`#!/bin/sh
touch `+dir+`/asked
while [ ! -e `+dir+`/go ]; do sleep 0.02; done
`+then+`
`), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	return func() {
			t.Helper()
			soon(t, "it is asked", func() bool { return isThere(filepath.Join(dir, "asked")) })
		}, func() {
			if err := os.WriteFile(filepath.Join(dir, "go"), nil, 0o600); err != nil {
				t.Error(err)
			}
		}
}

// A VM whose kill has failed is not a normal one again because its hypervisor
// answers: not to a probe from before the kill, not to a stop, not to anybody.
func TestAVMThatIsBeingEndedIsNotAdopted(t *testing.T) {
	for name, try := range map[string]func(t *testing.T, v untrackedVM){
		"by a probe from before its delete": func(t *testing.T, v untrackedVM) {
			asked, answer := waitingCH(t, "PATH=${PATH#*:}\nexec ch-remote \"$@\"")
			probed := make(chan struct{})
			go func() { pendingRetryOnce(10 * time.Second); close(probed) }()
			asked()
			if done, why := deleteAnswer(t, v.id); done || !strings.Contains(why, "outlived SIGKILL") {
				t.Fatalf("done=%v, %q", done, why)
			}
			answer()
			<-probed
		},
		"by a stop from before its delete": func(t *testing.T, v untrackedVM) {
			asked, answer := waitingCH(t, "PATH=${PATH#*:}\nexec ch-remote \"$@\"")
			stopped := make(chan error, 1)
			go func() { stopped <- pauseAndSave(v.id, "tok") }()
			asked()
			v.failedEnd(t)
			answer()
			if err := <-stopped; err == nil || errors.Is(err, errAlreadyStopped) {
				t.Fatalf("stopped: %v", err)
			}
		},
		"by a stop": func(t *testing.T, v untrackedVM) {
			v.failedEnd(t)
			if err := pauseAndSave(v.id, "tok"); err == nil || errors.Is(err, errAlreadyStopped) {
				t.Fatalf("stopped: %v", err)
			}
		},
		"on demand": func(t *testing.T, v untrackedVM) {
			v.failedEnd(t)
			if _, err := recoverOneFromDisk(v.id); err == nil || adopt(v.id, &vmEntry{}, nil) {
				t.Fatal("adopted")
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedending", true)
			answeringCH(t, v, "Running")
			heal := withDeafKill(t)
			try(t, v)
			if isTracked(v.id) {
				t.Fatal("a normal VM again")
			}
			v.wantKept(t)
			heal()
			followToItsEnd(t, v.id)
			v.wantGone(t)
		})
	}
}

// An answer counts for the VM that was asked only, not for what the sandbox has by now.
func TestAnAnswerIsAboutTheVMThatWasAsked(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedasked", true)
	held, answered := pendingEntry(v.id), &vmEntry{jailDir: v.jail, apiSock: filepath.Join(v.jail, "api.sock"), chState: "Paused"}
	if adopt(v.id, answered, nil) || adopt(v.id, answered, &pendingVM{}) {
		t.Fatal("adopted on another one's answer")
	}
	v.track(t)
	if adopt(v.id, answered, held) {
		t.Fatal("adopted a second time")
	}
	writeStopMeta(t, dataRoot, v.id, untrackedIP)
	if err := os.Chtimes(filepath.Join(v.jail, "stop-snap", "stop-meta.json"), time.Time{}, time.Now().Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if ghost, err := killIfGhost(v.id, answered, held); !ghost || !errors.Is(err, errVMMovedOn) || v.ended() {
		t.Fatalf("the leftover of a stop: %v, %v, ended=%v", ghost, err, v.ended())
	}
}

// The leftover of a stop is a hypervisor that was paused and saved, and not ended. Nothing runs
// in it any more, so a stop or a detach that meets it ends it, as the retry loop would. Until it
// has ended neither is done.
func TestTheLeftoverOfAStopIsEndedByWhoeverMeetsIt(t *testing.T) {
	for name, meets := range map[string]func(v untrackedVM) (done bool){
		"a stop": func(v untrackedVM) bool { return errors.Is(pauseAndSave(v.id, "tok"), errAlreadyStopped) },
		"a detach": func(v untrackedVM) bool {
			_, why, _ := handleVolCommand(context.Background(), hostCommand{ID: "cmd_leftover", Op: "volume.unmount",
				Payload: json.RawMessage(`{"sandboxId":"` + v.id + `","mountId":"vm_` + v.id + `"}`)})
			return why == "" && strings.HasSuffix(strings.Join(v.calls(), ","), "close")
		},
	} {
		leftover := func(t *testing.T) untrackedVM {
			v := newUntrackedVM(t, "sbx_untrackedleftover", true)
			forgetAttachState("vm_" + v.id)
			t.Cleanup(func() { forgetAttachState("vm_" + v.id) })
			answeringCH(t, v, "Paused")
			launched := time.Now().Add(-time.Hour) // its stop-meta is newer
			if err := os.Chtimes(filepath.Join(v.jail, "api.sock"), launched, launched); err != nil {
				t.Fatal(err)
			}
			return v
		}
		t.Run(name, func(t *testing.T) {
			v := leftover(t)
			if !meets(v) {
				t.Fatal("not done")
			}
			v.wantGone(t)
		})
		t.Run(name+", and it does not end at once", func(t *testing.T) {
			v := leftover(t)
			heal := withDeafKill(t)
			if meets(v) {
				t.Fatal("done, and it may still run")
			}
			v.wantKept(t)
			heal()
			followToItsEnd(t, v.id)
			if v.wantGone(t); !meets(v) {
				t.Fatal("not done once it has ended")
			}
		})
	}
}

// No VM starts beside an earlier one of the same sandbox that may still run, and
// no volume is opened for it.
func TestNoVMStartsBesideOneThatIsBeingEnded(t *testing.T) {
	for name, start := range map[string]func(t *testing.T, v untrackedVM) string{
		"start": func(t *testing.T, v untrackedVM) string {
			_, err := runSnapshotStartLifecycle(v.id, v.jail, nil, nil, func() (string, error) { return "", errors.New("started") })
			return err.Error()
		},
		"next attempt of a create": func(t *testing.T, v untrackedVM) string {
			_, err := startVM(v.id, 1, 512, 0, 1, "/none", "/none", 3, nil)
			return err.Error()
		},
		"launch": func(t *testing.T, v untrackedVM) string {
			_, err := startCH(v.id, 1, 512, nil, nil)
			return err.Error()
		},
		"resize": func(t *testing.T, v untrackedVM) string {
			if err := os.WriteFile(filepath.Join(v.jail, "rootfs.ext4"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			setVoldClient(t, nil) // an open would say so
			_, _, why := answer(t, v.id, "sandbox.resize_boot", `,"cpu":1,"ramMb":512,"volMounts":[{"mountId":"vm_next","mountPath":"/data"}]`)
			return why
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedbeside", true)
			heal := withDeafKill(t)
			v.failedEnd(t)
			heal()
			soon(t, "it has ended", v.ended) // only the agent's own book tells
			if why := start(t, v); !strings.Contains(why, errEarlierVMRuns.Error()) || len(v.calls()) != 0 {
				t.Fatalf("%q, volume calls %v", why, v.calls())
			}
		})
	}
}

// restoreFromABackup answers for one that never comes to a boot: the volume it names does
// not open here.
func restoreFromABackup(t *testing.T, id string) (done bool, state any, errorMessage string) {
	t.Helper()
	if !haveTool(t, "zstd") || !haveTool(t, "tar") {
		t.Skip("needs tar + zstd")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, id+".rootfs.ext4"), []byte("a disk"), 0o600); err != nil {
		t.Fatal(err)
	}
	backup, err := exec.Command("tar", "-I", "zstd", "-cf", "-", "-C", dir, id+".rootfs.ext4").Output()
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		w.Header().Set("ETag", `"backup"`)
		w.Header().Set("Content-Length", strconv.Itoa(len(backup)))
		if r.Method != http.MethodHead {
			_, _ = w.Write(backup)
		}
	}))
	t.Cleanup(srv.Close)
	client, err := s3.New(s3.Config{Endpoint: strings.TrimPrefix(srv.URL, "http://"), Region: "fr-par", Bucket: "platinum-test", AccessKey: "AK", SecretKey: "SK"})
	if err != nil {
		t.Fatal(err)
	}
	store, check := s3Client, guestFSRunHook
	s3Client, guestFSRunHook = client, func(guestFSTool) ([]byte, error) { return nil, nil }
	t.Cleanup(func() { s3Client, guestFSRunHook = store, check })
	return answer(t, id, "sandbox.restore_from_backup", `,"s3Key":"backup","kernelPath":"/dev/null","volMounts":[{"mountId":"vm_next","mountPath":"/data"}]`)
}

// One process that nothing places makes the delete of every sandbox wait whose VM it
// might be. One alert says so.
func TestAProcessThatCannotBeReadIsOneAlert(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedalert", false)
	v.track(t)
	v.unreadable(t)
	alerts := initWithCapture(t)
	for _, id := range []string{"sbx_untrackedwait1", "sbx_untrackedwait2"} {
		sweepTestJail(t, id)
		if done, _ := deleteAnswer(t, id); done {
			t.Fatal("deleted, though nothing proves that its VM has ended")
		}
	}
	if len(alerts.events) != 1 {
		t.Fatalf("%d alerts", len(alerts.events))
	}
}

// A hypervisor that was killed and is stuck in its exit runs no guest any more: its
// sandbox is deleted. One whose main thread alone has left goes on (procread.go): a
// vCPU of it can still write, and serve.
func TestDeleteOfAVMWhoseMainThreadHasLeft(t *testing.T) {
	for name, c := range map[string]struct {
		how  string
		done bool
	}{
		"and no vCPU is left": {mainGone, true},
		"and a vCPU runs on":  {mainGone + "," + withVCPU, false},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVMLike(t, "sbx_trackedexit", false, c.how)
			track(t, v.id, &vmEntry{cmd: v.cmd, jailDir: v.jail, apiSock: filepath.Join(v.jail, "api.sock"), ip: untrackedIP})
			heal := withDeafKill(t)
			if done, why := deleteAnswer(t, v.id); done != c.done {
				t.Fatalf("done=%v, %s", done, why)
			}
			if !c.done {
				v.wantKept(t)
			}
			heal()
			followToItsEnd(t, v.id)
			v.wantGone(t)
		})
	}
}

// The volumes of one that would not end stay open under it, and are closed once: a later
// close would be that of the next VM on them. They do not wait for its last write to its
// root disk, which they have nothing to do with.
func TestTheVolumesOfAVMThatEndsLateAreClosedOnce(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedonce", true)
	landed, heal := lockRootDisk(t, v.jail), withDeafKill(t)
	if done, _ := deleteAnswer(t, v.id); done {
		t.Fatal("deleted while it runs")
	}
	followNow(v.id)
	closeLeft()
	v.wantKept(t)
	heal()
	soon(t, "it is over", func() bool { followNow(v.id); return !vmMayRun(v.id) })
	closeLeft()
	if got := strings.Join(v.calls(), ","); !strings.HasSuffix(got, "close") || !vmEnding(v.id) {
		t.Fatalf("volume calls %q, its end still followed=%v", got, vmEnding(v.id))
	}
	landed()
	followToItsEnd(t, v.id)
	closeLeft()
	v.wantEnded(t)
	if got := strings.Join(v.calls(), ","); strings.Count(got, "close") != 1 {
		t.Fatalf("volume calls %q", got)
	}
}

// Once the control plane has asked for the last time, the sandbox is gone for its
// owner and nobody names the VM again. The host ends it at its next pass, and
// gives back what it ran on only then.
func TestAVMThatOutlivesItsLastDeleteIsEndedByTheHost(t *testing.T) {
	for _, known := range []string{"held for recovery", "tracked", "not known at all"} {
		t.Run(known, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedlast", known == "held for recovery")
			if known == "tracked" {
				v.track(t)
			}
			alerts, heal := initWithCapture(t), withDeafKill(t)
			for try := 1; try <= 2; try++ {
				if done, why := deleteAnswer(t, v.id); done || !strings.Contains(why, "outlived SIGKILL") {
					t.Fatalf("try %d: done=%v, %q", try, done, why)
				}
			}
			followNow(v.id)
			closeLeft()
			v.wantKept(t)
			if _, told := beat()[v.id]; told {
				t.Fatal("the control plane still hears of a VM that is being ended")
			}
			if len(alerts.events) > 1 {
				t.Fatalf("%d alerts about one VM", len(alerts.events))
			}
			heal()
			followToItsEnd(t, v.id)
			closeLeft()
			v.wantEnded(t)
		})
	}
}

// That end keeps the sandbox's files, as nobody says any more that it is deleted. They are
// taken by the reapers of the heartbeat: this host reports what it still has of it, and
// the control plane names what no sandbox needs.
func TestWhatIsLeftOfADeferredDeleteIsReaped(t *testing.T) {
	const id = "sbx_UNTRACKEDLEFT" // as the control plane writes one: the reapers take no other
	v := newUntrackedVM(t, id, true)
	room := scratchHeadroomErr
	scratchHeadroomErr = func(int64, string) error { return nil }
	t.Cleanup(func() { scratchHeadroomErr = room })
	if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 1}); err != nil {
		t.Fatal(err)
	}
	if err := writeBurstRecord(id, 1, 2); err != nil {
		t.Fatal(err)
	}
	reported := func() (jail, scratch bool) {
		_, inMap := ownedSandboxSnapshot()
		files, _ := scratchReport()
		return slices.Contains(jailDirsNotInVMs(inMap), id),
			slices.ContainsFunc(files, func(f scratchFileReport) bool { return f.SandboxID == id })
	}
	heal := withDeafKill(t)
	for range 2 {
		if done, _ := deleteAnswer(t, id); done {
			t.Fatal("deleted while it runs")
		}
	}
	if moved, err := trashJailDir(id); moved || err == nil {
		t.Fatal("its files were taken while it runs")
	}
	heal()
	followToItsEnd(t, id)
	closeLeft()
	v.wantEnded(t)
	if jail, scratch := reported(); !jail || !scratch || !isReserved(untrackedIP) {
		t.Fatalf("reported: its jail=%v, its scratch disk=%v; its address held for it=%v", jail, scratch, isReserved(untrackedIP))
	}

	if _, err := trashJailDir(id); err != nil { // as the heartbeat does with what it is answered
		t.Fatal(err)
	}
	releaseStoppedIPHold(id)
	scratchApplyDrops([]string{id})
	if jail, scratch := reported(); jail || scratch || isReserved(untrackedIP) || isThere(burstRecordPath(id)) {
		t.Errorf("left: its jail=%v, its scratch disk=%v, its address=%v, its burst record=%v", jail, scratch, isReserved(untrackedIP), isThere(burstRecordPath(id)))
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

// That stop goes by the sandbox alone, and takes seconds before its kill. A VM that is
// started meanwhile, after the one it was about has crashed, would be ended by it, and its
// volumes closed: it waits until the stop is over.
func TestAStopOfARootVolumeKeepsTheNextVMOut(t *testing.T) {
	v := newUntrackedVM(t, "sbx_rootnext", false)
	v.track(t)
	handlerTestCP(t)
	syncing, synced := make(chan struct{}), make(chan struct{})
	prev := normalStopSync
	normalStopSync = func(string, time.Duration) (any, error) { close(syncing); <-synced; return nil, nil }
	t.Cleanup(func() { normalStopSync = prev })
	stopped, create := make(chan error, 1), make(chan createAdmission, 1)
	go func() { stopped <- stopRootVolume(v.id) }()
	<-syncing
	v.endByItself(t)
	vmsMu.Lock()
	untrackVM(v.id)
	vmsMu.Unlock()
	go func() { create <- admitCreate(v.id) }()
	var next *exec.Cmd
	select {
	case admitted := <-create:
		next = startFakeCH(t, v.jail, withVCPU)
		track(t, v.id, &vmEntry{cmd: next, jailDir: v.jail})
		create <- admitted
	case <-time.After(300 * time.Millisecond):
	}
	close(synced)
	if err := <-stopped; err != nil {
		t.Error(err)
	}
	if next != nil {
		t.Errorf("a VM was started during the stop, and is ended by it=%v", processGone(next.Process.Pid))
	}
	admitted := <-create
	admitted.release()
	if admitted.verdict != createProceed {
		t.Errorf("a create after it: %+v", admitted)
	}
}

func TestRestoreInPlaceEndsAVMThatIsNotTracked(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedrestore", true)
	if _, err := restoreVM(v.id, "snap_none", 3, false, "", "", "", 0, nil); err == nil {
		t.Fatal("restored a snapshot that does not exist")
	}
	if !v.ended() || v.known() {
		t.Fatalf("ended=%v on the books=%v: a second VM would start beside it", v.ended(), v.known())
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

// apiSock puts a socket into a jail as a hypervisor leaves it: with a listener, or
// without one once it was killed.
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

// The agent starts while a hypervisor is slow: neither its argv nor its API answers. Rig
// 2026-12-29: that VM was taken for gone. Its volumes were closed under it, a start put a
// second VM on the same disk, and a delete said "done" while the first one ran on.
//
// It is held, and keeps its socket, its volumes and its address. A sandbox that is really
// stopped is not held: it could not be started then.
func TestAVMThatIsSlowAtTheAgentsStartIsHeld(t *testing.T) {
	const id, stoppedID = "sbx_slow", "sbx_stopped"
	for name, c := range map[string]struct {
		how, cgroup string
		own         bool // something says whose VM it is
	}{
		"in its scope":        {withVCPU, inScopeOf(id), true},
		"in none, by its log": {withVCPU + "," + withLog, inNoScope, true},
		"nothing says whose":  {withVCPU, inNoScope, false},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVMLike(t, id, false, c.how)
			releaseIP(1<<8 | 7) // this agent has looked at no hypervisor yet
			v.slow(t, c.cgroup)
			asked, answer := waitingCH(t, "exit 1")
			apiSock(t, v.jail, true)
			stopped := sweepTestJail(t, stoppedID)
			t.Cleanup(func() { dropPending(stoppedID) })
			apiSock(t, stopped, false)
			writeStopMeta(t, dataRoot, stoppedID, untrackedIP) // the address went to the other one since
			alerts := initWithCapture(t)

			recovered := make(chan struct{})
			go func() { recoverRunningVMs(); close(recovered) }()
			asked()
			if !isPendingRecovery(id) {
				t.Error("it is not held while it is asked")
			}
			answer()
			<-recovered
			volReconcileStartup(nil)
			closeLeft()

			if !isPendingRecovery(id) {
				t.Error("it is not held")
			}
			if !isThere(filepath.Join(v.jail, "api.sock")) {
				t.Error("its socket is gone")
			}
			if got := v.calls(); len(got) != 0 {
				t.Errorf("volume calls %q under a VM that may still write", got)
			}
			if c.own { // a look that is not sure holds every socket
				if isPendingRecovery(stoppedID) || isThere(filepath.Join(stopped, "api.sock")) {
					t.Errorf("the stopped sandbox is held=%v, its socket is there=%v", isPendingRecovery(stoppedID), isThere(filepath.Join(stopped, "api.sock")))
				}
			}
			// Whose VM it is tells its address too. Where nothing does, an alert says so.
			taken := precheckResumeIP(stoppedID, untrackedIP) != nil
			told := slices.ContainsFunc(alerts.events, func(e *sentry.Event) bool { return e.Tags["where"] == "ip-reserve-unresolved" })
			if c.own && !taken || c.own == told {
				t.Errorf("its address kept from the stopped sandbox=%v, an alert about it=%v", taken, told)
			}
			if err := pauseAndSave(id, "tok"); err == nil || errors.Is(err, errAlreadyStopped) {
				t.Errorf("a stop, while it does not answer: %v", err)
			}
		})
	}
}

// The address of a VM whose main thread has left goes back once no vCPU of it is left.
func TestAHalfGoneVMKeepsItsAddress(t *testing.T) {
	for how, kept := range map[string]bool{withVCPU + "," + mainGone: true, mainGone: false} {
		t.Run(how, func(t *testing.T) {
			v := newUntrackedVMLike(t, "sbx_halfgone", false, how)
			onlyThese(t, map[int]string{v.pid: inScopeOf(v.id)})
			releaseIP(1<<8 | 7) // this agent has looked at no hypervisor yet
			reserveIPsFromLiveCH()
			if got := isReserved(untrackedIP); got != kept {
				t.Errorf("its address is reserved=%v, want %v", got, kept)
			}
		})
	}
}

// The volumes that an agent finds open are closed once their VM cannot run any more, and
// not before: its process may hang, or be slow to say whose it is.
func TestVolumesOfAVMThatIsOverAreClosed(t *testing.T) {
	killed := func(t *testing.T, v untrackedVM) {
		withDeafKill(t)
		_ = endVM(v.id, true, "test", nil)
	}
	for name, c := range map[string]struct {
		how    string
		since  func(t *testing.T, v untrackedVM)
		closed bool
	}{
		"it has ended":               {withVCPU, func(t *testing.T, v untrackedVM) { v.endByItself(t) }, true},
		"killed, and hangs":          {"", killed, true},
		"killed, and may still run":  {withVCPU, killed, false},
		"nothing tells whose one is": {withVCPU, func(t *testing.T, v untrackedVM) { v.slow(t, inNoScope) }, false},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVMLike(t, "sbx_leftopen", false, c.how)
			c.since(t, v)
			closeLeft()
			got, r := strings.Join(v.calls(), ","), v.reports()["vm_"+v.id]
			if c.closed && (got != "commit without a freeze,close" || r.State != "unmounted") {
				t.Errorf("volume calls %q, reported %+v; want its last writes committed, and it closed", got, r)
			}
			if !c.closed && strings.Contains(got, "close") {
				t.Errorf("volume calls %q under a VM that may still write", got)
			}
		})
	}
}

// One whose API answers is a normal VM again, and its end is noticed and reported. That
// nothing finds its process is no end.
func TestASlowVMThatAnswersIsWatched(t *testing.T) {
	const id = "sbx_slowanswers"
	for name, found := range map[string]func(){
		"at the agent's start": recoverRunningVMs,
		"later":                func() { pendingRetryOnce(time.Second) },
	} {
		for where, cgroup := range map[string]string{"in its scope": inScopeOf(id), "in no VM's scope": inNoScope} {
			t.Run(name+", "+where, func(t *testing.T) {
				every := endingEvery
				endingEvery = 20 * time.Millisecond
				t.Cleanup(func() { endingEvery = every })
				reported := make(chan struct{}, 1)
				cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if b, _ := io.ReadAll(r.Body); strings.Contains(string(b), `"state":"failed-start"`) {
						reported <- struct{}{}
					}
					w.WriteHeader(http.StatusServiceUnavailable)
				}))
				t.Cleanup(cp.Close)
				withControlPlane(t, cp.URL, "")
				v := newUntrackedVM(t, id, name == "later")
				answers := v.slow(t, cgroup)
				answeringCH(t, v, "Running")
				found()
				time.Sleep(100 * time.Millisecond) // a few looks
				if !isTracked(id) || isPendingRecovery(id) {
					t.Fatalf("tracked=%v held=%v", isTracked(id), isPendingRecovery(id))
				}
				answers()
				v.endByItself(t)
				select {
				case <-reported:
				case <-time.After(15 * time.Second):
					t.Fatal("its end is not reported")
				}
				if isTracked(id) || len(v.reports()) == 0 {
					t.Errorf("on the books=%v, its volume reported=%v", isTracked(id), v.reports())
				}
			})
		}
	}
}

// One that dies while it is held gives back what it had, also while its process has still
// to leave.
func TestAHeldVMThatDiesIsGivenBack(t *testing.T) {
	for name, how := range map[string]string{"gone": withVCPU, "leaving": mainGone} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVMLike(t, "sbx_untrackeddied", true, how)
			onlyThese(t, map[int]string{v.pid: inScopeOf(v.id)})
			if how != mainGone {
				v.endByItself(t)
			}
			pendingRetryOnce(time.Second)
			v.wantGone(t)
		})
	}
}
