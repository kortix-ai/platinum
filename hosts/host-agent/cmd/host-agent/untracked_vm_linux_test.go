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
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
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
	guestLog(t, id, nil) // its guest answers, in a dataRoot of its own
	withPool(t, dataRoot)
	v := untrackedVM{id: id, jail: sweepTestJail(t, id), aliveAtCommit: new(bool)}
	if err := os.WriteFile(filepath.Join(v.jail, "api.sock"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	writeStopMeta(t, dataRoot, id, untrackedIP) // it was resumed here once
	v.pid = startJailCH(t, v.jail, untrackedIP)
	ipMu.Lock() // the look at the running hypervisors at the agent's start
	usedIPs[1<<8|7] = true
	liveHeldIP[1<<8|7] = struct{}{}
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

// track makes it a VM of this agent, as recovery rebuilds one: its process is no
// child of ours.
func (v untrackedVM) track(t *testing.T) {
	t.Helper()
	dropPending(v.id)
	track(t, v.id, &vmEntry{jailDir: v.jail, apiSock: filepath.Join(v.jail, "api.sock"), ip: untrackedIP, cpu: 1, ramMb: 512})
}

// ended: the process is gone, or a zombie of this test.
func (v untrackedVM) ended() bool { return decoyKilledByOthers(v.pid) }

// wantGone: the VM has ended and gave back what it ran on.
func (v untrackedVM) wantGone(t *testing.T) {
	t.Helper()
	if !v.ended() || isPendingRecovery(v.id) || isReserved(untrackedIP) {
		t.Fatalf("ended=%v held=%v address reserved=%v", v.ended(), isPendingRecovery(v.id), isReserved(untrackedIP))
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
	v.wantHeld(t)
}

func (v untrackedVM) wantHeld(t *testing.T) {
	t.Helper()
	if _, err := os.Stat(filepath.Join(v.jail, "stop-snap", "stop-meta.json")); err != nil {
		t.Fatalf("its files were removed: %v", err)
	}
	if !isPendingRecovery(v.id) || !isReserved(untrackedIP) {
		t.Fatalf("held=%v address reserved=%v; want both", isPendingRecovery(v.id), isReserved(untrackedIP))
	}
}

// wantAsleep: the VM has ended, and its address waits for its next start.
func (v untrackedVM) wantAsleep(t *testing.T) {
	t.Helper()
	ipMu.Lock()
	_, mine := stoppedIPOwner[1<<8|7][v.id]
	ipMu.Unlock()
	if !v.ended() || isPendingRecovery(v.id) || !mine || !isReserved(untrackedIP) {
		t.Fatalf("ended=%v held=%v address reserved=%v, for it=%v", v.ended(), isPendingRecovery(v.id), isReserved(untrackedIP), mine)
	}
}

// unlisted makes the volume daemon fail to list its mounts. Its files are there.
func (v untrackedVM) unlisted(t *testing.T, mountPath string) {
	t.Helper()
	dir := filepath.Join(volDataDir(), "mounts", "vm_"+v.id, "1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "state.json"),
		[]byte(`{"mountId":"vm_`+v.id+`","generation":1,"sandboxId":"`+v.id+`","mountPath":"`+mountPath+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	voldLists.Store(func() bool { return false })
}

// quickDeafKill is withDeafKill without the wait for the kill to take effect.
func quickDeafKill(t *testing.T) {
	t.Helper()
	withDeafKill(t)
	prev := chKillVerifyTimeout
	chKillVerifyTimeout = 200 * time.Millisecond
	t.Cleanup(func() { chKillVerifyTimeout = prev })
}

// answer runs one command for the sandbox: whether it is done, the state it
// reports, and its result or why it failed.
func answer(t *testing.T, id, op, more string) (done bool, state any, result map[string]any, errorMessage string) {
	t.Helper()
	completions := handlerTestCP(t)
	runHandlerWithin(t, 30*time.Second, hostCommand{ID: "cmd_" + id, SandboxID: &id, Op: op,
		Payload: json.RawMessage(`{"sandboxId":"` + id + `"` + more + `}`)})
	answers := 0
	for _, c := range completions() {
		if c["commandId"] == nil {
			continue // a report of its own, sent on the way
		}
		answers++
		update, _ := c["sandboxStateUpdate"].(map[string]any)
		done, state = c["status"] == "done", update["state"]
		result, _ = c["result"].(map[string]any)
		errorMessage, _ = c["errorMessage"].(string)
	}
	if answers != 1 {
		t.Fatalf("%d answers", answers)
	}
	return done, state, result, errorMessage
}

func deleteAnswer(t *testing.T, id string) (done bool, errorMessage string) {
	t.Helper()
	done, state, _, errorMessage := answer(t, id, "sandbox.delete", "")
	if done != (state == "deleted") {
		t.Fatalf("done=%v, state %v, %q", done, state, errorMessage)
	}
	if !done && !isDeferredNotFailed("sandbox.delete", errorMessage) {
		t.Fatalf("%q counts as a failure and raises an alert", errorMessage)
	}
	return done, errorMessage
}

// failedStop is why a stop did not work: the sandbox still runs, and how this
// one went is not told of the next.
func failedStop(t *testing.T, v untrackedVM, how string) string {
	t.Helper()
	v.track(t)
	done, state, _, why := answer(t, v.id, "sandbox.stop", how)
	if done || state != "running" {
		t.Fatalf("done=%v, state %v, %q", done, state, why)
	}
	if o := takeStopOutcome(v.id); o.path != stopPathNormal {
		t.Fatalf("the next stop is reported as %q", o.path)
	}
	return why
}

// refusingCH makes the VM's hypervisor refuse these calls.
func refusingCH(t *testing.T, v untrackedVM, calls string) {
	t.Helper()
	releaseCellS3Identity(v.id) // a cell is stopped without asking its hypervisor
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "ch-remote"), []byte("#!/bin/sh\ncase \"$3\" in "+calls+") exit 1;; esac\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
}

// failedRestoreFromABackup is why one did not work. The volume it names does not
// open here, so that it never comes to a boot.
func failedRestoreFromABackup(t *testing.T, v untrackedVM) string {
	t.Helper()
	if !haveTool(t, "zstd") || !haveTool(t, "tar") {
		t.Skip("needs tar + zstd")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, v.id+".rootfs.ext4"), []byte("a disk"), 0o600); err != nil {
		t.Fatal(err)
	}
	backup, err := exec.Command("tar", "-I", "zstd", "-cf", "-", "-C", dir, v.id+".rootfs.ext4").Output()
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
	done, state, _, why := answer(t, v.id, "sandbox.restore_from_backup", `,"s3Key":"backup","kernelPath":"/dev/null","volMounts":[{"mountId":"vm_next","mountPath":"/data"}]`)
	if done || state != "failed-start" {
		t.Fatalf("done=%v, state %v, %q", done, state, why)
	}
	return why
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

// What a restored VM runs on stands in no file of its jail here: only the held
// entry knows it. It goes back once, the TAP first: a start that is given the
// address brings up a TAP of the same name.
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
			v.heldTooLong()
			v.retryPass(t)
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackednet", true)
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
			if !v.ended() || isPendingRecovery(v.id) {
				t.Fatalf("ended=%v held=%v", v.ended(), isPendingRecovery(v.id))
			}
			if !tapGone || early {
				t.Fatalf("TAP taken down=%v, its address free before=%v", tapGone, early)
			}
			if !givenAway || !isReserved(untrackedIP) {
				t.Fatalf("address given back=%v, still the next sandbox's=%v", givenAway, isReserved(untrackedIP))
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
			vmsMu.Lock()
			now := reportedVMLocked(id)
			vmsMu.Unlock()
			if err := reapStaleVM(id, now); err != nil || isPendingRecovery(id) { // the host's next pass
				t.Fatalf("held=%v: %v", isPendingRecovery(id), err)
			}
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
			t.Cleanup(func() { dropPending(id) })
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
	if isPendingRecovery(v.id) || isReserved(untrackedIP) {
		t.Fatalf("held=%v address reserved=%v", isPendingRecovery(v.id), isReserved(untrackedIP))
	}
	if got := strings.Join(v.calls(), ","); !strings.HasPrefix(got, "commit without a freeze,") {
		t.Fatalf("volume calls %q", got)
	}
}

// unreadable makes the VM's process one whose argv cannot be read, until readable
// is called.
func (v untrackedVM) unreadable(t *testing.T) (readable func()) {
	t.Helper()
	prev, wait := procReadFile, chKillVerifyTimeout
	procReadFile = func(path string) ([]byte, error) {
		if strings.HasPrefix(path, "/proc/"+strconv.Itoa(v.pid)+"/") {
			return nil, errors.New("denied")
		}
		return prev(path)
	}
	chKillVerifyTimeout = 200 * time.Millisecond
	readable = func() { procReadFile, chKillVerifyTimeout = prev, wait }
	t.Cleanup(readable)
	return readable
}

// slow makes its process one that does not tell its argv. It sits in cgroup, and
// is the only process of this host.
func (v untrackedVM) slow(t *testing.T, cgroup string) {
	t.Helper()
	pid, prev := strconv.Itoa(v.pid), chProcRoot
	withWedgedPID(t, pid)
	chProcRoot = t.TempDir()
	t.Cleanup(func() { chProcRoot = prev })
	if err := os.MkdirAll(filepath.Join(chProcRoot, pid, "cmdline"), 0o755); err != nil { // no file: reading it fails
		t.Fatal(err)
	}
	for file, content := range map[string]string{"comm": "cloud-hyperviso", "cgroup": cgroup} {
		if err := os.WriteFile(filepath.Join(chProcRoot, pid, file), []byte(content+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// heldTooLong: the retry loop gives up on it at its next look.
func (v untrackedVM) heldTooLong() {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	pendingVMs[v.id].firstSeen = time.Now().Add(-recovery.PendingMaxHeld)
}

// endByItself is what its guest's shutdown or the kernel does to the hypervisor.
func (v untrackedVM) endByItself(t *testing.T) {
	t.Helper()
	_ = syscall.Kill(v.pid, syscall.SIGKILL)
	for end := time.Now().Add(5 * time.Second); !v.ended() && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
	}
	stubPing(t, false)
}

// retryPass is one pass of the retry loop, with the reaps it starts.
func (v untrackedVM) retryPass(t *testing.T) {
	t.Helper()
	pendingRetryOnce(time.Second)
	waitReaped(t, v.id)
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
			v.retryPass(t)
			v.wantEnded(t)
		})
	}
}

// A process whose argv did not answer once has not ended.
func TestAHeldVMWhoseArgvDoesNotAnswerIsKept(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedpassed", true)
	pid := strconv.Itoa(v.pid)
	wedgedPIDs.Store(pid, time.Now())
	t.Cleanup(func() { wedgedPIDs.Delete(pid) })
	v.retryPass(t)
	v.wantKept(t)
}

// Its scope names the sandbox of a process whose argv cannot be read. In no
// VM's scope, nothing tells.
func TestAnUnreadableHypervisorIsKnownByItsScope(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedscope", false)
	for cgroup, want := range map[string][2]bool{
		"0::/pt.slice/pt-vms.slice/pt-vm-sbx_untrackedscope-17.scope":  {true, true},
		"0::/pt.slice/pt-vms.slice/pt-vm-sbx_untrackedscope2-17.scope": {false, true},
		"0::/system.slice/platinum-host-agent.service":                 {false, false},
	} {
		v.slow(t, cgroup)
		if pids, known := liveCHPidsForJail(v.jail); (len(pids) == 1) != want[0] || known != want[1] {
			t.Errorf("%s: pids %v known=%v, want %v", cgroup, pids, known, want)
		}
		// A create wants proof that one runs: a process that nothing places must
		// not keep every sandbox from starting.
		create := admitCreate(v.id)
		create.release()
		if (create.verdict == createRefused) != want[0] {
			t.Errorf("%s: create %+v", cgroup, create)
		}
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

// The kill is for the hypervisor of this jail and no other: not one whose path
// only begins the same, and not whoever has the number by now.
func TestTheKillHitsOnlyItsOwnHypervisor(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedown", true)
	prev, killed := killPid, 0
	killPid = func(*os.Process) error { killed++; return nil }
	t.Cleanup(func() { killPid = prev })
	other := v.jail[:len(v.jail)-1]
	if survivors, alive := killCHForJailVerified(other); len(survivors) != 0 || alive != nil || killed != 0 {
		t.Fatalf("survivors %v, %v; %d of another sandbox killed", survivors, alive, killed)
	}
	if killJailCH(v.pid, other); killed != 0 {
		t.Fatal("killed by its number alone")
	}
	if killJailCH(v.pid, v.jail); killed != 1 {
		t.Fatal("not killed")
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
				endLater(v.id, dropPending(v.id))
			}
			marked := false // a start that comes right after the close must not resume the image from before
			v.calls = recordingVold(t, v.id, "vm_"+v.id, func() {
				_, err := os.Stat(snapshotIncarnationPath(filepath.Join(v.jail, "stop-snap")))
				marked = err == nil
			})
			if err := pauseAndSave(v.id, "tok"); err != nil {
				t.Fatalf("stop: %v", err)
			}
			v.wantGone(t)
			if got := strings.Join(v.calls(), ","); got != "commit without a freeze,close" || !marked {
				t.Fatalf("volume calls %q, the image marked before them: %v", got, marked)
			}
		})
	}
}

// leftover makes its hypervisor answer as one that an earlier stop has paused
// and saved, and did not end.
func (v untrackedVM) leftover(t *testing.T) {
	t.Helper()
	answeringCH(t, v, "Paused")
	launched := time.Now().Add(-time.Hour) // its stop-meta is newer
	if err := os.Chtimes(filepath.Join(v.jail, "api.sock"), launched, launched); err != nil {
		t.Fatal(err)
	}
}

func TestStopEndsTheLeftoverOfAnEarlierOne(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedleftover", true)
	v.leftover(t)
	if err := pauseAndSave(v.id, "tok"); !errors.Is(err, errAlreadyStopped) {
		t.Fatalf("stop: %v", err)
	}
	v.wantGone(t)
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
		"restore from a backup": failedRestoreFromABackup,
		"stop without a memory image": func(t *testing.T, v untrackedVM) string {
			return failedStop(t, v, `,"discardMemory":true`)
		},
		"stop of a guest that does not answer": func(t *testing.T, v untrackedVM) string {
			return failedStop(t, v, `,"guestHung":true`)
		},
		"stop of a VM that does not pause": func(t *testing.T, v untrackedVM) string {
			refusingCH(t, v, "pause")
			return failedStop(t, v, "")
		},
		"stop of a VM that gives no memory image and does not resume": func(t *testing.T, v untrackedVM) string {
			refusingCH(t, v, "snapshot|resume")
			return failedStop(t, v, "")
		},
		"stop of a VM whose memory image cannot be used and that does not resume": func(t *testing.T, v untrackedVM) string {
			refusingCH(t, v, "resume")
			return failedStop(t, v, "")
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
			resetCellS3(t)
			mustMintCellS3(t, v.id, "org_1", untrackedIP)
			kill := killPid
			quickDeafKill(t)
			why := end(t, v)
			if v.ended() {
				t.Skip("another process killed the decoy")
			}
			if !strings.Contains(why, "survived SIGKILL") {
				t.Fatalf("the answer does not say why: %q", why)
			}
			v.wantKept(t)
			killPid = kill
			v.retryPass(t)
			if strings.HasPrefix(name, "stop") && !strings.Contains(name, "root volume") {
				v.wantAsleep(t)
			} else {
				v.wantGone(t)
			}
			if got := v.calls(); got[len(got)-1] != "close" {
				t.Fatalf("volume calls %v; want them closed once the VM has ended", got)
			}
			if isCellSandbox(v.id) {
				t.Fatal("its storage identity outlived the address it was bound to")
			}
		})
	}
}

// snapshottingCH makes the VM's hypervisor take its memory image. then is run
// after it, in the image's folder.
func snapshottingCH(t *testing.T, v untrackedVM, then string) {
	t.Helper()
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "ch-remote"), []byte(`#!/bin/sh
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
	snapshottingCH(t, v, "mkdir "+filepath.Base(snapshotIncarnationPath(stopSnap)))
	if err := pauseAndSave(v.id, "cmd_stop"); err == nil || v.ended() {
		t.Fatalf("not given up (%v)", err)
	}
	if _, err := os.Stat(filepath.Join(stopSnap, "stop-meta.json")); !os.IsNotExist(err) {
		t.Fatalf("its image is still there to resume (%v)", err)
	}
}

// savedStop runs a stop that has its whole memory image and whose kill does not
// work, until the VM is held.
func savedStop(t *testing.T, id string) (v untrackedVM, stopped chan error) {
	t.Helper()
	v = newUntrackedVM(t, id, false)
	v.track(t)
	releaseCellS3Identity(v.id)
	snapshottingCH(t, v, "true")
	quickDeafKill(t)
	stopped = make(chan error, 1)
	go func() { stopped <- pauseAndSave(v.id, "cmd_stop") }()
	for end := time.Now().Add(10 * time.Second); pendingCopy(v.id) == nil || !pendingCopy(v.id).saved; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no kill has failed")
		}
	}
	return v, stopped
}

// wantImage: the next start can resume the memory image of the stop token.
func (v untrackedVM) wantImage(t *testing.T, token string) {
	t.Helper()
	snap := filepath.Join(v.jail, "stop-snap")
	mark, err := readStopSnapMarker(snap)
	if saved, known := stopMemorySaved(v.jail); !saved || !known || err != nil || mark.CaptureToken != token {
		t.Fatalf("memory saved=%v (known: %v), by %q, %v; want it by %q", saved, known, mark.CaptureToken, err, token)
	}
	if _, err := os.Stat(filepath.Join(snap, "memory-ranges")); err != nil {
		t.Fatal(err)
	}
}

// A paused VM that outlives its kill has a write on its way to a disk, most
// likely. The stop closes no volume and is not done before that has ended.
func TestAStopWithAMemoryImageWaitsForTheEndOfItsVM(t *testing.T) {
	v, stopped := savedStop(t, "sbx_untrackedsaved")
	select {
	case err := <-stopped:
		t.Fatalf("over (%v) while the VM may still write", err)
	case <-time.After(500 * time.Millisecond):
	}
	v.wantKept(t)
	_ = syscall.Kill(v.pid, syscall.SIGKILL)
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
	v.wantAsleep(t)
	v.wantImage(t, "cmd_stop")
	if got := v.calls(); got[len(got)-1] != "close" {
		t.Fatalf("volume calls %v", got)
	}
}

// One that outlives the time of the stop as well: the stop fails, and its image
// is there for the next start once the VM has ended, whoever ends it.
func TestAStopWithAMemoryImageWhoseVMOutlivesItsTimeFails(t *testing.T) {
	kill, wait, reserve := killPid, savedKillWait, savedKillReserve
	t.Cleanup(func() { savedKillWait, savedKillReserve = wait, reserve })
	for name, end := range map[string]func(t *testing.T, v untrackedVM) (token string){
		"the host ends it": func(t *testing.T, v untrackedVM) string {
			v.retryPass(t)
			return "cmd_stop"
		},
		"the next stop ends it": func(t *testing.T, v untrackedVM) string {
			if err := pauseAndSave(v.id, "cmd_again"); err != nil {
				t.Fatal(err)
			}
			return "cmd_again"
		},
	} {
		for hold, command := range map[string]bool{"": false, ", in a command's time": true} {
			t.Run(name+hold, func(t *testing.T) {
				savedKillWait, savedKillReserve = 300*time.Millisecond, time.Minute
				commandEnds := func() {}
				if command { // a delete waits behind it: whichever has the least time
					savedKillWait = time.Hour
					stop := holdBootAgainstStaleReap("sbx_untrackedlate", time.Now().Add(savedKillReserve+time.Second))
					del := holdBootAgainstStaleReap("sbx_untrackedlate", time.Now().Add(time.Hour))
					commandEnds = func() { stop(); del() }
				}
				v, stopped := savedStop(t, "sbx_untrackedlate")
				err := <-stopped
				commandEnds()
				if err == nil || errors.Is(err, errAlreadyStopped) || !strings.Contains(err.Error(), "survived SIGKILL") {
					t.Fatalf("stop: %v", err)
				}
				v.wantKept(t)
				killPid = kill
				token := end(t, v)
				v.wantAsleep(t)
				v.wantImage(t, token)
				if done, why := deleteAnswer(t, v.id); !done || isReserved(untrackedIP) {
					t.Fatalf("delete: done=%v %q, its address reserved=%v", done, why, isReserved(untrackedIP))
				}
			})
		}
	}
}

// Whoever ends it last says whether the sandbox comes back to its address: a
// restore in place after a stop that failed boots with a new one.
func TestTheLastOneToEndAVMSettlesItsAddress(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedlast", false)
	v.track(t)
	kill := killPid
	quickDeafKill(t)
	if err := stopVMKeepDisk(v.id); err == nil {
		t.Fatal("the kill worked")
	}
	killPid = kill
	if err := stopVM(v.id); err != nil {
		t.Fatal(err)
	}
	v.wantGone(t)
}

// A stop that waited for another one, whose kill did not work.
func TestAStopBehindOneThatDidNotEndTheVMSaysSo(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedsecond", false)
	v.track(t)
	quickDeafKill(t)
	mu := getSnapUploadLock(v.id)
	mu.Lock()
	first := make(chan error, 1)
	go func() {
		time.Sleep(200 * time.Millisecond) // the second one waits for the lock by now
		first <- stopVMKeepDisk(v.id)
		mu.Unlock()
	}()
	done, state, _, why := answer(t, v.id, "sandbox.stop", "")
	if err := <-first; err == nil {
		t.Fatal("the kill worked")
	}
	if done || state != "running" || !strings.Contains(why, "has not ended the VM") {
		t.Fatalf("done=%v, state %v, %q", done, state, why)
	}
	v.wantKept(t)
}

// A volume daemon that does not list its mounts has not said that there are none.
func TestAVolumeListThatFailsIsNotAnEmptyOne(t *testing.T) {
	for name, asked := range map[string]func(t *testing.T, v untrackedVM) string{
		"restore in place": func(t *testing.T, v untrackedVM) string {
			done, state, _, why := answer(t, v.id, "sandbox.restore", `,"snapshotId":"snap_none"`)
			if done || state != "failed-start" {
				t.Fatalf("done=%v, state %v, %q", done, state, why)
			}
			return why
		},
		"restore from a backup": failedRestoreFromABackup,
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedunlisted", true)
			v.unlisted(t, "/data")
			if why := asked(t, v); !strings.Contains(why, "volumes could not be listed") || v.ended() || len(v.calls()) != 0 {
				t.Fatalf("%q, ended=%v, volume calls %v; want nothing changed", why, v.ended(), v.calls())
			}
		})
	}
	t.Run("delete", func(t *testing.T) {
		v := newUntrackedVM(t, "sbx_untrackedunlisted", true)
		v.unlisted(t, "/data")
		if failed := volFinalCommit(v.id, true); !failed["vm_"+v.id] {
			t.Fatal("a commit that nobody made counts as made")
		}
		if done, why := deleteAnswer(t, v.id); !done || strings.Join(v.calls(), ",") != "close" {
			t.Fatalf("done=%v %q, volume calls %v; want its volume closed", done, why, v.calls())
		}
	})
	t.Run("stop with a memory image", func(t *testing.T) {
		v := newUntrackedVM(t, "sbx_untrackedunlisted", false)
		v.track(t)
		releaseCellS3Identity(v.id)
		snapshottingCH(t, v, "true")
		v.unlisted(t, "/data")
		if err := pauseAndSave(v.id, "cmd_stop"); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(v.jail, "stop-snap", volMetaFile)); err != nil || strings.Join(v.calls(), ",") != "flush,close" {
			t.Fatalf("%v, volume calls %v; want its volume saved, closed and named in the image", err, v.calls())
		}
	})
	t.Run("root volume", func(t *testing.T) {
		v := newUntrackedVM(t, "sbx_untrackedunlisted", false)
		v.unlisted(t, "/")
		if !volHasRootMount(v.id) {
			t.Fatal("it would be stopped as if its disk were a file of this host")
		}
	})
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

// A VM whose kill has failed is not a normal one again because its hypervisor
// answers: not to a probe from before the kill, not to a stop, not to anybody.
func TestAVMThatIsBeingEndedIsNotAdopted(t *testing.T) {
	for name, adopt := range map[string]func(t *testing.T, v untrackedVM){
		"by a probe from before its delete": func(t *testing.T, v untrackedVM) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "ch-remote"), []byte(`#!/bin/sh
touch `+dir+`/asked
while [ ! -e `+dir+`/go ]; do sleep 0.02; done
PATH=${PATH#*:}
exec ch-remote "$@"
`), 0o755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
			probed := make(chan struct{})
			go func() { pendingRetryOnce(10 * time.Second); close(probed) }()
			for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
				if _, err := os.Stat(dir + "/asked"); err == nil {
					break
				}
			}
			if done, why := deleteAnswer(t, v.id); done || !strings.Contains(why, "survived SIGKILL") {
				t.Fatalf("done=%v, %q", done, why)
			}
			if err := os.WriteFile(dir+"/go", nil, 0o600); err != nil {
				t.Fatal(err)
			}
			<-probed
		},
		"by a stop": func(t *testing.T, v untrackedVM) {
			endLater(v.id, dropPending(v.id))
			if err := pauseAndSave(v.id, "tok"); err == nil || errors.Is(err, errAlreadyStopped) {
				t.Fatalf("stopped: %v", err)
			}
		},
		"on demand": func(t *testing.T, v untrackedVM) {
			endLater(v.id, dropPending(v.id))
			if _, err := recoverOneFromDisk(v.id); err == nil || adoptPending(v.id, &vmEntry{}, pendingEntry(v.id)) {
				t.Fatal("adopted")
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedending", true)
			answeringCH(t, v, "Running")
			kill := killPid
			quickDeafKill(t)
			adopt(t, v)
			if v.ended() {
				t.Skip("another process killed the decoy")
			}
			if _, ok := tracked(v.id); ok {
				t.Fatal("a normal VM again")
			}
			v.wantKept(t)
			killPid = kill
			v.retryPass(t)
			v.wantGone(t)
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
		"resize": func(t *testing.T, v untrackedVM) string {
			if err := os.WriteFile(filepath.Join(v.jail, "rootfs.ext4"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			setVoldClient(t, nil) // an open would say so
			completions := handlerTestCP(t)
			runHandlerWithin(t, 30*time.Second, hostCommand{ID: "cmd_resize", SandboxID: &v.id, Op: "sandbox.resize_boot",
				Payload: json.RawMessage(`{"sandboxId":"` + v.id + `","cpu":1,"ramMb":512,"volMounts":[{"mountId":"vm_next","mountPath":"/data"}]}`)})
			why, _ := completions()[0]["errorMessage"].(string)
			return why
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedbeside", true)
			v.unreadable(t) // only the held entry tells
			endLater(v.id, dropPending(v.id))
			if why := start(t, v); !strings.Contains(why, errEarlierVMRuns.Error()) || len(v.calls()) != 0 {
				t.Fatalf("%q, volume calls %v", why, v.calls())
			}
		})
	}
}

// One process that cannot be read makes the delete of every sandbox wait whose VM
// it might be. One alert says so.
func TestAProcessThatCannotBeReadIsOneAlert(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedalert", false)
	v.track(t)
	v.unreadable(t)
	alerts := initWithCapture(t)
	for _, id := range []string{"sbx_untrackedwait1", "sbx_untrackedwait2"} {
		sweepTestJail(t, id)
		t.Cleanup(func() { dropPending(id) })
		if done, _ := deleteAnswer(t, id); done {
			t.Fatal("deleted, though nothing proves that its VM has ended")
		}
	}
	if len(alerts.events) != 1 {
		t.Fatalf("%d alerts", len(alerts.events))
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
			alerts, kill := initWithCapture(t), killPid
			quickDeafKill(t)
			for try := 1; try <= 2; try++ {
				if done, why := deleteAnswer(t, v.id); done || !strings.Contains(why, "survived SIGKILL") {
					t.Fatalf("try %d: done=%v, %q", try, done, why)
				}
			}
			v.retryPass(t)
			if v.ended() {
				t.Skip("another process killed the decoy")
			}
			v.wantKept(t)
			if _, told := beat()[v.id]; told {
				t.Fatal("the control plane still hears of a VM that is being ended")
			}
			if len(alerts.events) > 1 {
				t.Fatalf("%d alerts about one VM", len(alerts.events))
			}
			killPid = kill
			v.retryPass(t)
			v.wantEnded(t)
		})
	}
}

// However a VM ends that the host still holds, nobody else closes its volumes
// before the agent's next start. Until then its sandbox cannot start again with
// a one-writer disk, and its last writes stay on the host (rig 2026-12-29).
func TestAHeldVMThatEndsClosesItsVolumes(t *testing.T) {
	for name, c := range map[string]struct {
		end   func(t *testing.T, v untrackedVM)
		calls string
	}{
		"by itself":                 {func(t *testing.T, v untrackedVM) { v.endByItself(t) }, "commit without a freeze,hold,close"},
		"as the leftover of a stop": {func(t *testing.T, v untrackedVM) { v.leftover(t); stubPing(t, false) }, "commit without a freeze,hold,close"},
		"not answering for too long, though its guest does": {func(_ *testing.T, v untrackedVM) { v.heldTooLong() }, "commit,hold,close"},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedend", true)
			c.end(t, v)
			func() {
				defer lockSnapLifecycle(v.id)() // a command is on the sandbox: the next pass asks again
				v.retryPass(t)
			}()
			if !isPendingRecovery(v.id) || !isReserved(untrackedIP) || len(v.calls()) != 0 {
				t.Fatalf("held=%v address reserved=%v, volume calls %v", isPendingRecovery(v.id), isReserved(untrackedIP), v.calls())
			}
			v.retryPass(t)
			v.wantGone(t)
			if got := strings.Join(v.calls(), ","); got != c.calls {
				t.Fatalf("volume calls %q, want %q", got, c.calls)
			}
		})
	}
}

func TestAStopThatFindsTheLeftoverOfAnEarlierOneClosesItsVolumes(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedghost", true)
	v.leftover(t)
	if err := pauseAndSave(v.id, "tok"); !errors.Is(err, errAlreadyStopped) {
		t.Fatalf("stop: %v", err)
	}
	v.wantGone(t)
	if got := strings.Join(v.calls(), ","); got != "commit without a freeze,close" {
		t.Fatalf("volume calls %q", got)
	}
}

// A start that has the sandbox by then opened the mounts for its own VM.
func TestAStopLeavesTheVolumesOfTheNextVMOpen(t *testing.T) {
	t.Run("it runs", func(t *testing.T) {
		v := newUntrackedVM(t, "sbx_untrackednext", false)
		started := lockSnapLifecycle(v.id)
		go func() {
			for !v.ended() || isReserved(untrackedIP) {
				time.Sleep(10 * time.Millisecond)
			}
			time.Sleep(100 * time.Millisecond) // the stop would have closed them by now
			v.track(t)
			started()
		}()
		if done, state, _, why := answer(t, v.id, "sandbox.stop", ""); !done || state != nil || len(v.calls()) != 0 {
			t.Fatalf("done=%v, state %v, %q, volume calls %v; want nothing said of the next VM", done, state, why, v.calls())
		}
	})
	t.Run("it did not come up and outlived its kill", func(t *testing.T) {
		v := newUntrackedVM(t, "sbx_untrackednext", false)
		started, stopped := lockSnapLifecycle(v.id), make(chan error, 1)
		go func() { stopped <- closeVolumesOfKilledVM(v.id) }()
		time.Sleep(50 * time.Millisecond)
		v.track(t)
		quickDeafKill(t)
		if err := stopVMKeepDisk(v.id); err == nil {
			t.Fatal("the kill worked")
		}
		started()
		if err := <-stopped; err == nil || !strings.Contains(err.Error(), "has not ended the VM") {
			t.Fatalf("stop: %v", err)
		}
		v.wantKept(t)
		if len(v.calls()) != 0 {
			t.Fatalf("volume calls %v", v.calls())
		}
	})
}

// A boot that failed and whose VM outlived the kill: it may still write. No
// other VM boots beside it, none of its volumes is closed, and the answer says so.
func TestAFailedBootWhoseVMOutlivesItsKillKeepsItsVolumes(t *testing.T) {
	for name, boot := range map[string]func(t *testing.T, v untrackedVM, launch func()) error{
		"start": func(t *testing.T, v untrackedVM, launch func()) error {
			_, err := bootWithoutVolumesIfNotReady(v.id, func() (string, error) {
				launch()
				return "", failedBoot(errGuestNotReadyDiskOnly, stopVMKeepDisk(v.id))
			}, nil)
			return err
		},
		"clone": func(t *testing.T, v untrackedVM, launch func()) error {
			_, _, err := launchCloneAndWaitReady(v.id, func() (string, error) { launch(); return untrackedIP, nil },
				func(string, time.Duration) bool { return false })
			return err
		},
		"restore in place": func(t *testing.T, v untrackedVM, launch func()) error {
			snap := filepath.Join(dataRoot, "snapshots", v.id, "snap_disk")
			if err := os.MkdirAll(snap, 0o755); err != nil {
				t.Fatal(err)
			}
			for file, content := range map[string]string{"snap-meta.json": `{"diskOnly":true,"cpu":1,"ramMb":512}`, "rootfs.ext4": "a disk"} {
				if err := os.WriteFile(filepath.Join(snap, file), []byte(content), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			prev := restoreVMLaunch
			t.Cleanup(func() { restoreVMLaunch = prev })
			restoreVMLaunch.bootDisk = func(string, int, int, int, int, string, string, uint32, *egresspolicy.Wire) (string, error) {
				launch()
				return untrackedIP, nil
			}
			t.Setenv("PT_GUEST_READY_TIMEOUT_S", "1")
			stubPing(t, false)
			done, state, _, why := answer(t, v.id, "sandbox.restore", `,"snapshotId":"snap_disk"`)
			if done || state != "failed-start" {
				t.Fatalf("done=%v, state %v, %q", done, state, why)
			}
			return errors.New(why)
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedboot", false)
			if err := stopVMKeepDisk(v.id); err != nil { // the VM before it ended
				t.Fatal(err)
			}
			disks := []volBootDisk{{Mount: vold.VolMount{MountID: "vm_" + v.id, MountPath: "/data", Generation: 1}}}
			before := 0
			err := boot(t, v, func() {
				if !v.ended() {
					t.Fatal("a VM beside the one that has not ended")
				}
				v.pid = startJailCH(t, v.jail, untrackedIP)
				v.track(t)
				quickDeafKill(t)
				volBootMu.Lock()
				volBootDisks[v.id] = disks
				volBootMu.Unlock()
				before = len(v.calls())
			})
			(&volBootRefused{sandboxID: v.id, disks: disks}).closeDisks()
			volAbortBoot(v.id)
			volCloseAll(v.id, false)
			if err == nil || !strings.Contains(err.Error(), "its VM has not ended either: ") || len(v.calls()) != before {
				t.Fatalf("%v, volume calls %v, %d of them before the boot", err, v.calls(), before)
			}
			v.wantHeld(t)
		})
	}
	backup := readSource(t, "main.go") // its boot has no stand-in here
	backup = backup[strings.Index(backup, `case "sandbox.restore_from_backup":`):]
	if kill := strings.Index(backup, "kill := stopVM(p.SandboxID)"); kill < 0 || kill > strings.Index(backup, "volAbortBoot(p.SandboxID)\n\t\t\terrMsg = failedBoot(") {
		t.Fatal("a restore from a backup that did not come up closes its volumes before it kills the VM")
	}
}

// failingVold is a volume daemon that answers every call with an error.
func failingVold(t *testing.T) *vold.Client {
	t.Helper()
	ln, err := net.Listen("unix", filepath.Join(t.TempDir(), "vold.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		_ = http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, `{"error":"busy"}`, http.StatusInternalServerError)
		}))
	}()
	return vold.NewClient(ln.Addr().String())
}

// A teardown that finds the volume daemon away, or not answering, leaves its
// volumes open. They are closed at a later pass of the retry loop, but not
// under a command that has the sandbox by then, nor under its next VM.
func TestVolumesThatATeardownLeftOpenAreClosedLater(t *testing.T) {
	for name, end := range map[string]func(t *testing.T, v untrackedVM){
		"reap": func(t *testing.T, v untrackedVM) {
			addPending(v.id, &pendingVM{apiSock: filepath.Join(v.jail, "api.sock"), jailDir: v.jail, ip: untrackedIP, ipOct: 1<<8 | 7})
			v.heldTooLong()
			v.retryPass(t)
		},
		"delete": func(t *testing.T, v untrackedVM) {
			if done, why := deleteAnswer(t, v.id); !done {
				t.Fatal(why)
			}
		},
		"stop with a memory image": func(t *testing.T, v untrackedVM) {
			v.track(t)
			releaseCellS3Identity(v.id)
			snapshottingCH(t, v, "true")
			if err := pauseAndSave(v.id, "cmd_stop"); err != nil {
				t.Fatal(err)
			}
		},
	} {
		for away, client := range map[string]*vold.Client{"no daemon": nil, "one that fails": failingVold(t)} {
			t.Run(name+", "+away, func(t *testing.T) {
				v := newUntrackedVM(t, "sbx_untrackedleft", false)
				v.unlisted(t, "/data")
				daemon := volClient()
				setVoldClient(t, client)
				end(t, v)
				if orphan, _ := volLeftOpen.Load(v.id); !v.ended() || orphan != (name != "stop with a memory image") {
					t.Fatalf("ended=%v, its volumes noted with orphan=%v", v.ended(), orphan)
				}
				pass := func() []string { volCloseLeftOpen(); waitReaped(t, v.id); return v.calls() }
				pass()
				setVoldClient(t, daemon)
				voldLists.Store(func() bool { return true })
				unlock := lockSnapLifecycle(v.id)
				early := pass()
				unlock()
				over := holdBootAgainstStaleReap(v.id, time.Now().Add(-time.Second)) // also past its time
				early = append(early, pass()...)
				over()
				v.track(t)
				early = append(early, pass()...)
				vmsMu.Lock()
				untrackVM(v.id)
				vmsMu.Unlock()
				if len(early) != 0 {
					t.Fatalf("volume calls %v while a command or a VM has the sandbox", early)
				}
				got := strings.Join(pass(), ",")
				if _, left := volLeftOpen.Load(v.id); left || got != "commit without a freeze,close" {
					t.Fatalf("volume calls %q, still noted: %v", got, left)
				}
			})
		}
	}
	t.Run("by the retry loop", func(t *testing.T) {
		v := newUntrackedVM(t, "sbx_untrackedleft", false)
		if err := stopVMKeepDisk(v.id); err != nil {
			t.Fatal(err)
		}
		volLeftOpen.Store(v.id, false)
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); pendingRetryLoop(ctx) }()
		for end := time.Now().Add(15 * time.Second); len(v.calls()) < 2 && time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		}
		cancel()
		<-done
		waitReaped(t, v.id)
		if got := strings.Join(v.calls(), ","); got != "commit without a freeze,close" {
			t.Fatalf("volume calls %q", got)
		}
	})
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

// A restore in place closes the volumes while the VM can still freeze them, also
// of one that is only held. One that a kill did not end has to end first.
func TestRestoreInPlaceEndsAVMThatIsNotTracked(t *testing.T) {
	for name, c := range map[string]struct {
		ending, stays, aliveAtCommit bool
		calls                        string
	}{
		"held":                            {aliveAtCommit: true, calls: "commit,close"},
		"being ended":                     {ending: true, calls: "commit without a freeze,close"},
		"being ended, and it goes on now": {ending: true, stays: true},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackedrestore", true)
			if c.ending {
				endLater(v.id, dropPending(v.id))
			}
			if c.stays {
				quickDeafKill(t)
			}
			done, state, _, why := answer(t, v.id, "sandbox.restore", `,"snapshotId":"snap_none"`)
			if done || state != "failed-start" || v.ended() == c.stays || isPendingRecovery(v.id) != c.stays {
				t.Fatalf("done=%v, state %v, %q; ended=%v held=%v: a second VM would start beside it", done, state, why, v.ended(), isPendingRecovery(v.id))
			}
			if got := strings.Join(v.calls(), ","); got != c.calls || *v.aliveAtCommit != c.aliveAtCommit {
				t.Fatalf("volume calls %q, VM up at the commit: %v", got, *v.aliveAtCommit)
			}
		})
	}
}

func TestRestoreFromABackupClosesTheVolumesOfTheVMItEnded(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedbackup", true)
	failedRestoreFromABackup(t, v)
	v.wantEnded(t)
	if got := strings.Join(v.calls(), ","); got != "commit,hold,close" {
		t.Fatalf("volume calls %q", got)
	}
}

func TestAStopOfAGuestThatDoesNotAnswerSaysSo(t *testing.T) {
	v := newUntrackedVM(t, "sbx_untrackedhung", false)
	v.track(t)
	done, state, result, why := answer(t, v.id, "sandbox.stop", `,"guestHung":true`)
	if !done || state != "stopped" || result["stopPath"] != stopPathHung || !v.ended() {
		t.Fatalf("done=%v, state %v, result %v, %q, ended=%v", done, state, result, why, v.ended())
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
	for name, state := range map[string]func(t *testing.T, v untrackedVM){
		"held for recovery": func(*testing.T, untrackedVM) {},
		"not known at all":  func(_ *testing.T, v untrackedVM) { dropPending(v.id) },
		"its socket gone":   func(t *testing.T, v untrackedVM) { v.loseSocket(t) },
		"being ended, and its hypervisor answers": func(t *testing.T, v untrackedVM) {
			answeringCH(t, v, "Running")
			endLater(v.id, dropPending(v.id))
		},
		"the leftover of a stop, and its hypervisor answers": func(t *testing.T, v untrackedVM) { v.leftover(t) },
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackeddetach", true)
			state(t, v)
			// volume_unavailable is what the control plane sends again (vol/hostApi.ts).
			if code, _ := detachAnswer(v); code != "volume_unavailable" || len(v.calls()) != 0 {
				t.Fatalf("answer %v, volume calls %v", code, v.calls())
			}
			v.endByItself(t)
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
	if err := os.Remove(filepath.Join(v.jail, "vsock.sock")); err != nil {
		t.Fatal(err)
	}
	answeringCH(t, v, "Running")
	code, _ := detachAnswer(v)
	if _, ok := tracked(v.id); !ok || isPendingRecovery(v.id) || code != errGuestUnavailable || len(v.calls()) != 0 {
		t.Fatalf("adopted=%v held=%v, answer %v, volume calls %v", ok, isPendingRecovery(v.id), code, v.calls())
	}
}

// A detach is done once the disk is out of the VM, not once that was asked for.
func TestDetachIsDoneOnceTheDiskIsOut(t *testing.T) {
	const with, without = `{"config":{"disks":[{"id":"root"},{"id":"vol-1"}]}}`, `{"config":{"disks":[{"id":"root"}]}}`
	for name, c := range map[string]struct {
		info               string // its hypervisor's list, "" if it does not answer
		commitFails, ended bool
		code               any
	}{
		"it stays":                             {info: with, code: "volume_unavailable"},
		"it stays, and the commit failed":      {info: with, commitFails: true, code: "volume_unavailable"},
		"the hypervisor does not answer":       {code: "volume_unavailable"},
		"it is out already":                    {info: without},
		"it is out already, the commit failed": {info: without, commitFails: true, code: "commit_failed"},
		"its VM has ended":                     {ended: true},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackeddisk", false)
			v.track(t)
			reports := recordVolReports(t)
			bin := t.TempDir()
			info := filepath.Join(bin, "info")
			for file, content := range map[string]string{info: c.info, // it refuses to remove any disk
				filepath.Join(bin, "ch-remote"): "#!/bin/sh\n[ \"$3\" = info ] && [ -s " + info + " ] && exec cat " + info + "\nexit 1\n"} {
				if err := os.WriteFile(file, []byte(content), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
			if c.ended {
				v.endByItself(t)
			}
			voldCommitFails.Store(c.commitFails)
			code, why := detachAnswer(v)
			if code != c.code {
				t.Fatalf("code %v, %q", code, why)
			}
			if code == "volume_unavailable" {
				if got := strings.Join(v.calls(), ","); got != "commit" || len(reports()) != 0 {
					t.Fatalf("volume calls %q, reported %v, with the disk in the VM", got, reports())
				}
				voldCommitFails.Store(false)
				if err := os.WriteFile(info, []byte(without), 0o755); err != nil {
					t.Fatal(err)
				}
				if code, why := detachAnswer(v); code != nil { // the control plane sends it again
					t.Fatalf("sent again: code %v, %q", code, why)
				}
			}
			if got := strings.Join(v.calls(), ","); !strings.HasSuffix(got, "commit,close") || len(reports()) != 1 {
				t.Fatalf("volume calls %q, reported %v", got, reports())
			}
		})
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
