package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"golang.org/x/sys/unix"
)

// closeLeft is a look of the agent at the daemon's list (startVolSupervisor), a minute
// after the last one, with all that it starts.
func closeLeft() {
	volCloseLeftMu.Lock()
	for id := range volCloseLeftNext {
		volCloseLeftNext[id] = time.Now()
	}
	volCloseLeftMu.Unlock()
	closeLeftNow()
}

// closeLeftNow is that look at once.
func closeLeftNow() {
	volCloseLeft(volAllMounts())
	for range cap(volCloseLeftSlots) {
		volCloseLeftSlots <- struct{}{}
	}
	for range cap(volCloseLeftSlots) {
		<-volCloseLeftSlots
	}
}

// mountsVold is a stand-in daemon that holds these mounts, and notes what is asked of
// each. An answer of its own makes a close something else than done, with nothing left.
type mountsVold struct {
	mu     sync.Mutex
	mounts []vold.MountInfo
	calls  []string
	device *vold.Device // of what is opened; none: it opens nothing
	answer func(w http.ResponseWriter, m *vold.MountInfo)
	hold   func(r *http.Request, action string) // before it acts; not at all if its caller has gone by then
	silent bool                                 // to every question but a close
	// commitFails: no commit is made. note is told of each call.
	commitFails bool
	note        func(call string)
}

// voldDies is an answer that never comes: the daemon ends in the middle of the call.
func voldDies(w http.ResponseWriter) {
	if c, _, err := w.(http.Hijacker).Hijack(); err == nil {
		_ = c.Close()
	}
}

func openMount(sandboxID, id string, gen int) vold.MountInfo {
	m := vold.MountInfo{MountPath: "/" + id}
	m.MountID, m.SandboxID, m.Generation = id, sandboxID, gen
	return m
}

func newMountsVold(t *testing.T, mounts ...vold.MountInfo) *mountsVold {
	t.Helper()
	v := &mountsVold{mounts: mounts}
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(v.serve)}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	setVoldClient(t, vold.NewClient(sock))
	for _, m := range mounts {
		noteTeardownSandbox(t, m.SandboxID)
	}
	return v
}

func (v *mountsVold) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	id, action, _ := strings.Cut(strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/v1/mounts"), "/"), "/")
	var req struct {
		Gen                       int
		Opts                      vold.CommitOpts
		Orphan, NoGuest, KeepView bool
		Discard                   bool
		vold.MountSpec
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	if gen, err := strconv.Atoi(r.URL.Query().Get("gen")); err == nil {
		req.Gen = gen
	}
	v.mu.Lock()
	hold := v.hold
	v.mu.Unlock()
	if hold != nil {
		if hold(r, action); r.Context().Err() != nil {
			return
		}
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if r.URL.Path == "/v1/open" && v.device != nil {
		m := openMount(req.SandboxID, req.MountID, req.Generation)
		m.ReadOnly, m.View, m.Device = req.ReadOnly, req.View, *v.device
		m.Device.CHID, m.Device.Serial, _ = vold.DeviceNames(req.MountID, req.Generation, "")
		v.mounts = append(v.mounts, m)
		v.called(m.MountID + " open")
		_ = json.NewEncoder(w).Encode(m)
		return
	}
	i := slices.IndexFunc(v.mounts, func(m vold.MountInfo) bool { return m.MountID == id && (req.Gen == 0 || req.Gen == m.Generation) })
	if action == "" && v.silent {
		http.Error(w, `{"error":"busy"}`, http.StatusInternalServerError)
		return
	}
	switch {
	case id == "":
		_ = json.NewEncoder(w).Encode(v.mounts)
		return
	case i < 0:
		http.Error(w, `{"error":"no such mount"}`, http.StatusNotFound)
		return
	case action == "":
		_ = json.NewEncoder(w).Encode(v.mounts[i])
		return
	}
	call := id + " " + action
	for what, asked := range map[string]bool{" without a freeze": req.Opts.NoFreeze, " orphan": req.Orphan, " kept for a resume": req.KeepView, " thrown away": req.Discard} {
		if asked {
			call += what
		}
	}
	v.called(call)
	switch {
	case action == "commit" && v.commitFails:
		http.Error(w, `{"error":"no answer from the store"}`, http.StatusInternalServerError)
	case action == "commit":
		_ = json.NewEncoder(w).Encode(vold.CommitResult{Outcome: "noop"})
	case action == "close" && v.answer != nil:
		v.answer(w, &v.mounts[i])
		v.mounts = slices.DeleteFunc(v.mounts, func(m vold.MountInfo) bool { return m.MountID == "" })
	case action == "close":
		v.mounts = slices.Delete(v.mounts, i, i+1)
		_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: true})
	default:
		_, _ = w.Write([]byte(`{}`))
	}
}

func (v *mountsVold) called(call string) {
	v.calls = append(v.calls, call)
	if v.note != nil {
		v.note(call)
	}
}

// asked is every call since the last time, in no order: the mounts of a sandbox are
// handled side by side.
func (v *mountsVold) asked() []string {
	v.mu.Lock()
	defer v.mu.Unlock()
	got := v.calls
	v.calls = nil
	slices.Sort(got)
	return got
}

func (v *mountsVold) wantAsked(t *testing.T, want ...string) {
	t.Helper()
	if got := v.asked(); !slices.Equal(got, want) {
		t.Fatalf("asked of the daemon: %q, want %q", got, want)
	}
}

// Whatever left a volume open, it is closed once no VM of its sandbox is here any more:
// its last writes are committed, and the next sandbox can have it.
func TestVolumesThatNoVMHasAreClosed(t *testing.T) {
	const id, other = "sbx_left", "sbx_leftother"
	withStopMemoryJail(t, id)
	open := func(t *testing.T) (*mountsVold, func() map[string]vold.MountReport) {
		view := openMount(id, "vm_view", 1)
		view.ReadOnly, view.View = true, true
		saving := openMount(id, "vm_saving", 1)
		saving.Closed = true // nothing reaches it, and the daemon still saves its writes
		return newMountsVold(t, openMount(id, "vm_left", 3), view, saving), recordVolReports(t)
	}
	for name, c := range map[string]struct{ stop, view string }{
		"nothing to resume":       {`{"disk_only":true}`, "vm_view close"},
		"a memory image is there": {`{}`, "vm_view close kept for a resume"},
	} {
		t.Run(name, func(t *testing.T) {
			v, reports := open(t)
			writeRestoreTestFile(t, filepath.Join(jailDirFor(id), "stop-snap", "stop-meta.json"), c.stop)
			closeLeft()
			v.wantAsked(t, "vm_left close", "vm_left commit without a freeze", c.view)
			for _, mount := range []string{"vm_left", "vm_view"} {
				if r := reports()[mount]; r.State != "unmounted" {
					t.Errorf("%s reported %+v", mount, r)
				}
			}
			closeLeft()
			v.wantAsked(t)
		})
	}
	t.Run("its sandbox is gone", func(t *testing.T) {
		v := newMountsVold(t, openMount(other, "vm_left", 1))
		recordVolReports(t)
		closeLeft()
		v.wantAsked(t, "vm_left close orphan", "vm_left commit without a freeze")
	})
	t.Run("its VM may still run", func(t *testing.T) {
		v, reports := open(t)
		volBootMu.Lock()
		volBootDisks[id] = []volBootDisk{{Mount: vold.VolMount{MountID: "vm_left", MountPath: "/data", Generation: 1}}}
		volBootMu.Unlock()
		volKeepWithVM(id)
		v.wantAsked(t)
		if r := reports(); len(r) != 1 || r["vm_left"].State != "unflushed" || r["vm_left"].Error != volHeldByVM {
			t.Errorf("held for it: %+v, want the one mount that it can write to", r)
		}
		if disks := volDiskSpecs(id, 1); len(disks) != 0 {
			t.Errorf("the next boot, without volumes, is given %v", disks)
		}
	})
	for name, has := range map[string]func(t *testing.T) (over func()){
		"a command":                    func(*testing.T) func() { markSandboxBusy(id); return func() { clearSandboxBusy(id) } },
		"a start, a stop or a restore": func(*testing.T) func() { return lockSnapLifecycle(id) },
		"a VM": func(t *testing.T) func() {
			track(t, id, &vmEntry{})
			return func() { vmsMu.Lock(); untrackVM(id); vmsMu.Unlock() }
		},
		"a VM that is held": func(*testing.T) func() { addPending(id, &pendingVM{}); return func() { dropPending(id) } },
		"a VM that nothing tells of but its process": func(t *testing.T) func() {
			cmd := startFakeCH(t, jailDirFor(id), withVCPU)
			return func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }
		},
	} {
		t.Run(name+" has the sandbox", func(t *testing.T) {
			v, _ := open(t)
			over := has(t)
			closeLeft()
			v.wantAsked(t)
			over()
			closeLeft()
			if len(v.asked()) == 0 {
				t.Fatal("still open")
			}
		})
	}
	if !strings.Contains(funcBody(t, readSource(t, "vol_daemon.go"), "func startVolSupervisor("), "volCloseLeft(st.Mounts)") {
		t.Fatal("nobody looks")
	}
}

// A start from memory opens its volumes before it has a VM. One that fails closes them
// before it answers: the next start would open each a second time beside these.
func TestAFailedStartFromMemoryClosesItsVolumes(t *testing.T) {
	const id = "sbx_failsfrommemory"
	node := anyBlockNode(t)
	var st unix.Stat_t
	if err := unix.Stat(node, &st); err != nil {
		t.Fatal(err)
	}
	snap := filepath.Join(withStopMemoryJail(t, id), "stop-snap")
	writeRestoreTestFile(t, filepath.Join(snap, "stop-meta.json"), `{"tap":"pt-tap-fails","cpu":1,"ram_mb":512}`)
	metas, err := json.Marshal([]volMeta{
		{Mount: vold.VolMount{MountID: "vm_data", MountPath: "/data", Generation: 3}, Portable: true},
		{Mount: vold.VolMount{MountID: "vm_view", MountPath: "/view", Generation: 1, ReadOnly: true, View: true}, ReadOnly: true, View: true, Portable: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	writeRestoreTestFile(t, filepath.Join(snap, volMetaFile), string(metas))
	disks := []string{"_disk0", "vol-vm_data-g3", "vol-vm_view-g1"}
	writeImage(t, snap, disks, disks)
	installTapNetFake(t, 0).fail["createLink"] = errors.New("no bridge")
	v := newMountsVold(t)
	v.device = &vold.Device{NodePath: node, Major: unix.Major(uint64(st.Rdev)), Minor: unix.Minor(uint64(st.Rdev))}
	noteTeardownSandbox(t, id)
	reports := recordVolReports(t)
	send := volReportFn
	volReportFn = func(ctx context.Context, mountID string, r vold.MountReport) error {
		// On its way while the start fails: a close that does not wait for it is undone by it.
		for i := 0; i < 30 && r.State == "mounted" && reports()[mountID].State != "unmounted"; i++ {
			time.Sleep(10 * time.Millisecond)
		}
		return send(ctx, mountID, r)
	}
	if _, err := loadAndResume(id, nil); err == nil || !strings.Contains(err.Error(), "no bridge") {
		t.Fatalf("the start says %v", err)
	}
	// Its VM never ran: the next start can use the memory image, and the view as it was.
	v.wantAsked(t, "vm_data close", "vm_data open", "vm_view close kept for a resume", "vm_view open")
	for _, mount := range []string{"vm_data", "vm_view"} {
		if r := reports()[mount]; r.State != "unmounted" {
			t.Errorf("the last word on %s is %+v", mount, r)
		}
	}
}

// One that does not close is tried again, and not with every list of the daemon.
func TestAVolumeThatDoesNotCloseIsTriedOnceAMinute(t *testing.T) {
	const id = "sbx_leftopen"
	withStopMemoryJail(t, id)
	v := newMountsVold(t, openMount(id, "vm_stays", 2))
	v.answer = func(w http.ResponseWriter, _ *vold.MountInfo) {
		http.Error(w, `{"error":"timeout"}`, http.StatusInternalServerError)
	}
	reports := recordVolReports(t)
	for range 3 {
		closeLeftNow()
	}
	v.wantAsked(t, "vm_stays close", "vm_stays commit without a freeze")
	if r := reports()["vm_stays"]; r.State != "unflushed" || r.Error != volCloseUnanswered || r.Generation != 2 {
		t.Fatalf("reported %+v", r)
	}
	v.mu.Lock()
	v.answer = nil
	v.mu.Unlock()
	closeLeft()
	if r := reports()["vm_stays"]; r.State != "unmounted" {
		t.Fatalf("reported %+v after its close", r)
	}
}

// What a close came to is what the daemon says, and a volume goes to the next sandbox
// only once it says that nothing reaches it any more.
func TestAMountIsReportedAsItsCloseCameOut(t *testing.T) {
	const id, late, lateWait = "sbx_closes", "given up on, and done after that", 300 * time.Millisecond
	fails := func(w http.ResponseWriter) {
		http.Error(w, `{"error":"device did not stop","code":"commit_failed","retryable":true}`, http.StatusInternalServerError)
	}
	for name, c := range map[string]struct {
		answer  func(w http.ResponseWriter, m *vold.MountInfo)
		silent  bool
		state   string // "": the daemon reports it itself
		flushed bool   // as the memory image of a stop has it
		closed  bool   // of one that is not flushed: nothing reaches it any more
	}{
		"closed": {func(w http.ResponseWriter, m *vold.MountInfo) {
			m.MountID = ""
			_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: true})
		}, false, "unmounted", true, true},
		"closed, with writes to save": {func(w http.ResponseWriter, m *vold.MountInfo) {
			m.Closed = true
			_ = json.NewEncoder(w).Encode(vold.CloseResult{DirtyBytes: 5 << 20})
		}, false, "unflushed", false, true},
		"its device did not stop, and nothing is left": {func(w http.ResponseWriter, m *vold.MountInfo) {
			m.MountID = ""
			fails(w)
		}, false, "unmounted", true, true},
		"its device did not stop, with writes to save": {func(w http.ResponseWriter, m *vold.MountInfo) {
			m.Closed = true
			fails(w)
		}, false, "unflushed", false, true},
		"it was closed before": {func(w http.ResponseWriter, m *vold.MountInfo) {
			m.MountID = ""
			http.Error(w, `{"error":"no such mount"}`, http.StatusNotFound)
		}, false, "", true, true},
		late: {func(_ http.ResponseWriter, m *vold.MountInfo) {
			time.Sleep(2 * lateWait)
			m.MountID = ""
		}, false, "", true, true},
		"the daemon died in it, and the next one does not have it": {func(w http.ResponseWriter, m *vold.MountInfo) {
			m.MountID = ""
			voldDies(w)
		}, false, "", true, true},
		"the daemon died in it, and the next one has it": {func(w http.ResponseWriter, _ *vold.MountInfo) { voldDies(w) }, false, "unflushed", false, false},
		"the daemon was recovering, and does not have it": {func(w http.ResponseWriter, m *vold.MountInfo) {
			m.MountID = ""
			http.Error(w, `{"error":"recovering","code":"unavailable","retryable":true}`, http.StatusConflict)
		}, false, "", true, true},
		"still open":  {func(w http.ResponseWriter, _ *vold.MountInfo) { fails(w) }, false, "unflushed", false, false},
		"nobody says": {func(w http.ResponseWriter, _ *vold.MountInfo) { fails(w) }, true, "unflushed", false, false},
	} {
		t.Run(name, func(t *testing.T) {
			if name == late {
				wait := volCloseWait
				volCloseWait = lateWait
				defer func() { volCloseWait = wait }()
			}
			m := openMount(id, "vm_closes", 4)
			start := func() (*mountsVold, func() map[string]vold.MountReport) {
				v := newMountsVold(t, m)
				v.answer, v.silent = c.answer, c.silent
				return v, recordVolReports(t)
			}
			want := func(what string, r vold.MountReport, state string) {
				t.Helper()
				if r.State != state || r.Generation != 4 && state != "" {
					t.Errorf("%s: reported %+v, want %q", what, r, state)
				}
			}

			_, reports := start()
			left := volCloseMounts(volClient(), id, []vold.MountInfo{m}, false)
			want("a teardown", reports()[m.MountID], c.state)
			if (len(left) != 0) != (c.state == "unflushed") || len(left) != 0 && left[0].Closed != c.closed {
				t.Errorf("a delete answers %+v", left)
			}

			// The final commit of a stop with a memory image has landed: the close still
			// has the last word.
			_, reports = start()
			s := &volPauseState{sandboxID: id, mounts: []vold.MountInfo{m}, notFrozen: map[string]bool{}}
			snap := t.TempDir()
			got, state := s.finish(snap), ""
			if !c.flushed {
				state = "unflushed"
			}
			want("a stop with a memory image", reports()[m.MountID], state)
			if meta := volReadMetas(snap); got[0]["flushed"] != c.flushed || len(meta) != 1 || meta[0].Portable != c.flushed {
				t.Errorf("a stop with a memory image answers %v, and keeps %+v", got, meta)
			}

			// A boot that failed, on a generation that an earlier run wrote to.
			_, reports = start()
			reopened := volBootDisk{Mount: vold.VolMount{MountID: m.MountID, Generation: 4}, Reopened: true}
			kept := volCloseBootDisks(id, []volBootDisk{reopened}, "the boot failed")
			want("a failed boot", reports()[m.MountID], state)
			if kept[m.MountID] != !c.flushed {
				t.Errorf("a failed boot keeps %v", kept)
			}
		})
	}
	t.Run("no daemon", func(t *testing.T) {
		setVoldClient(t, nil)
		reports := recordVolReports(t)
		left := volCloseMounts(nil, id, []vold.MountInfo{openMount(id, "vm_closes", 4)}, false)
		if r := reports()["vm_closes"]; r.State != "unflushed" || len(left) != 1 || left[0].Closed {
			t.Fatalf("reported %+v, answers %+v", r, left)
		}
	})
}

// A VM ended by itself, and its sandbox is stopped and started again while its last writes
// are saved. What that start has opened, and what its guest calls, is the next VM's.
func TestAVMThatEndedByItselfTakesOnlyItsOwnVolumes(t *testing.T) {
	const id = "sbx_itsown"
	withVMs(t, map[string]*vmEntry{id: {epoch: 3}}, func() {
		v := newMountsVold(t, openMount(id, "vm_data", 1))
		reports := recordVolReports(t)
		next := []vold.MountInfo{openMount(id, "vm_data", 2), openMount(id, "vm_new", 1)}
		listens := func(on bool) (was bool) {
			volSharesMu.Lock()
			defer volSharesMu.Unlock()
			was = volShareListening[id]
			volShareListening[id] = on
			return was
		}
		t.Cleanup(func() { volShareDropSandbox(id) })
		listens(true)
		v.hold = func(_ *http.Request, action string) {
			if action != "commit" {
				return
			}
			if listens(true) {
				t.Error("the last VM's share is still served")
			}
			v.mu.Lock()
			defer v.mu.Unlock()
			v.mounts = append(v.mounts, next...)
		}
		releaseDeadVM(id, "pid=1", false, 3)
		v.wantAsked(t, "vm_data close", "vm_data commit without a freeze")
		if v.mu.Lock(); !slices.EqualFunc(v.mounts, next, func(a, b vold.MountInfo) bool { return a.MountID == b.MountID && a.Generation == b.Generation }) {
			t.Errorf("left open: %+v", v.mounts)
		}
		v.mu.Unlock()
		if !listens(false) {
			t.Error("the next VM's share is not served any more")
		}
		if r := reports(); len(r) != 1 || r["vm_data"].State != "unmounted" || r["vm_data"].Generation != 1 {
			t.Errorf("reported %+v", r)
		}
	})
}

// That a volume is held is said until it has arrived, as long as the daemon has the volume or
// cannot be asked. How one ended that it has no longer is the daemon's word: it may have been
// lost.
func TestTheEndOfAVolumeIsTheLastWord(t *testing.T) {
	const id = "sbx_lastword"
	for name, c := range map[string]struct {
		meanwhile func(t *testing.T, v *mountsVold)
		said      int
	}{
		"the daemon has it no longer": {func(_ *testing.T, v *mountsVold) { v.mounts = nil }, 1},
		"the daemon has it":           {func(*testing.T, *mountsVold) {}, 3},
		"the daemon does not answer":  {func(_ *testing.T, v *mountsVold) { v.silent = true }, 3},
		"the daemon is away":          {func(t *testing.T, _ *mountsVold) { setVoldClient(t, nil) }, 3},
	} {
		t.Run(name, func(t *testing.T) {
			v := newMountsVold(t, openMount(id, "vm_closing", 2))
			report, again := volReportFn, volReportRetryDelays
			t.Cleanup(func() { volReportFn, volReportRetryDelays = report, again })
			volReportRetryDelays = []time.Duration{time.Millisecond, time.Millisecond}
			var said []string
			volReportFn = func(_ context.Context, mountID string, r vold.MountReport) error {
				if said = append(said, fmt.Sprintf("%s/g%d %s", mountID, r.Generation, r.State)); len(said) == 1 {
					v.mu.Lock()
					defer v.mu.Unlock()
					c.meanwhile(t, v)
				}
				return errors.New("no answer")
			}
			volTellHeld(id, []vold.MountInfo{openMount(id, "vm_closing", 2)}, "it still closes")
			if want := slices.Repeat([]string{"vm_closing/g2 unflushed"}, c.said); !slices.Equal(said, want) {
				t.Fatalf("said %q, want %q", said, want)
			}
		})
	}
}

// stateOnDisk is what the daemon keeps of an open mount.
func stateOnDisk(t *testing.T, mountID, state string) {
	t.Helper()
	writeRestoreTestFile(t, filepath.Join(volDataDir(), "mounts", mountID, "g1", "state.json"), state)
}

// Which mounts a sandbox has open, with no daemon to ask. A state that cannot be read counts
// for the sandbox whose jail has its device node, and for no other.
func TestTheOpenMountsOnDisk(t *testing.T) {
	const id = "sbx_ondisk"
	withDataRoot(t, t.TempDir())
	node := func(sandboxID, name string) {
		writeRestoreTestFile(t, filepath.Join(jailDirFor(sandboxID), "vol", name), "")
	}
	state := func(mountID, more string) string {
		return `{"mountId":"` + mountID + `","generation":1,"sandboxId":"` + id + `"` + more + `}`
	}
	want := func(when string, want ...string) {
		t.Helper()
		got := []string{}
		for _, m := range volMountsOnDisk(id) {
			if m.SandboxID != id {
				t.Errorf("%s: %s/g%d is %q's", when, m.MountID, m.Generation, m.SandboxID)
			}
			got = append(got, fmt.Sprintf("%s/g%d", m.MountID, m.Generation))
		}
		if slices.Sort(got); !slices.Equal(got, want) {
			t.Errorf("%s: open are %q, want %q", when, got, want)
		}
	}
	want("nothing there")
	stateOnDisk(t, "vm_open", state("vm_open", ""))
	stateOnDisk(t, "vm_closed", state("vm_closed", `,"closed":true`))
	node(id, "vm_open.g1")
	node(id, "vm_closed.g1") // left by a daemon that died over the close
	node(id, "vm_gone.g3")
	want("all of them read", "vm_open/g1")
	stateOnDisk(t, "vm_torn", state("vm_torn", "")[:20])
	node(id, "vm_torn.g1")
	stateOnDisk(t, "vm_other", "")
	node("sbx_other", "vm_other.g1")
	want("one is torn", "vm_open/g1", "vm_torn/g1")
	if err := os.RemoveAll(jailDirFor(id)); err != nil {
		t.Fatal(err)
	}
	want("its jail is gone since", "vm_open/g1", "vm_torn/g1")
	volKnowListed(nil)
	want("the daemon has listed since", "vm_open/g1")
	for _, left := range []string{"vm_open.g1", "vm_closed.g1", "vm_gone.g3", "vm_torn.g1"} {
		node(id, left)
	}
	// A folder in the place of the file, and a file in that of the folder: neither can be read.
	if err := os.MkdirAll(filepath.Join(volDataDir(), "mounts", "vm_odd", "g7", "state.json"), 0o755); err != nil {
		t.Fatal(err)
	}
	node(id, "vm_odd.g7")
	want("one cannot be read", "vm_odd/g7", "vm_open/g1", "vm_torn/g1")
	all := filepath.Join(volDataDir(), "mounts")
	if err := os.Rename(all, all+".away"); err != nil {
		t.Fatal(err)
	}
	writeRestoreTestFile(t, all, "")
	want("none can be listed", "vm_closed/g1", "vm_gone/g3", "vm_odd/g7", "vm_open/g1", "vm_torn/g1")
}

// Until the daemon has said what it holds, a mount whose state cannot be read may be any
// sandbox's.
func TestAMountOfAnUnknownSandboxIsLookedForByAll(t *testing.T) {
	withDataRoot(t, t.TempDir())
	t.Cleanup(func() {
		volKnownMu.Lock()
		defer volKnownMu.Unlock()
		volKnownUnsure = false
		delete(volKnown, "sbx_seeded")
		delete(volKnown, "sbx_torn")
	})
	want := func(when string, others bool) {
		t.Helper()
		for id, want := range map[string]bool{"sbx_seeded": true, "sbx_torn": others || when == "listed", "sbx_none": others} {
			if got := volMayHaveMounts(id); got != want {
				t.Errorf("%s: %s may have volumes=%v, want %v", when, id, got, want)
			}
		}
	}
	if volSeedKnownFromDisk(); volMayHaveMounts("sbx_none") {
		t.Error("a host that has never had a volume asks the daemon about every sandbox")
	}
	stateOnDisk(t, "vm_seeded", `{"mountId":"vm_seeded","generation":1,"sandboxId":"sbx_seeded"}`)
	volSeedKnownFromDisk()
	want("all of them read", false)
	stateOnDisk(t, "vm_torn", `{"mountId":"vm_to`)
	volSeedKnownFromDisk()
	want("one is torn", true)
	volKnowListed([]vold.MountInfo{openMount("sbx_seeded", "vm_seeded", 1), openMount("sbx_torn", "vm_torn", 1)})
	want("listed", false)
	if !strings.Contains(funcBody(t, readSource(t, "vol_daemon.go"), "func startVolSupervisor("), "volKnowListed(st.Mounts)") {
		t.Fatal("nobody asks the daemon")
	}
}
