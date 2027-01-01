//go:build linux

package main

// A stop, a restore or a boot that failed ends its VM, and the kill has not worked: the
// VM may still run. Nothing says that it is over then, and its volumes stay with it.

import (
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// trackFull is track for a VM whose size is known: a stop of it without a memory image
// leaves something to start again from.
func (v untrackedVM) trackFull(t *testing.T) {
	t.Helper()
	v.track(t)
	vmsMu.Lock()
	vms[v.id].cpu, vms[v.id].ramMb = 1, 256
	vmsMu.Unlock()
}

// wantVolumesHeld: nobody else gets its volume, and it is told why.
func (v untrackedVM) wantVolumesHeld(t *testing.T) {
	t.Helper()
	v.wantKept(t)
	if r := v.reports()["vm_"+v.id]; r.State != "unflushed" || !strings.Contains(r.Error, "has not ended yet") {
		t.Fatalf("its volume is reported %+v", r)
	}
}

// wantVolumesClosedLate: once it has ended after all, they are closed, once, with what it
// wrote until then.
func (v untrackedVM) wantVolumesClosedLate(t *testing.T) {
	t.Helper()
	followToItsEnd(t, v.id)
	closeLeft()
	v.wantGone(t)
	got := strings.Join(v.calls(), ",")
	if !strings.HasSuffix(got, "commit without a freeze,close") || strings.Count(got, "close") != 1 {
		t.Fatalf("volume calls %q", got)
	}
	if r := v.reports()["vm_"+v.id]; r.State != "unmounted" {
		t.Fatalf("its volume is reported %+v", r)
	}
}

// A stop says "stopped" only of a VM that has ended. Rig 2026-12-29: a stop said so of a
// VM whose process was frozen, 33 s before it ended, and its volume was another sandbox's
// to take from then on.
func TestAStopThatHasNotEndedItsVMFails(t *testing.T) {
	for name, c := range map[string]struct {
		more    string   // of the command
		then    string   // done to the memory image once it is taken
		refused []string // by the hypervisor
	}{
		"with a memory image":                         {},
		"without one":                                 {more: `,"discardMemory":true`},
		"its guest does not answer":                   {more: `,"guestHung":true`},
		"it cannot be paused":                         {refused: []string{"pause"}},
		"it gives no image, and cannot go on":         {refused: []string{"snapshot", "resume"}},
		"its image is of no use, and it cannot go on": {then: "echo '{' > config.json", refused: []string{"resume"}},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_notended", false)
			v.trackFull(t)
			snapshottingCH(t, c.then, c.refused...)
			heal := withDeafKill(t)
			done, state, why := answer(t, v.id, "sandbox.stop", c.more)
			if done || state != "running" || !strings.Contains(why, "outlived SIGKILL") {
				t.Fatalf("done=%v, state %v, %q", done, state, why)
			}
			v.wantVolumesHeld(t)
			// Its guest may write on: no start may resume what the stop took of its memory.
			snap := filepath.Join(v.jail, "stop-snap")
			saved, known := stopMemorySaved(v.jail)
			if marker, err := readStopSnapMarker(snap); saved || !known || err != nil || marker.CaptureToken != "cmd_"+v.id {
				t.Errorf("memory to resume=%v (known=%v), of the stop %+v (%v)", saved, known, marker, err)
			}
			if o := takeStopOutcome(v.id); o.path != stopPathNormal {
				t.Errorf("the next stop answers with how this one went: %+v", o)
			}
			heal()
			v.wantVolumesClosedLate(t)
		})
	}
}

// The next stop waits for one that is under way. That one has not ended the VM, so there
// is nothing that could be called stopped already.
func TestAStopBehindOneThatHasNotEndedTheVMFails(t *testing.T) {
	v := newUntrackedVM(t, "sbx_notendedtwice", false)
	v.trackFull(t)
	first := getSnapUploadLock(v.id)
	first.Lock()
	var waits atomic.Bool
	log.SetOutput(writerFunc(func(b []byte) (int, error) {
		if strings.Contains(string(b), "waiting for the previous stop") {
			waits.Store(true)
		}
		return len(b), nil
	}))
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	heal := withDeafKill(t)
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		defer first.Unlock()
		for !waits.Load() {
			time.Sleep(time.Millisecond)
		}
		v.failedEnd(t)
	}()
	done, state, why := answer(t, v.id, "sandbox.stop", "")
	<-ended
	if done || state != "running" || !strings.Contains(why, "has not ended its VM yet") {
		t.Fatalf("done=%v, state %v, %q", done, state, why)
	}
	v.wantVolumesHeld(t)
	heal()
	v.wantVolumesClosedLate(t)
}

// A boot that failed keeps the volumes that were opened for it, as long as its VM has not
// ended.
func TestAFailedBootWhoseVMHasNotEndedKeepsItsVolumes(t *testing.T) {
	v := newUntrackedVM(t, "sbx_notendedboot", false)
	v.trackFull(t)
	disks := []volBootDisk{{Mount: vold.VolMount{MountID: "vm_" + v.id, MountPath: "/data", Generation: 1}}}
	volBootMu.Lock()
	volBootDisks[v.id] = disks
	volBootMu.Unlock()
	heal := withDeafKill(t)
	landed := make(chan struct{})
	volSendWhileBooting(v.id, func() {
		// The "mounted" of a root disk, on its way while the boot fails. The end of the VM
		// is given up after a second: this lands after that.
		defer close(landed)
		for i := 0; i < 150 && v.reports()["vm_"+v.id].State != "unflushed"; i++ {
			time.Sleep(10 * time.Millisecond)
		}
		volReport(v.id, "vm_"+v.id, vold.MountReport{State: "mounted", Generation: 1})
	})
	refused := &volBootRefused{CodedError: &vold.CodedError{Code: volMountFailed, Msg: "not mounted"}, sandboxID: v.id, disks: disks,
		reports: []volCarriedReport{{MountID: "vm_" + v.id, MountReport: vold.MountReport{State: "failed", Generation: 1}},
			{MountID: "vsa_share", MountReport: vold.MountReport{State: "failed"}}}}
	if res, why := refused.createFailed(stopVMKeepDisk(v.id)); res != nil || !strings.Contains(why, "its VM has not ended yet") {
		t.Errorf("a create answers %v, %q, and the control plane ends its mounts", res, why)
	}
	if r, told := v.reports()["vsa_share"]; told {
		t.Errorf("its shared volume is reported %+v", r)
	}
	<-landed
	v.wantVolumesHeld(t)
	volAbortBoot(v.id)
	v.wantVolumesHeld(t)
	heal()
	v.wantVolumesClosedLate(t)
}

// Volumes are closed by their sandbox's name. Whoever does it is asked nothing: with a VM
// that may still run they stay open, and what it listens on does.
func TestNoVolumeClosesUnderAVM(t *testing.T) {
	boot := func(id string) []volBootDisk {
		disks := []volBootDisk{{Mount: vold.VolMount{MountID: "vm_" + id, MountPath: "/data", Generation: 1}}}
		volBootMu.Lock()
		defer volBootMu.Unlock()
		volBootDisks[id] = disks
		return disks
	}
	refused := &vold.CodedError{Code: volMountFailed, Msg: "not mounted"}
	const held = "unflushed"
	for name, c := range map[string]struct {
		close func(id string) []volUnflushedMount
		said  string
	}{
		"a stop":        {func(id string) []volUnflushedMount { return volCloseAll(id, false) }, held},
		"a delete":      {func(id string) []volUnflushedMount { return volCloseAll(id, true) }, held},
		"a failed boot": {func(id string) []volUnflushedMount { boot(id); volAbortBoot(id); return nil }, held},
		"a refused boot": {func(id string) []volUnflushedMount {
			(&volBootRefused{CodedError: refused, sandboxID: id, disks: boot(id)}).closeDisks(nil)
			return nil
		}, held},
		"a boot that goes on without them": {func(id string) []volUnflushedMount { boot(id); volAbortBootReport(id, "restored"); return nil }, held},
		// The one that runs is the next: these may be its own, and nothing is wrong with them.
		"the end of the last VM": {func(id string) []volUnflushedMount { volFinalCommitAndClose(id); return nil }, ""},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_undervm", false)
			volSharesMu.Lock()
			volShareListening[v.id] = true
			volSharesMu.Unlock()
			t.Cleanup(func() { volShareDropSandbox(v.id) })
			mount := "vm_" + v.id
			left := c.close(v.id)
			if calls := v.calls(); len(calls) != 0 {
				t.Errorf("volume calls %q", calls)
			}
			if r := v.reports()[mount]; r.State != c.said || r.State == held && !strings.Contains(r.Error, "has not ended yet") {
				t.Errorf("its volume is reported %+v", r)
			}
			if len(left) != 0 && (left[0].MountID != mount || left[0].Closed) {
				t.Errorf("the answer says %+v", left)
			}
			volSharesMu.Lock()
			listens := volShareListening[v.id]
			volSharesMu.Unlock()
			if !listens {
				t.Error("nothing listens any more for a guest that may still run")
			}
			v.endByItself(t)
			closeLeft()
			if got := strings.Join(v.calls(), ","); got != "commit without a freeze,close" {
				t.Errorf("once it has ended: %q", got)
			}
			if r := v.reports()[mount]; r.State != "unmounted" {
				t.Errorf("once it has ended its volume is reported %+v", r)
			}
		})
	}
}

// A restore replaces the VM. It writes until it ends, so its volumes close after that,
// and before the ones of the next VM open.
func TestARestoreClosesTheVolumesOnceTheVMHasEnded(t *testing.T) {
	inPlace := func(t *testing.T, id string) (bool, any, string) {
		return answer(t, id, "sandbox.restore", `,"snapshotId":"snap_none"`)
	}
	withItsVolume := func(t *testing.T, id string) (bool, any, string) {
		return answer(t, id, "sandbox.restore", `,"snapshotId":"snap_none","volMounts":[{"mountId":"vm_next","mountPath":"/data"}]`)
	}
	running := func(t *testing.T, v untrackedVM) { v.trackFull(t) }
	held := func(t *testing.T, v untrackedVM) {
		addPending(v.id, &pendingVM{apiSock: filepath.Join(v.jail, "api.sock"), jailDir: v.jail, ip: untrackedIP, ipOct: 1<<8 | 7})
	}
	ended := func(t *testing.T, v untrackedVM) { v.endByItself(t) }
	for name, c := range map[string]struct {
		restore func(t *testing.T, id string) (done bool, state any, why string)
		vm      func(t *testing.T, v untrackedVM)
		calls   string
	}{
		"in place, it runs":              {inPlace, running, "commit,hold,close"},
		"in place, it is held":           {inPlace, held, "commit,hold,close"},
		"in place, it has ended before":  {inPlace, ended, "commit without a freeze,hold,close"},
		"from a backup, it runs":         {restoreFromABackup, running, "commit,hold,close,open"},
		"from a backup, it ended before": {restoreFromABackup, ended, "commit without a freeze,hold,close,open"},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_notendedrestore", false)
			letGo := lockRootDisk(t, v.jail)
			letGo()
			c.vm(t, v)
			if done, state, why := c.restore(t, v.id); done || state != "failed-start" { // there is nothing to restore
				t.Fatalf("done=%v, state %v, %q", done, state, why)
			}
			if got := strings.Join(v.calls(), ","); got != c.calls || !v.ended() {
				t.Fatalf("volume calls %q, want %q; ended=%v", got, c.calls, v.ended())
			}
			if !strings.HasPrefix(name, "in place") {
				return
			}
			// It can be started again as it is: on its disk. What an earlier stop left is
			// older than that disk if a VM has run since, its address is nobody's then.
			ran := !strings.HasSuffix(name, "before")
			if saved, _ := stopMemorySaved(v.jail); saved == ran || !isThere(filepath.Join(v.jail, "rootfs.ext4")) {
				t.Errorf("memory to resume=%v, its disk there=%v", saved, isThere(filepath.Join(v.jail, "rootfs.ext4")))
			}
			if ran && isReserved(untrackedIP) {
				t.Error("its address is still taken")
			}
		})
	}
	for name, restore := range map[string]func(t *testing.T, id string) (done bool, state any, why string){
		"in place": withItsVolume, "from a backup": restoreFromABackup,
	} {
		t.Run(name+", it does not end", func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_notendedrestore", false)
			v.trackFull(t)
			heal := withDeafKill(t)
			if done, state, why := restore(t, v.id); done || state != "failed-start" || !strings.Contains(why, "outlived SIGKILL") {
				t.Fatalf("done=%v, state %v, %q", done, state, why)
			}
			v.wantVolumesHeld(t)
			if saved, _ := stopMemorySaved(v.jail); !saved || slices.Contains(v.calls(), "open") {
				t.Errorf("it went on: volume calls %q, the memory of its last stop is there=%v", v.calls(), saved)
			}
			heal()
			v.wantVolumesClosedLate(t)
		})
	}
}

// The steps of a stop or a delete share the one deadline of its command: after that the
// control plane settles the sandbox without this host. Each step here hangs for longer.
func TestAStopOrADeleteKeepsToItsCommandsTime(t *testing.T) {
	commit, end, close, wait := volCommitFloor, vmEndFloor, volCloseFloor, volCloseWait
	volCommitFloor, vmEndFloor, volCloseFloor, volCloseWait = 100*time.Millisecond, 500*time.Millisecond, 100*time.Millisecond, 20*time.Second
	t.Cleanup(func() { volCommitFloor, vmEndFloor, volCloseFloor, volCloseWait = commit, end, close, wait })
	run := func(t *testing.T, id, op, more string) (bool, any, string) {
		defer func() {
			if _, noted := stopDeadlines.Load(id); noted {
				t.Error("its deadline holds for whatever comes after it")
			}
		}()
		limit := int64(60)
		return answerWithin(t, 10*time.Second, hostCommand{SandboxID: &id, Op: op,
			VisibilityTimeoutS: &limit, receivedAt: time.Now().Add(time.Second - 60*time.Second)}, more)
	}
	for name, c := range map[string]struct{ op, more, state string }{
		"a stop with a memory image": {"sandbox.stop", "", "stopped"},
		"a stop without one":         {"sandbox.stop", `,"discardMemory":true`, "stopped"},
		"a delete":                   {"sandbox.delete", "", "deleted"},
	} {
		t.Run(name+" whose volumes do not answer", func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_intime", false)
			v.trackFull(t)
			snapshottingCH(t, "")
			d := newMountsVold(t, openMount(v.id, "vm_"+v.id, 1))
			d.hold = func(r *http.Request, action string) {
				if action == "commit" || action == "flush" || action == "close" {
					<-r.Context().Done()
				}
			}
			if done, state, why := run(t, v.id, c.op, c.more); !done || state != c.state || !v.ended() {
				t.Fatalf("done=%v, state %v, %q; ended=%v", done, state, why, v.ended())
			}
			if r := v.reports()["vm_"+v.id]; r.State != "unflushed" || r.Error != volCloseUnanswered {
				t.Fatalf("its volume is reported %+v", r)
			}
		})
		t.Run(name+" whose VM does not end", func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_intime", false)
			v.trackFull(t)
			snapshottingCH(t, "")
			withDeafKill(t)
			chReapTimeout = time.Minute
			if done, _, why := run(t, v.id, c.op, c.more); done || !strings.Contains(why, "outlived SIGKILL") {
				t.Fatalf("done=%v, %q", done, why)
			}
		})
	}
}

// A copy of a root disk is taken once its last write has landed. One from before is not
// the disk that its memory image belongs to.
func TestNothingCopiesARootDiskBeforeItsLastWrite(t *testing.T) {
	const id = "sbx_lastwrite"
	withMemcloneRoot(t)
	jail := stoppedSource(t, id, stopSnapMeta{IP: "10.0.0.7", Mac: "02:00:0a:00:00:07"})
	landed := lockRootDisk(t, jail)
	copies := map[string]func() error{
		"for the upload": func() error {
			_, done, err := stageSnapForUpload(id, jail)
			if err != nil && !strings.Contains(err.Error(), "last write") {
				return nil // it was let through; not every filesystem here can clone
			}
			if err == nil {
				done()
			}
			return err
		},
		"for a clone with its memory":  func() error { _, _, err := pinStopImage(id, "sbx_child"); return err },
		"for an archive or a transfer": func() error { _, err := prepareJailForCopy(id, jail); return err },
		"or a removal of the files": func() error {
			if !vmGone(id) {
				return errors.New("its VM has not gone")
			}
			return nil
		},
	}
	for name, try := range copies {
		// "cannot stat" tells the control plane that the sandbox's data is lost.
		if err := try(); err == nil || strings.Contains(err.Error(), "cannot stat") {
			t.Errorf("%s, with a write under way: %v", name, err)
		}
	}
	landed()
	for name, try := range copies {
		if err := try(); err != nil {
			t.Errorf("%s, once it has landed: %v", name, err)
		}
	}
}

// The stop of a guest that hangs ends in a fixed time, whatever the devices of its
// volumes do. One that still closes then is nobody else's yet.
func TestAHungStopHoldsAVolumeThatStillCloses(t *testing.T) {
	const id = "sbx_stillcloses"
	withPool(t, t.TempDir())
	vmJail(t, id)
	handlerTestCP(t)
	shrinkHungBudget(t, 300*time.Millisecond, 100*time.Millisecond)
	t.Cleanup(func() { stopOutcomes.Delete(id) })
	d := newMountsVold(t, openMount(id, "vm_closing", 2))
	stopped := make(chan struct{})
	d.hold = func(_ *http.Request, action string) {
		if action == "close" {
			<-stopped
		}
	}
	reports := recordVolReports(t)
	if err := stopRootVolumeHung(id, "test"); err != nil {
		t.Fatal(err)
	}
	if r := reports()["vm_closing"]; r.State != "unflushed" || !strings.Contains(r.Error, "still closing") {
		t.Errorf("its volume is reported %+v", r)
	}
	close(stopped)
	soon(t, "its volume is reported closed", func() bool { return reports()["vm_closing"].State == "unmounted" })
}

// A list that the daemon does not give is not an empty one: its state on disk says what a
// sandbox has open, and where that cannot be read, the device node in the sandbox's jail.
func TestMountsThatTheDaemonDoesNotListAreNotForgotten(t *testing.T) {
	for _, torn := range []bool{false, true} {
		t.Run(fmt.Sprintf("torn=%v", torn), func(t *testing.T) { testMountsThatTheDaemonDoesNotList(t, torn) })
	}
}

func testMountsThatTheDaemonDoesNotList(t *testing.T, torn bool) {
	start := func(t *testing.T, path string) (untrackedVM, *mountsVold) {
		v := newUntrackedVM(t, "sbx_unlisted", false)
		v.trackFull(t)
		d := newMountsVold(t, openMount(v.id, "vm_"+v.id, 1))
		d.silent = true
		t.Cleanup(func() { volDaemonSlow.Store(false) })
		state := `{"mountId":"vm_` + v.id + `","generation":1,"sandboxId":"` + v.id + `","mountPath":"` + path + `"}`
		if torn {
			state = state[:20]
		}
		stateOnDisk(t, "vm_"+v.id, state)
		writeRestoreTestFile(t, filepath.Join(v.jail, "vol", "vm_"+v.id+".g1"), "")
		if path == "/" {
			writeRestoreTestFile(t, filepath.Join(v.jail, volRootBootFile), "")
		}
		// An earlier run's. The daemon saves its writes, and says itself how that ends.
		stateOnDisk(t, "vm_closed", `{"mountId":"vm_closed","generation":1,"sandboxId":"`+v.id+`","mountPath":"/earlier","closed":true}`)
		return v, d
	}
	t.Run("delete", func(t *testing.T) {
		v, d := start(t, "/data")
		if failed := volFinalCommit(v.id, true); !failed["vm_"+v.id] {
			t.Error("a commit that nobody made counts as made")
		}
		if done, why := deleteAnswer(t, v.id); !done {
			t.Fatal(why)
		}
		if r := v.reports()["vm_"+v.id]; r.State != "unflushed" || len(v.reports()) != 1 {
			t.Fatalf("its volumes are reported %+v", v.reports())
		}
		d.mu.Lock()
		d.silent = false
		d.mu.Unlock()
		closeLeft()
		if r := v.reports()["vm_"+v.id]; r.State != "unmounted" {
			t.Fatalf("its volume is reported %+v, once the daemon answers", r)
		}
	})
	t.Run("stop with a memory image", func(t *testing.T) {
		v, d := start(t, "/data")
		snapshottingCH(t, "")
		if done, state, why := answer(t, v.id, "sandbox.stop", ""); !done || state != "stopped" {
			t.Fatalf("done=%v, state %v, %q", done, state, why)
		}
		if ms := volReadMetas(filepath.Join(v.jail, "stop-snap")); len(ms) != 1 || !ms[0].NotFrozen || ms[0].Portable {
			t.Errorf("its memory image says of its volumes: %+v", ms)
		}
		d.wantAsked(t, "vm_"+v.id+" close", "vm_"+v.id+" flush")
	})
	t.Run("root volume", func(t *testing.T) {
		if v, _ := start(t, "/data"); volHasRootMount(v.id) {
			t.Fatal("it would be stopped as if its disk were a volume")
		}
		if v, _ := start(t, "/"); !volHasRootMount(v.id) {
			t.Fatal("it would be stopped as if its disk were a file of this host")
		}
	})
}

// What listens for the guest of a VM goes with it: by the command that ends it, or after
// a kill that has not worked by whoever sees its end.
func TestTheListenersOfAVMThatEndsLateGoOnceItHasEnded(t *testing.T) {
	v := newUntrackedVM(t, "sbx_listens", false)
	v.trackFull(t)
	d := newMountsVold(t)
	var asked atomic.Int32
	d.hold = func(r *http.Request, _ string) {
		if strings.HasSuffix(r.URL.Path, "/shares/unlisten") {
			asked.Add(1)
		}
	}
	volSharesMu.Lock()
	volShareListening[v.id] = true
	volSharesMu.Unlock()
	heal := withDeafKill(t)
	v.failedEnd(t)
	if asked.Load() != 0 {
		t.Fatal("nothing listens for a guest that may still run")
	}
	heal()
	followToItsEnd(t, v.id)
	if asked.Load() != 1 {
		t.Fatalf("asked %d times to stop listening, want once", asked.Load())
	}
}
