package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"golang.org/x/sys/unix"
)

const (
	detachSbx  = "sbx_detach"
	detachVol  = "vm_detach"
	detachDisk = "vol-vm_detach-g1"
)

// detachRig is a sandbox with a volume, and a stand-in for everyone that a detach, an attach
// or a pull deals with: its guest, the volume daemon, its hypervisor, the control plane.
type detachRig struct {
	t    *testing.T
	ch   *diskCH
	vold *mountsVold

	mu    sync.Mutex
	trail []string // what was asked of each of them, and told to the control plane, in order
	// guest is how its guest answers; nil: it does as it is told, and breaks off: not at all.
	guest func(op string) (answer volGuestResp, breaksOff bool)
}

func newDetachRig(t *testing.T) *detachRig {
	t.Helper()
	quickLetGo(t)
	r := &detachRig{t: t}
	forget := func() { forgetAttachState(detachVol); forgetAttachState("vm_next") }
	forget()
	t.Cleanup(forget)
	fakeGuest(t, detachSbx, func(req map[string]json.RawMessage, c net.Conn) {
		var op, path string
		_ = json.Unmarshal(req["op"], &op)
		_ = json.Unmarshal(req["mount_path"], &path)
		r.note(strings.TrimSpace(op + " " + path))
		r.mu.Lock()
		guest := r.guest
		r.mu.Unlock()
		a := volGuestResp{OK: true}
		if guest != nil {
			var breaksOff bool
			if a, breaksOff = guest(op); breaksOff {
				_ = c.Close()
				return
			}
		}
		_ = writeJSON(c, a)
	})
	r.ch = newDiskCH(t, "", detachDisk)
	r.ch.note = r.note
	track(t, detachSbx, &vmEntry{jailDir: jailDirFor(detachSbx), apiSock: r.ch.sock, cpu: 1, ramMb: 512})
	m := openMount(detachSbx, detachVol, 1)
	m.Device.CHID, m.Device.Serial, _ = vold.DeviceNames(detachVol, 1, "")
	r.vold = newMountsVold(t, m)
	r.vold.note = r.note
	prev := volReportFn
	volReportFn = func(_ context.Context, mountID string, rep vold.MountReport) error {
		r.note("told " + rep.State)
		return nil
	}
	t.Cleanup(func() { volReportFn = prev })
	return r
}

func (r *detachRig) note(what string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.trail = append(r.trail, what)
}

func (r *detachRig) answers(guest func(op string) (volGuestResp, bool)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.guest = guest
}

// wentBy is what was asked and told since the last time.
func (r *detachRig) wentBy() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	got := r.trail
	r.trail = nil
	return got
}

func (r *detachRig) wantTrail(want ...string) {
	r.t.Helper()
	if got := r.wentBy(); !slices.Equal(got, want) {
		r.t.Errorf("what happened, in order:\n got %q\nwant %q", got, want)
	}
}

// command runs one as the control plane sends it: its answer, and why it failed.
func (r *detachRig) command(op, payload string) (answer map[string]any, why string) {
	r.t.Helper()
	res, why, ok := handleVolCommand(context.Background(), hostCommand{ID: "cmd_detach", Op: op, Payload: json.RawMessage(payload)})
	if !ok {
		r.t.Fatalf("%s is nobody's", op)
	}
	answer, _ = res.(map[string]any)
	return answer, why
}

func (r *detachRig) detach(more string) (answer map[string]any, why string) {
	r.t.Helper()
	return r.command("volume.unmount", `{"sandboxId":"`+detachSbx+`","mountId":"`+detachVol+`"`+more+`}`)
}

func (r *detachRig) hasDisk() bool {
	r.ch.mu.Lock()
	defer r.ch.mu.Unlock()
	return slices.Contains(r.ch.named, detachDisk)
}

const thrownAway = `,"commit":false`

// What a detach goes through, when all goes well. In this order: each step is what makes the
// next one safe.
var (
	detachSaves  = []string{"vol_busy", "vol_unmount /vm_detach", "vm_detach commit", "remove " + detachDisk, "vm_detach close", "told unmounted"}
	detachDrops  = []string{"vm_detach hold", "vol_busy", "vol_unmount /vm_detach", "remove " + detachDisk, "vm_detach close thrown away", "told unmounted"}
	detachUnheld = "vm_detach hold" // the hold of its commits ends with a detach that is refused
)

// A detach is done once the guest has unmounted the volume, its last writes are saved, the
// hypervisor's config does not name its disk any more, and the volume daemon has answered
// the close. Before that it is either refused, with nothing changed, or half done: it says
// so, and is sent again until it is done.
func TestADetachIsDoneOnceTheDiskIsOutAndTheCloseIsAnswered(t *testing.T) {
	busy := func(op string) (volGuestResp, bool) {
		if op != "vol_busy" {
			return volGuestResp{OK: true}, false
		}
		return volGuestResp{OK: true, Holders: []vold.Holder{{Pid: 7, Comm: "db", Kind: "fd"}}}, false
	}
	busyAtLast := func(op string) (volGuestResp, bool) {
		if op != "vol_unmount" {
			return volGuestResp{OK: true}, false
		}
		return volGuestResp{Error: "volume_busy", Holders: []vold.Holder{{Pid: 7, Comm: "db", Kind: "fd"}}}, false
	}
	gone := func(op string) (volGuestResp, bool) { return volGuestResp{OK: true}, op == "vol_unmount" }
	say := func(body string) func(r *detachRig) {
		return func(r *detachRig) { r.ch.info = func(w http.ResponseWriter) { _, _ = w.Write([]byte(body)) } }
	}
	closes := func(answer func(w http.ResponseWriter, m *vold.MountInfo)) func(r *detachRig) {
		return func(r *detachRig) { r.vold.answer = answer }
	}
	lost := func(w http.ResponseWriter, m *vold.MountInfo) {
		m.MountID = ""
		voldDies(w)
	}
	for name, c := range map[string]struct {
		but   func(r *detachRig) // how it is otherwise than usual
		more  string             // of the command
		code  string             // of its answer; none: it is done
		half  bool               // and the guest has unmounted it
		trail []string
	}{
		"all goes well":                    {trail: detachSaves},
		"its last writes are thrown away":  {more: thrownAway, trail: detachDrops},
		"its guest does not let it go yet": {but: func(r *detachRig) { r.ch.hangs = true }, trail: detachSaves},

		// Its guest has not unmounted it: nobody takes its disk.
		"a program uses it":                     {but: func(r *detachRig) { r.guest = busy }, code: "volume_busy", trail: detachSaves[:1]},
		"a program uses it at the last moment":  {but: func(r *detachRig) { r.guest = busyAtLast }, code: "volume_busy", trail: detachSaves[:2]},
		"its guest does not answer":             {but: func(r *detachRig) { r.guest = gone }, code: errGuestUnavailable, trail: detachSaves[:2]},
		"a program uses it, at a later try":     {but: func(r *detachRig) { r.guest = busy }, more: `,"unmounted":true`, code: "volume_busy", trail: detachSaves[:1]},
		"its guest does not answer a later try": {but: func(r *detachRig) { r.guest = gone }, more: `,"unmounted":true`, code: errGuestUnavailable, trail: detachSaves[:2]},
		"thrown away, but a program uses it": {but: func(r *detachRig) { r.guest = busy }, more: thrownAway, code: "volume_busy",
			trail: append(slices.Clone(detachDrops[:2]), detachUnheld)},

		// The hypervisor still has its disk, or does not say: the next reboot of the guest opens it.
		"its disk stays": {but: func(r *detachRig) { r.ch.refuses = true }, code: "volume_unavailable", half: true, trail: detachSaves[:4]},
		"its disk stays, and its last writes are thrown away": {but: func(r *detachRig) { r.ch.refuses = true }, more: thrownAway, code: "volume_unavailable", half: true,
			trail: detachDrops[:5]},
		"its disk stays, and its last commit failed": {but: func(r *detachRig) { r.ch.refuses, r.vold.commitFails = true, true }, code: "volume_unavailable", half: true,
			trail: detachSaves[:4]},
		"its disk stays, though its removal was answered with yes": {but: func(r *detachRig) { r.ch.refuses, r.ch.lies = true, true }, code: "volume_unavailable", half: true,
			trail: detachSaves[:4]},
		"its disk is out, though its removal was answered with an error": {but: func(r *detachRig) { r.ch.lies = true }, trail: detachSaves},
		"an answer of the hypervisor that is empty":                      {but: say(""), code: "volume_unavailable", half: true, trail: detachSaves[:3]},
		"an answer of the hypervisor that says nothing":                  {but: say("{}"), code: "volume_unavailable", half: true, trail: detachSaves[:3]},
		"an answer of the hypervisor that is cut off": {but: say(`{"config":{"disks":[{"id":"_disk0"}]},"device_tree":{"_disk0":{"id":"_di`),
			code: "volume_unavailable", half: true, trail: detachSaves[:3]},
		"no answer of the hypervisor": {but: func(r *detachRig) {
			r.ch.info = func(w http.ResponseWriter) { http.Error(w, "", http.StatusInternalServerError) }
		}, code: "volume_unavailable", half: true, trail: detachSaves[:3]},

		// Its disk is out, and the volume may still be open.
		"no answer to its close": {but: closes(func(w http.ResponseWriter, _ *vold.MountInfo) {
			http.Error(w, `{"error":"busy"}`, http.StatusInternalServerError)
		}), code: "volume_unavailable", half: true, trail: detachSaves[:5]},
		"a close that is under way still": {but: closes(func(w http.ResponseWriter, m *vold.MountInfo) {
			m.Closed = true
			http.Error(w, `{"error":"its device has not stopped"}`, http.StatusInternalServerError)
		}), code: "volume_unavailable", half: true, trail: detachSaves[:5]},

		// Its last writes.
		"its last commit failed": {but: func(r *detachRig) {
			r.vold.commitFails = true
			r.vold.answer = func(w http.ResponseWriter, m *vold.MountInfo) {
				m.Closed = true
				_ = json.NewEncoder(w).Encode(vold.CloseResult{DirtyBytes: 4096})
			}
		}, code: "commit_failed", trail: append(slices.Clone(detachSaves[:5]), "told unflushed")},
		"its last commit failed, and was made by the time of the close": {but: func(r *detachRig) { r.vold.commitFails = true }, trail: detachSaves},
		"something was written after its last commit": {but: closes(func(w http.ResponseWriter, m *vold.MountInfo) {
			m.Closed = true
			_ = json.NewEncoder(w).Encode(vold.CloseResult{DirtyBytes: 4096})
		}), code: "commit_failed", trail: append(slices.Clone(detachSaves[:5]), "told unflushed")},
		// The daemon dies in the close, and the next one does not have the mount: what became
		// of writes that were not saved is in its own report.
		"its last commit failed, and the mount is lost": {but: func(r *detachRig) { r.vold.commitFails, r.vold.answer = true, lost },
			code: "commit_failed", trail: detachSaves[:5]},
		"its last commit was made, and the mount is lost": {but: closes(lost), trail: detachSaves},

		// Others were faster.
		"its VM ends before its disk is out": {but: func(r *detachRig) {
			r.ch.info = func(w http.ResponseWriter) {
				vmsMu.Lock()
				delete(vms, detachSbx)
				vmsMu.Unlock()
				http.Error(w, "", http.StatusInternalServerError)
			}
		}, trail: append(slices.Clone(detachSaves[:3]), detachSaves[4:]...)},
		"its guest has thrown the disk out itself": {but: func(r *detachRig) { r.ch.there = []string{"_disk0"} },
			trail: append(slices.Clone(detachSaves[:3]), detachSaves[4:]...)},
		"it was closed already, its disk is still there":      {but: func(r *detachRig) { r.vold.mounts = nil }, trail: detachSaves[3:4]},
		"it was closed already, its disk is there and stays":  {but: func(r *detachRig) { r.vold.mounts, r.ch.refuses = nil, true }, code: "volume_unavailable", half: true, trail: detachSaves[3:4]},
		"it was closed already, and its disk is out":          {but: func(r *detachRig) { r.vold.mounts, r.ch.named, r.ch.there = nil, r.ch.named[:1], r.ch.there[:1] }},
		"it is closed, and the daemon still saves its writes": {but: func(r *detachRig) { r.vold.mounts[0].Closed = true }, trail: append([]string{"vm_detach commit without a freeze"}, detachSaves[3:]...)},
		"a disk of another of its openings is there as well": {but: func(r *detachRig) {
			r.ch.named, r.ch.there = append(r.ch.named, "vol-vm_detach-g0", "vol-vm_detachother-g1"), append(r.ch.there, "vol-vm_detach-g0", "vol-vm_detachother-g1")
		}, trail: slices.Insert(slices.Clone(detachSaves), 3, "remove vol-vm_detach-g0")},
	} {
		t.Run(name, func(t *testing.T) {
			r := newDetachRig(t)
			if c.but != nil {
				c.but(r)
			}
			res, why := r.detach(c.more)
			code, _ := res["code"].(string)
			if code != c.code || (why != "") != (c.code != "") || (res["unmounted"] == true) != c.half {
				t.Fatalf("answered %v, %q; want %q, half done=%v", res, why, c.code, c.half)
			}
			r.wantTrail(c.trail...)
			if c.half && res["retryable"] != true {
				t.Error("it is not said that it can be sent again")
			}
			if late := volBeginAttach(detachVol); (late == nil) != (c.code == "" || c.half) {
				t.Errorf("an attach of it that comes late is let through=%v", late != nil)
			}
			if c.code == "" && isTracked(detachSbx) && r.hasDisk() && slices.Contains(r.ch.there, detachDisk) {
				t.Error("done, and the disk is still there")
			}
			if !c.half {
				return
			}
			// As the control plane sends it again, once nothing is in its way any more.
			r.answers(nil)
			r.ch.set(func() { r.ch.refuses, r.ch.lies, r.ch.info = false, false, nil })
			r.vold.mu.Lock()
			r.vold.commitFails, r.vold.answer = false, nil
			r.vold.mu.Unlock()
			if res, why := r.detach(c.more + `,"unmounted":true`); why != "" {
				t.Fatalf("sent again: %v, %q", res, why)
			}
			if r.hasDisk() || len(r.vold.mounts) > 0 {
				t.Errorf("done, with the disk in the VM=%v and %d mounts open", r.hasDisk(), len(r.vold.mounts))
			}
		})
	}
}

// A VM that this agent has not adopted may go on writing all the same, and its disk cannot
// be taken out: the detach changes nothing until the VM is adopted, or has ended.
func TestADetachFromAVMThatCannotBeReachedChangesNothing(t *testing.T) {
	detach := func(v untrackedVM) (map[string]any, string) {
		res, why, _ := handleVolCommand(context.Background(), hostCommand{ID: "cmd_untrackeddetach", Op: "volume.unmount",
			Payload: json.RawMessage(`{"sandboxId":"` + v.id + `","mountId":"vm_` + v.id + `"}`)})
		r, _ := res.(map[string]any)
		return r, why
	}
	for name, state := range map[string]func(t *testing.T, v untrackedVM){
		"held for recovery": func(*testing.T, untrackedVM) {},
		"not known at all":  func(_ *testing.T, v untrackedVM) { dropPending(v.id) },
		"its socket gone":   func(t *testing.T, v untrackedVM) { v.loseSocket(t) },
		"being ended, and its hypervisor answers": func(t *testing.T, v untrackedVM) {
			answeringCH(t, v, "Running")
			withDeafKill(t)
			v.failedEnd(t)
		},
	} {
		t.Run(name, func(t *testing.T) {
			v := newUntrackedVM(t, "sbx_untrackeddetach", true)
			forgetAttachState("vm_" + v.id)
			t.Cleanup(func() { forgetAttachState("vm_" + v.id) })
			state(t, v)
			if r, why := detach(v); r["code"] != "volume_unavailable" || r["retryable"] != true || r["unmounted"] != nil || why == "" || len(v.calls()) != 0 {
				t.Fatalf("answered %v, %q, volume calls %v", r, why, v.calls())
			}
			v.endByItself(t)
			dropEndings()
			dropPending(v.id)
			if r, why := detach(v); why != "" || !strings.HasSuffix(strings.Join(v.calls(), ","), "close") {
				t.Fatalf("after the VM ended: %v, %q, volume calls %v", r, why, v.calls())
			}
		})
	}
	t.Run("held, and its hypervisor answers by now", func(t *testing.T) {
		v := newUntrackedVM(t, "sbx_untrackedanswers", true)
		forgetAttachState("vm_" + v.id)
		t.Cleanup(func() { forgetAttachState("vm_" + v.id) })
		handlerTestCP(t)
		answeringCH(t, v, "Running")
		if r, why := detach(v); why != "" || !isTracked(v.id) || isPendingRecovery(v.id) {
			t.Fatalf("answered %v, %q; adopted=%v held=%v", r, why, isTracked(v.id), isPendingRecovery(v.id))
		}
		if _, asked := v.asked.Load("vol_unmount"); !asked || !slices.Equal(v.disks.named, []string{"_disk0"}) {
			t.Fatalf("its guest was asked=%v, its disks are %v", asked, v.disks.named)
		}
	})
}

// A share is no disk. Its guest is asked for it whoever has adopted the VM.
func TestAShareOfAVMThatIsNotAdoptedIsTakenOutOfItsGuest(t *testing.T) {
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
		t.Fatalf("its guest refused: %v, asked %d times, shares still served: %d", err, asked, len(volSharesOf(v.id)))
	}
	busy = false
	if err := detach(); err != nil || asked != 2 || len(volSharesOf(v.id)) != 0 {
		t.Fatalf("%v, its guest asked %d times, shares still served: %d", err, asked, len(volSharesOf(v.id)))
	}
}

// opens has the daemon open volumes, and the guest find their disks.
func (r *detachRig) opens() {
	r.t.Helper()
	node := anyBlockNode(r.t)
	var st unix.Stat_t
	if err := unix.Stat(node, &st); err != nil {
		r.t.Fatal(err)
	}
	r.vold.device = &vold.Device{NodePath: node, Major: unix.Major(uint64(st.Rdev)), Minor: unix.Minor(uint64(st.Rdev))}
	prev := ensureGuestProbe
	ensureGuestProbe = func(context.Context, string) (bool, []string, error) { return true, []string{vold.GuestCap}, nil }
	r.t.Cleanup(func() { ensureGuestProbe = prev })
}

// halfOut: a volume was detached whose disk the guest has not let go.
func (r *detachRig) halfOut() {
	r.t.Helper()
	r.ch.set(func() {
		r.ch.named, r.ch.there = append(r.ch.named, "vol-vm_before-g1"), append(r.ch.there, "vol-vm_before-g1")
		r.ch.hangs = true
	})
	if err := volRemoveDisk(r.ch.sock, "vol-vm_before-g1"); err != nil {
		r.t.Fatal(err)
	}
	r.wentBy()
}

const attachNext = `{"sandboxId":"` + detachSbx + `","mount":{"mountId":"vm_next","volumeId":"vol_next","generation":1,"mountPath":"/next","commit":{"commitId":"vc_next","imageSha":"img_next"}}}`

// A guest lets disks in and out one after another. While it has not let go of one, it finds
// no new one, and each try would leave one more behind: an attach is refused before it
// opens anything, with what the caller can do about it.
func TestAnAttachWaitsUntilTheGuestHasLetGoOfADisk(t *testing.T) {
	r := newDetachRig(t)
	r.opens()
	r.halfOut()
	res, why := r.command("volume.mount", attachNext)
	if res["code"] != "volume_busy" || res["retryable"] != true || !strings.Contains(why, "stop and start the sandbox") {
		t.Fatalf("answered %v, %q", res, why)
	}
	r.wantTrail()
	r.ch.set(func() { r.ch.info = func(w http.ResponseWriter) { _, _ = w.Write([]byte("{}")) } })
	if _, why := r.command("volume.mount", attachNext); !strings.Contains(why, "does not say which disks") {
		t.Fatalf("with a hypervisor that does not say: %q", why)
	}
	r.wantTrail()
	// It lets go while the attach waits.
	asked := 0
	volLetGoWait = time.Minute
	r.ch.set(func() {
		r.ch.info = func(w http.ResponseWriter) {
			if asked++; asked == 3 {
				r.ch.hangs, r.ch.there, r.ch.info = false, slices.Clone(r.ch.named), nil
			}
			r.ch.says(w)
		}
	})
	if res, why := r.command("volume.mount", attachNext); why != "" || res["deviceId"] != "vol-vm_next-g1" {
		t.Fatalf("once it has let go: %v, %q", res, why)
	}
	r.wantTrail("vm_next open", "add vol-vm_next-g1", "vol_mount /next")
}

// An attach that fails leaves neither its disk in the VM nor its opening in the daemon, also
// one that does not answer at first.
func TestAnAttachThatFailsLeavesNothingBehind(t *testing.T) {
	r := newDetachRig(t)
	r.opens()
	r.answers(func(op string) (volGuestResp, bool) {
		return volGuestResp{OK: op != "vol_mount", Error: "mount_failed", Stderr: "/next is already a mount point"}, false
	})
	unanswered := true
	r.vold.answer = func(w http.ResponseWriter, m *vold.MountInfo) {
		if unanswered {
			unanswered = false
			http.Error(w, `{"error":"busy"}`, http.StatusInternalServerError)
			return
		}
		m.MountID = "" // it is no more
		_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: true})
	}
	if res, why := r.command("volume.mount", attachNext); res["code"] != "mount_path_in_use" {
		t.Fatalf("answered %v, %q", res, why)
	}
	r.wantTrail("vm_next open", "add vol-vm_next-g1", "vol_mount /next", "remove vol-vm_next-g1", "vm_next close thrown away", "vm_next close thrown away")
	if len(r.vold.mounts) != 1 || len(r.ch.there) != 2 {
		t.Fatalf("%d mounts are open, the VM has the disks %v", len(r.vold.mounts), r.ch.there)
	}
}

// A pull puts the disk of the new head in before the old one comes out. The guest has the new
// one then, should it not let go of the old one; and if it cannot have the new one, the old
// one is still there.
func TestAPullNeverLeavesTheGuestWithoutADisk(t *testing.T) {
	head := vold.CommitRef{CommitID: "vc_next", ImageSha: "img_next"}
	const next = "vol-vm_detach-g2"
	swap := []string{"vol_busy", "vol_unmount /vm_detach", "vm_detach commit", "vm_detach open", "add " + next, "vol_mount /vm_detach"}
	pull := func(r *detachRig) error {
		_, err := volPull(context.Background(), detachSbx, detachVol, &head)
		return err
	}
	t.Run("its guest does not let go of the old one", func(t *testing.T) {
		r := newDetachRig(t)
		r.opens()
		r.ch.hangs = true
		if err := pull(r); err != nil {
			t.Fatal(err)
		}
		got := r.wentBy()
		slices.Sort(got[len(swap):]) // the old one goes while the new one is told
		if want := append(slices.Clone(swap), "remove "+detachDisk, "told mounted", "vm_detach close thrown away"); !slices.Equal(got, want) {
			t.Fatalf("what happened, in order:\n got %q\nwant %q", got, want)
		}
		// The next one waits for the guest, and changes nothing until then.
		head.CommitID, head.ImageSha = "vc_later", "img_later"
		if err := pull(r); !errors.Is(err, errVolNotLetGo) {
			t.Fatalf("the next one: %v", err)
		}
		r.wantTrail("vol_busy")
		// Nobody holds the mount, so none is to be named.
		cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(vold.HeadResp{Head: head})
		}))
		prev := cpURL
		cpURL = cp.URL
		t.Cleanup(func() { cpURL = prev; cp.Close() })
		if _, err := volPullView(context.Background(), detachSbx, detachVol); err != errVolNotLetGo {
			t.Fatalf("the next one of a view: %v", err)
		}
	})
	t.Run("a read-only one is there until the new one is in", func(t *testing.T) {
		r := newDetachRig(t)
		r.opens()
		r.vold.mounts[0].ReadOnly = true
		if err := pull(r); err != nil {
			t.Fatal(err)
		}
		if got, want := r.wentBy()[:5], []string{"vol_busy", "vm_detach open", "add " + next, "vol_unmount /vm_detach", "vol_mount /vm_detach"}; !slices.Equal(got, want) {
			t.Fatalf("what happened, in order:\n got %q\nwant %q", got, want)
		}
		if r.hasDisk() || len(r.vold.mounts) != 1 || r.vold.mounts[0].Generation != 2 {
			t.Fatalf("the old disk is there=%v, open are %+v", r.hasDisk(), r.vold.mounts)
		}
	})
	t.Run("a read-only one stays when the new disk cannot go in", func(t *testing.T) {
		r := newDetachRig(t)
		r.opens()
		r.vold.mounts[0].ReadOnly, r.ch.refuses = true, true
		if err := pull(r); err == nil {
			t.Fatal("it says that it worked")
		}
		r.wantTrail("vol_busy", "vm_detach open", "add "+next, "vol_mount /vm_detach", "vm_detach close thrown away")
	})
	t.Run("its guest cannot have the new one", func(t *testing.T) {
		r := newDetachRig(t)
		r.opens()
		fails := true
		r.answers(func(op string) (volGuestResp, bool) {
			ok := op != "vol_mount" || !fails
			fails = fails && op != "vol_mount"
			return volGuestResp{OK: ok, Error: "device_not_found"}, false
		})
		if err := pull(r); err == nil {
			t.Fatal("it says that it worked")
		}
		r.wantTrail(append(slices.Clone(swap), "vol_mount /vm_detach", "remove "+next, "vm_detach close thrown away")...)
		if !r.hasDisk() || len(r.vold.mounts) != 1 || r.vold.mounts[0].Generation != 1 {
			t.Fatalf("the old disk is there=%v, open are %+v", r.hasDisk(), r.vold.mounts)
		}
	})
}

// What a guest has of a disk that was taken out is in its memory: a VM restored from that
// could never take a disk again. The stop keeps the disk only.
func TestAStopWithADiskHalfOutSavesNoMemory(t *testing.T) {
	for name, c := range map[string]struct {
		but    func(d *diskCH)
		memory bool
	}{
		"every disk is in or out":         {memory: true},
		"its guest has not let go of one": {but: func(d *diskCH) { d.there = append(d.there, "vol-vm_before-g1") }},
		"its hypervisor does not say": {but: func(d *diskCH) {
			d.info = func(w http.ResponseWriter) { http.Error(w, "", http.StatusInternalServerError) }
		}},
	} {
		t.Run(name, func(t *testing.T) {
			quickLetGo(t)
			v := newUntrackedVM(t, "sbx_halfout", false)
			v.trackFull(t)
			snapshottingCH(t, "")
			if c.but != nil {
				c.but(v.disks)
			}
			if done, state, why := answer(t, v.id, "sandbox.stop", ""); !done || state != "stopped" {
				t.Fatalf("done=%v, state %v, %q", done, state, why)
			}
			v.wantGone(t)
			if got := strings.Join(v.calls(), ","); !strings.HasSuffix(got, "close") {
				t.Errorf("volume calls %q", got)
			}
			if saved, known := stopMemorySaved(v.jail); saved != c.memory || !known {
				t.Errorf("there is a memory image=%v (known=%v), want %v", saved, known, c.memory)
			}
		})
	}
}

// An image that has such a disk nevertheless, of an earlier agent or from the moment before
// a stop, is not used: not by a start, not by a clone. The same goes for one that does not
// say.
func TestAMemoryImageWithADiskHalfOutIsNotUsed(t *testing.T) {
	has := []string{"_disk0", "vol-vm_data-g1"}
	metas := []volMeta{{Mount: vold.VolMount{MountID: "vm_data", MountPath: "/data", Generation: 1}, Portable: true}}
	setVoldClient(t, nil)
	wait := volResumeDaemonWait
	volResumeDaemonWait = 10 * time.Millisecond
	t.Cleanup(func() { volResumeDaemonWait = wait })
	for name, c := range map[string]struct {
		named, there []string
		cut          string // this file of it
		why          string // a start does not use it; the last one has nothing against the image itself
	}{
		"a disk half out":         {named: has, there: append(slices.Clone(has), "vol-vm_before-g1"), why: "(vol-vm_before-g1) of volumes that were detached"},
		"a disk nobody knows":     {named: append(slices.Clone(has), "vol-vm_before-g1"), there: append(slices.Clone(has), "vol-vm_before-g1"), why: "(vol-vm_before-g1) that vol-meta.json does not name"},
		"it does not say, state":  {named: has, there: has, cut: "state.json", why: "does not say"},
		"it does not say, config": {named: has, there: has, cut: "config.json", why: "does not say"},
		"only what it should":     {named: has, there: has, why: "volume daemon"},
	} {
		t.Run(name, func(t *testing.T) {
			snap := writeVolMetas(t, metas)
			writeImage(t, snap, c.named, c.there)
			if c.cut != "" {
				if err := os.Truncate(filepath.Join(snap, c.cut), 30); err != nil {
					t.Fatal(err)
				}
			}
			if cold, why := volPrepareForRestore(context.Background(), "sbx_halfout", snap); !cold || !strings.Contains(why, c.why) {
				t.Errorf("a start: cold=%v, %q; want %q", cold, why, c.why)
			}
		})
	}
	for name, c := range map[string]struct {
		named, there []string
		cut          bool
		want         error
	}{
		"a disk half out": {named: has[:1], there: append(slices.Clone(has[:1]), "vol-vm_before-g1"), want: errMemoryCloneVolume},
		"a volume":        {named: has, there: has, want: errMemoryCloneVolume},
		"it does not say": {named: has[:1], there: has[:1], cut: true, want: errMemoryCloneVolume},
		"none":            {named: has[:1], there: has[:1]},
	} {
		t.Run("a clone, "+name, func(t *testing.T) {
			withMemcloneRoot(t)
			jail := stoppedSource(t, "sbx_halfoutsrc", stopSnapMeta{IP: "10.0.0.7", Mac: "02:00:0a:00:00:07"})
			writeImage(t, filepath.Join(jail, "stop-snap"), c.named, c.there)
			if c.cut {
				if err := os.Truncate(filepath.Join(jail, "stop-snap", "state.json"), 30); err != nil {
					t.Fatal(err)
				}
			}
			if _, _, err := pinStopImage("sbx_halfoutsrc", "sbx_halfoutchild"); !errors.Is(err, c.want) {
				t.Errorf("%v, want %v", err, c.want)
			}
		})
	}
	t.Run("a template", func(t *testing.T) {
		r := newDetachRig(t)
		if _, err := snapshotTemplate(detachSbx, "tpl_halfout", false, false, false, false); err == nil || !strings.Contains(err.Error(), "the builder has volumes' disks") {
			t.Errorf("%v", err)
		}
		_ = r
	})
}

// A detach that goes on fails every two minutes until the guest lets go. It pages once.
func TestADetachThatGoesOnDoesNotPageAgain(t *testing.T) {
	for payload, want := range map[string]bool{`{"unmounted":true}`: true, `{"unmounted":false}`: false, `{}`: false, `x`: false} {
		if got := isDetachGoingOn("volume.unmount", json.RawMessage(payload)); got != want {
			t.Errorf("%s: %v", payload, got)
		}
	}
	if isDetachGoingOn("volume.mount", json.RawMessage(`{"unmounted":true}`)) {
		t.Error("an attach is no detach")
	}
	if b, err := os.ReadFile("main.go"); err != nil || !strings.Contains(string(b), "!isDetachGoingOn(c.Op, c.Payload)") {
		t.Errorf("the page gate does not ask (%v)", err)
	}
}
