package main

import (
	"encoding/json"
	"errors"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// A SIGKILL cannot be caught, so the old code treated it as proof: it signalled every
// hypervisor on the jail and went straight on to delete the TAP and return the guest IP
// to the pool. SIGKILL is not proof. It is not acted on while a thread sits in
// uninterruptible (D) sleep, and this fleet wedges there routinely: cp --reflink parked
// inside XFS AGF buffer-lock contention, measured at 16-39 minutes across all three prod
// hosts. For that whole window the address of a LIVE VM sat in the free pool, and allocIP
// hands it to the next create: two VMs on one address, DNS resolves, TCP dies.

const endedIP = "10.42.1.101" // the prod address, sbx_01KZGZQ6WD…

// trackedVM is a VM that this agent has started: the stand-in is its child.
func trackedVM(t *testing.T, id, how string) (cmd *exec.Cmd, jail string) {
	t.Helper()
	withPool(t, t.TempDir())
	jail = vmJail(t, id)
	cmd = startFakeCH(t, jail, how)
	track(t, id, &vmEntry{cmd: cmd, jailDir: jail, ip: endedIP, tapName: "pt-tap-end", mac: "02:42:00:00:01:65"})
	keepIP(endedIP)
	t.Cleanup(dropEndings)
	return cmd, jail
}

// wantLeft checks what a sandbox still has here: a hypervisor that may run its guest,
// anything of a VM at all, its address, a place on the list of the wedged ones.
func wantLeft(t *testing.T, id string, runs, left, address, wedged bool) {
	t.Helper()
	if got := vmMayRun(id); got != runs {
		t.Errorf("it may still run=%v, want %v", got, runs)
	}
	if got := !vmGone(id); got != left {
		t.Errorf("something of it is left=%v, want %v", got, left)
	}
	if got := isReserved(endedIP); got != address {
		t.Errorf("its address is reserved=%v, want %v", got, address)
	}
	if got := slices.Contains(wedgedSandboxIDs(), id); got != wedged {
		t.Errorf("on the list of the wedged=%v, want %v", got, wedged)
	}
	if err := endVMForRestart(id, true, "test"); (err != nil) != left {
		t.Errorf("another VM of it can start here: %v, want %v", err, !left)
	}
}

// It is asked first, and killed if it does not go. A stop keeps its files, a delete does
// not.
func TestAVMThatEndsGivesBackAllItHad(t *testing.T) {
	const id = "sbx_ends"
	for name, c := range map[string]struct {
		how  string
		keep bool
		sent []syscall.Signal
	}{
		"asked, and stopped":  {withVCPU, true, []syscall.Signal{syscall.SIGTERM}},
		"killed, and stopped": {withVCPU + "," + deafToTERM, true, []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL}},
		"asked, and deleted":  {withVCPU, false, []syscall.Signal{syscall.SIGTERM}},
	} {
		t.Run(name, func(t *testing.T) {
			cmd, jail := trackedVM(t, id, c.how)
			if strings.Contains(c.how, deafToTERM) {
				withReapTimings(t, 100*time.Millisecond, 10*time.Second)
			}
			sock := filepath.Join(jail, "api.sock")
			if err := os.WriteFile(sock, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			holdStoppedIP(id, 1<<8|77) // of an earlier stop, whose record is in the jail
			sent := signalsSent(t)
			if err := endVM(id, c.keep, "test", nil); err != nil {
				t.Fatal(err)
			}
			if !processGone(cmd.Process.Pid) || !slices.Equal(sent(), c.sent) {
				t.Errorf("gone=%v after %v, want %v", processGone(cmd.Process.Pid), sent(), c.sent)
			}
			if isThere(jail) != c.keep || isReserved("10.42.1.77") != c.keep || isThere(sock) {
				t.Errorf("its files are there=%v, the address they name is held=%v, its socket there=%v", isThere(jail), isReserved("10.42.1.77"), isThere(sock))
			}
			wantLeft(t, id, false, false, false, false)
		})
	}
}

// It was killed and hangs in its exit: no vCPU of it runs again, so its sandbox is
// stopped. But it still has its disk and its address, for as long as it takes.
func TestAVMThatHangsInItsExitIsOverAndNotGone(t *testing.T) {
	const id = "sbx_hangs"
	cmd, jail := trackedVM(t, id, "")
	heal := withDeafKill(t)
	bound := func() bool { // l2iso.go: a TAP on the bridge that is not disarms the host
		vmsMu.Lock()
		defer vmsMu.Unlock()
		return slices.ContainsFunc(pendingBindings(), func(b pendingBinding) bool { return b.tap == "pt-tap-end" })
	}
	sent, taps, whileUp := signalsSent(t), 0, false
	watchTAP(t, "pt-tap-end", func() { taps, whileUp = taps+1, bound() })
	ipMu.Lock()
	// An owner would be let past the refusal of an address in use (reclaimGuestIP).
	stoppedIPOwner[1<<8|101] = map[string]struct{}{id: {}}
	ipMu.Unlock()
	if err := endVM(id, true, "stop", nil); err != nil {
		t.Fatalf("a stop: %v", err)
	}
	wantLeft(t, id, false, true, true, true)
	if err := endVM(id, false, "delete", nil); err != nil {
		t.Fatalf("a delete after it: %v", err)
	}
	ipMu.Lock()
	_, live := liveHeldIP[1<<8|101]
	_, owned := stoppedIPOwner[1<<8|101]
	ipMu.Unlock()
	if !live || owned {
		t.Errorf("its address held for a live VM=%v, claimed by a stopped one=%v", live, owned)
	}
	followNow(id)
	if processGone(cmd.Process.Pid) || !isThere(jail) {
		t.Fatalf("process gone=%v, files there=%v", processGone(cmd.Process.Pid), isThere(jail))
	}
	wantLeft(t, id, false, true, true, true)
	// A TAP of that name is somebody else's by now, and a second kill proves no more.
	if got := sent(); taps != 1 || !slices.Equal(got, []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL}) {
		t.Errorf("its TAP taken down %d times, signals %v", taps, got)
	}
	if !whileUp || bound() {
		t.Errorf("its TAP bound while it is up=%v, and afterwards=%v", whileUp, bound())
	}

	heal()
	followToItsEnd(t, id)
	if !processGone(cmd.Process.Pid) {
		t.Error("it still runs")
	}
	wantLeft(t, id, false, false, false, false)
}

// A vCPU of it is left, or the kernel does not take the kill: its guest may go on, and
// nobody is told that it has ended.
func TestAVMThatMayStillRunHasNotEnded(t *testing.T) {
	const id = "sbx_runson"
	for name, refused := range map[string]error{"taken and not acted on": nil, "not taken": errors.New("not taken")} {
		t.Run(name, func(t *testing.T) {
			cmd, _ := trackedVM(t, id, withVCPU)
			heal := withDeafKill(t)
			deaf := signalCH
			signalCH = func(p *os.Process, sig syscall.Signal) error { return errors.Join(refused, deaf(p, sig)) }
			err := endVM(id, true, "stop", nil)
			if err == nil || !strings.Contains(err.Error(), strconv.Itoa(cmd.Process.Pid)) {
				t.Fatalf("%v; want its pid %d named", err, cmd.Process.Pid)
			}
			wantLeft(t, id, true, true, true, false)
			refused = nil
			heal()
			followToItsEnd(t, id)
			wantLeft(t, id, false, false, false, false)
		})
	}
}

// Its follower goes on by itself until nothing of the VM is left.
func TestAVMThatHangsIsFollowed(t *testing.T) {
	const id = "sbx_followed"
	trackedVM(t, id, withVCPU)
	heal := withDeafKill(t)
	endingEvery = 20 * time.Millisecond
	if err := endVM(id, true, "stop", nil); err == nil {
		t.Fatal("stopped while it may run")
	}
	time.Sleep(100 * time.Millisecond)
	if !vmEnding(id) {
		t.Fatal("given up")
	}
	heal()
	for end := time.Now().Add(10 * time.Second); vmEnding(id); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("nobody follows it")
		}
	}
	wantLeft(t, id, false, false, false, false)
}

// A write that a hypervisor has left behind lands after the process is gone, and keeps
// the lock on the root disk until then. The sandbox is stopped, and nothing starts on
// that disk before. A deleted one has no use for it.
func TestTheRootDiskIsGivenBackAfterItsLastWrite(t *testing.T) {
	const id = "sbx_lastwrite"
	for name, keep := range map[string]bool{"stopped": true, "deleted": false} {
		t.Run(name, func(t *testing.T) {
			cmd, jail := trackedVM(t, id, withVCPU)
			withReapTimings(t, 500*time.Millisecond, 500*time.Millisecond)
			landed := lockRootDisk(t, jail)
			if err := endVM(id, keep, "test", nil); err != nil {
				t.Fatal(err)
			}
			if !processGone(cmd.Process.Pid) {
				t.Fatal("it still runs")
			}
			wantLeft(t, id, false, keep, keep, keep)
			landed()
			followToItsEnd(t, id)
			wantLeft(t, id, false, false, false, false)
		})
	}
}

// A VM that crashed is on no book. The write it left behind keeps the next one from its
// disk all the same, and everybody else from its files.
func TestNothingStartsBeforeTheLastWriteHasLanded(t *testing.T) {
	const id = "sbx_crashed"
	withPool(t, t.TempDir())
	letGo := lockRootDisk(t, vmJail(t, id))
	for _, landed := range []bool{false, true} {
		if landed {
			letGo()
		}
		create := admitCreate(id)
		create.release()
		if (create.verdict == createProceed) != landed || vmGone(id) != landed {
			t.Errorf("landed=%v: a create %+v, its files are nobody's=%v", landed, create, vmGone(id))
		}
	}
}

// A stop, a delete and a stale reap can meet at one VM. It is asked once, and what it
// had goes back once: the next sandbox may have its address by the time the second one
// is done.
func TestTwoThatEndTheSameVM(t *testing.T) {
	const id = "sbx_twice"
	for name, keeps := range map[string][]bool{"a stop, then a delete": {true, false}, "a delete, then a stop": {false, true},
		"a stop, then a stale reap": {true, true}} {
		t.Run(name, func(t *testing.T) {
			_, jail := trackedVM(t, id, withVCPU+","+slowToTERM)
			sent := signalsSent(t)
			first := sync.OnceFunc(func() {
				if isReserved(endedIP) {
					t.Error("its address did not go back")
				}
				keepIP(endedIP) // the next sandbox
			})
			var both sync.WaitGroup
			for _, keep := range keeps {
				both.Go(func() {
					if err := endVM(id, keep, "test", nil); err != nil {
						t.Error(err)
					}
					first()
				})
				soon(t, "the first is at it", func() bool { return len(sent()) > 0 })
			}
			both.Wait()
			if got := sent(); !slices.Equal(got, []syscall.Signal{syscall.SIGTERM}) {
				t.Errorf("signals %v", got)
			}
			if there, deleted := isThere(jail), slices.Contains(keeps, false); there == deleted {
				t.Errorf("its files are there=%v, deleted=%v", there, deleted)
			}
			wantLeft(t, id, false, false, true, false)
		})
	}
}

// One that comes up while the VM is being ended, launched before its sandbox was taken
// off the books, is ended with it.
func TestAHypervisorThatComesUpMeanwhileIsEndedToo(t *testing.T) {
	const id = "sbx_second"
	_, jail := trackedVM(t, id, withVCPU)
	var second *exec.Cmd
	send := signalCH
	signalCH = func(p *os.Process, sig syscall.Signal) error {
		if second == nil {
			second = startFakeCH(t, jail, withVCPU)
		}
		return send(p, sig)
	}
	t.Cleanup(func() { signalCH = send })
	if err := endVM(id, true, "test", nil); err != nil {
		t.Fatal(err)
	}
	if !processGone(second.Process.Pid) {
		t.Error("the second one runs on")
	}
	wantLeft(t, id, false, false, false, false)
}

// One that is found while the end hangs has not been looked at with the others. It may run
// until it has been, and nobody closes a volume meanwhile.
func TestAHypervisorThatIsFoundLaterMayStillRun(t *testing.T) {
	const id = "sbx_foundlater"
	_, jail := trackedVM(t, id, "")
	heal := withDeafKill(t)
	if err := endVM(id, true, "stop", nil); err != nil || vmMayRun(id) {
		t.Fatalf("%v, it may still run=%v", err, vmMayRun(id))
	}
	startFakeCH(t, jail, withVCPU)
	send, over := signalCH, false
	signalCH = func(p *os.Process, sig syscall.Signal) error {
		over = over || !vmMayRun(id)
		return send(p, sig)
	}
	if err := endVM(id, false, "delete", nil); err == nil || over {
		t.Errorf("a delete: %v; said to run no more before it was ended=%v", err, over)
	}
	heal()
	followToItsEnd(t, id)
	wantLeft(t, id, false, false, false, false)
}

// Nor is one that somebody else finds between the last look of an end and the end itself:
// it is ended with the VM, or by whoever has found it.
func TestAHypervisorThatIsFoundAtTheLastMomentIsEndedToo(t *testing.T) {
	const id = "sbx_foundlast"
	for name, whileAllGoesBack := range map[string]bool{"while a last write lands": false, "while all it had goes back": true} {
		t.Run(name, func(t *testing.T) {
			cmd, jail := trackedVM(t, id, withVCPU)
			landed := lockRootDisk(t, jail)
			send, early := signalCH, false
			signalCH = func(p *os.Process, sig syscall.Signal) error {
				early = early || p.Pid != cmd.Process.Pid && (!vmMayRun(id) || !whileAllGoesBack && !isReserved(endedIP))
				return send(p, sig)
			}
			t.Cleanup(func() { signalCH = send })
			var next *exec.Cmd
			first, second := make(chan error, 1), make(chan error, 1)
			find := func() {
				next = startFakeCH(t, jail, withVCPU)
				go func() { second <- endVM(id, true, "again", nil) }()
				soon(t, "the other one is found", func() bool {
					vmsMu.Lock()
					defer vmsMu.Unlock()
					return endingVMs[id] == nil || len(endingVMs[id].procs) > 1
				})
			}
			if whileAllGoesBack {
				landed()
				log.SetOutput(writerFunc(func(b []byte) (int, error) {
					if next == nil && strings.Contains(string(b), "stopped (released") {
						find()
					}
					return len(b), nil
				}))
				t.Cleanup(func() { log.SetOutput(os.Stderr) })
				first <- endVM(id, true, "stop", nil)
			} else {
				go func() { first <- endVM(id, true, "stop", nil) }()
				soon(t, "the first one has gone", func() bool { return processGone(cmd.Process.Pid) })
				time.Sleep(200 * time.Millisecond) // and has been looked at
				find()
				landed()
			}
			if err := errors.Join(<-first, <-second); err != nil {
				t.Error(err)
			}
			if !processGone(next.Process.Pid) || early {
				t.Errorf("the other one has ended=%v, said to be over or its address given back before=%v", processGone(next.Process.Pid), early)
			}
			wantLeft(t, id, false, false, false, false)
		})
	}
}

// The GPUs of a VM that is only held for recovery go back with it: no entry of vms[] names
// their claim.
func TestAHeldVMGivesItsGPUsBack(t *testing.T) {
	v := newUntrackedVM(t, "sbx_heldgpu", true)
	root := dataRoot
	g := newGPUTree(t)
	dataRoot = root
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	startGPUs()
	claim, _, err := claimGPUs(v.id, 1)
	if err != nil {
		t.Fatal(err)
	}
	gpusLaunched(claim)
	if done, why := deleteAnswer(t, v.id); !done || gpusOf(v.id) != 0 {
		t.Fatalf("deleted=%v (%s), and it still has %d GPUs", done, why, gpusOf(v.id))
	}
}

// What a caller has to say is about the VM it knows. A newer one of the same sandbox is
// left alone.
func TestAVMThatItsCallerDoesNotMeanIsLeftAlone(t *testing.T) {
	const id = "sbx_movedon"
	cmd, _ := trackedVM(t, id, withVCPU)
	newMountsVold(t, openMount(id, "vm_movedon", 1))
	reports := recordVolReports(t)
	sent := signalsSent(t)
	err := endVM(id, true, "test", func(now reportedVM) bool { return now == reportedVM{vm: &vmEntry{}} })
	if !errors.Is(err, errVMMovedOn) || len(sent()) != 0 || processGone(cmd.Process.Pid) || !isTracked(id) {
		t.Fatalf("%v, signals %v, gone=%v tracked=%v", err, sent(), processGone(cmd.Process.Pid), isTracked(id))
	}
	if said := reports(); len(said) != 0 {
		t.Fatalf("its volumes are said to be held: %v", said)
	}
}

// A stop asks a hypervisor that does not answer three times, for seconds. Whoever has the
// sandbox's fence meanwhile may end that VM and start the next one.
func TestAStopThatWaitedDoesNotEndTheNextVM(t *testing.T) {
	const id = "sbx_waited"
	withPool(t, t.TempDir())
	jail := vmJail(t, id)
	if err := os.WriteFile(filepath.Join(jail, "api.sock"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", t.TempDir()) // no ch-remote: it does not answer
	earlier := startJailCH(t, jail)
	unlock := lockSnapLifecycle(id) // a restart has the fence
	stopped := make(chan error, 1)
	go func() { stopped <- pauseAndSave(id, "tok") }()
	time.Sleep(300 * time.Millisecond)
	_ = syscall.Kill(earlier, syscall.SIGKILL)
	next := startFakeCH(t, jail, withVCPU)
	track(t, id, &vmEntry{cmd: next, jailDir: jail})
	time.Sleep(2 * time.Second) // its tries take 1.5 s
	unlock()
	if err := <-stopped; !errors.Is(err, errStopSuperseded) {
		t.Errorf("the stop: %v, want %v", err, errStopSuperseded)
	}
	if processGone(next.Process.Pid) || !isTracked(id) {
		t.Fatalf("the next VM: gone=%v tracked=%v", processGone(next.Process.Pid), isTracked(id))
	}
}

// Nor does it end the one it asked without that fence, or without one more look: who had
// the fence may have stopped the sandbox, with a memory image that is good.
func TestAStopThatWaitedLooksAgain(t *testing.T) {
	withPool(t, t.TempDir())
	t.Setenv("PATH", t.TempDir()) // no ch-remote: neither answers
	sent := signalsSent(t)
	type waiting struct {
		pid     int
		letGo   func()
		stopped chan error
	}
	stop := func(id string) waiting {
		jail := vmJail(t, id)
		if err := os.WriteFile(filepath.Join(jail, "api.sock"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		w := waiting{startJailCH(t, jail), lockSnapLifecycle(id), make(chan error, 1)}
		go func() { w.stopped <- pauseAndSave(id, "tok") }()
		return w
	}
	const stoppedID = "sbx_stoppedsince"
	runs, stopped := stop("sbx_runsyet"), stop(stoppedID)
	time.Sleep(2 * time.Second) // their tries take 1.5 s
	if got := sent(); len(got) != 0 {
		t.Errorf("signals %v while somebody else has the fence", got)
	}
	_ = syscall.Kill(stopped.pid, syscall.SIGKILL)
	soon(t, "the other stop has ended it", func() bool { return processGone(stopped.pid) })
	writeStopMeta(t, dataRoot, stoppedID, endedIP)
	runs.letGo()
	stopped.letGo()
	if err := <-runs.stopped; err != nil || !processGone(runs.pid) {
		t.Errorf("the one that runs: %v, gone=%v", err, processGone(runs.pid))
	}
	if err := <-stopped.stopped; !errors.Is(err, errAlreadyStopped) || readStopMeta(t, jailDirFor(stoppedID)).DiskOnly {
		t.Errorf("the one that is stopped: %v, want %v and its memory image kept", err, errAlreadyStopped)
	}
}

// The boot watchdog asks the guest, for seconds, before it ends a VM that never came up.
// A boot that has taken its place meanwhile is left alone.
func TestTheBootWatchdogEndsOnlyItsOwnBoot(t *testing.T) {
	const id = "sbx_neverup"
	t.Setenv("PT_BOOT_WATCHDOG", "kill")
	t.Setenv("PT_BOOT_PROBE_S", "1")
	for name, another := range map[string]bool{"its own": false, "the next one": true} {
		t.Run(name, func(t *testing.T) {
			var boot func(epoch uint64)
			fakeGuest(t, id, func(map[string]json.RawMessage, net.Conn) { // in a dataRoot of its own; no answer
				if another {
					boot(2)
				}
			})
			withPool(t, dataRoot)
			t.Cleanup(dropEndings)
			told := handlerTestCP(t)
			cmd := startFakeCH(t, jailDirFor(id), withVCPU)
			boot = func(epoch uint64) { track(t, id, &vmEntry{cmd: cmd, jailDir: jailDirFor(id), epoch: epoch}) }
			boot(1)
			bootWatchdog(id, 1, 0)
			if gone, tells := processGone(cmd.Process.Pid), len(told()) > 0; gone == another || tells == another || isTracked(id) != another {
				t.Errorf("gone=%v told=%v tracked=%v", gone, tells, isTracked(id))
			}
		})
	}
}

// The volume daemon ends the VM whose root disk has lost its device, and no other one.
func TestAVMWithoutItsRootDeviceIsEnded(t *testing.T) {
	withPool(t, t.TempDir())
	lost, other := startJailCH(t, vmJail(t, "sbx_lostroot")), startJailCH(t, vmJail(t, "sbx_hasroot"))
	voldFailRootVM("sbx_lostroot")
	soon(t, "it has ended", func() bool { return processGone(lost) })
	if processGone(other) {
		t.Error("the other one has ended too")
	}
}

// An agent that starts finds a VM that was killed before it and hangs. It asks it
// nothing, keeps its address, and follows it to its end.
func TestAnAgentThatStartsFindsAVMThatHangs(t *testing.T) {
	const id = "sbx_foundhanging"
	withPool(t, t.TempDir())
	heal := withDeafKill(t)
	jail := vmJail(t, id)
	if err := os.WriteFile(filepath.Join(jail, "api.sock"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	asked := filepath.Join(t.TempDir(), "asked")
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "ch-remote"), []byte("#!/bin/sh\ntouch "+asked+"\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	pid := startFakeCH(t, jail, "", jailCHArgs(endedIP)...).Process.Pid
	proc := onlyThese(t, map[int]string{pid: inScopeOf(id)})
	stat := filepath.Join(proc, strconv.Itoa(pid), "stat")
	if err := errors.Join(os.Remove(stat), os.WriteFile(stat, []byte(statLine("cloud-hyperviso", 'S', 0, int(syscall.SIGKILL))), 0o600)); err != nil {
		t.Fatal(err)
	}

	recoverRunningVMs()
	if isThere(asked) || isTracked(id) || isPendingRecovery(id) {
		t.Errorf("asked=%v tracked=%v held=%v", isThere(asked), isTracked(id), isPendingRecovery(id))
	}
	wantLeft(t, id, false, true, true, true)
	heal()
	followToItsEnd(t, id)
	wantLeft(t, id, false, false, false, false)
}

// The sweep ends a VM that is on no book of the agent's, and one whose jail has gone. It
// spares what is held, what is ending already, and what is not this agent's.
func TestTheSweepEndsOnlyWhatNobodyHas(t *testing.T) {
	withPool(t, t.TempDir())
	t.Cleanup(dropEndings)
	pids, scopes := map[string]int{}, map[int]string{}
	for _, id := range []string{"sbx_stray", "sbx_held", "sbx_tracked", "sbx_ending", "sbx_jailgone", "sbx_fenced"} {
		pids[id] = startJailCH(t, vmJail(t, id))
		scopes[pids[id]] = inScopeOf(id)
	}
	pids["elsewhere"] = startJailCH(t, t.TempDir()) // another agent's, or a developer's
	scopes[pids["elsewhere"]] = inNoScope
	onlyThese(t, scopes)
	addPending("sbx_held", &pendingVM{})
	t.Cleanup(func() { dropPending("sbx_held") })
	for _, id := range []string{"sbx_tracked", "sbx_jailgone"} {
		track(t, id, &vmEntry{jailDir: jailDirFor(id)})
	}
	vmsMu.Lock()
	endingVMs["sbx_ending"] = &endingVM{sandboxID: "sbx_ending", jailDir: jailDirFor("sbx_ending"), turn: make(chan struct{}, 1)}
	vmsMu.Unlock()
	if err := os.RemoveAll(jailDirFor("sbx_jailgone")); err != nil {
		t.Fatal(err)
	}
	unlock := lockSnapLifecycle("sbx_fenced") // a start is at work on it
	sweepOrphanCH()
	unlock()
	for id, pid := range pids {
		if gone, want := processGone(pid), id == "sbx_stray" || id == "sbx_jailgone"; gone != want {
			t.Errorf("%s: gone=%v, want %v", id, gone, want)
		}
	}
	sweepOrphanCH()
	if !processGone(pids["sbx_fenced"]) {
		t.Error("the next sweep leaves a stray one whose fence is free")
	}
}

// Everything that ends a hypervisor asks the same code whose it is. The scanner once
// accepted any argv0 whose basename is cloud-hypervisor, while the killer matched the
// literal "/usr/local/bin/cloud-hypervisor" out of pgrep output, and callers released the
// addresses of the difference.
func TestNothingElseSignalsAHypervisor(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	literal := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src := stripGoComments(readSource(t, f))
		literal += strings.Count(src, `"/usr/local/bin/cloud-hypervisor"`)
		if strings.Contains(src, "signalCH(") && f != "vm_end.go" && f != "vm_process.go" {
			t.Errorf("%s signals a hypervisor; that is endVM's", f)
		}
	}
	if literal != 1 {
		t.Errorf("the hypervisor's path stands %d times in the code; it should once, as chBinary", literal)
	}
}
