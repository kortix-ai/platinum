package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// pauseTestVold is a daemon that answers a stop's quiesce and finish calls
// and records them in order.
type pauseTestVold struct {
	mu     sync.Mutex
	mounts []vold.MountInfo
	dirty  map[string]int64 // mount id -> DirtyBytes after the final flush
	fail   map[string]bool  // mount id -> its commit fails
	noop   map[string]bool  // mount id -> its commit takes no epoch (freeze lock held)
	thawNo map[string]bool  // mount id -> its thaw fails
	slow   map[string]bool  // mount id -> its commit lands after the stop gave up on it
	calls  []string         // "<mount> <action>[ noGuest|noFreeze]"
	// firstFreeze is when the first freeze came in.
	firstFreeze time.Time
	// delay holds an action ("freeze", "flush") this long before it answers,
	// outside the lock, so calls to different mounts overlap.
	delay map[string]time.Duration
	// at is when each "<mount> <action>" call came in.
	at map[string]time.Time
}

func (f *pauseTestVold) serve(t *testing.T) {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var req struct {
			Opts    vold.CommitOpts `json:"opts"`
			NoGuest bool            `json:"noGuest"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		p := strings.TrimPrefix(r.URL.Path, "/v1/mounts")
		if _, act, ok := strings.Cut(strings.TrimPrefix(p, "/"), "/"); ok {
			f.mu.Lock()
			if f.at == nil {
				f.at = map[string]time.Time{}
			}
			id, _, _ := strings.Cut(strings.TrimPrefix(p, "/"), "/")
			f.at[id+" "+act] = time.Now()
			d := f.delay[act]
			f.mu.Unlock()
			time.Sleep(d)
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		if p == "" {
			_ = json.NewEncoder(w).Encode(f.mounts)
			return
		}
		id, action, _ := strings.Cut(strings.TrimPrefix(p, "/"), "/")
		var mi vold.MountInfo
		for _, m := range f.mounts {
			if m.MountID == id {
				mi = m
			}
		}
		call := id + " " + action
		if req.NoGuest {
			call += " noGuest"
		}
		if req.Opts.NoFreeze {
			call += " noFreeze"
		}
		if action != "" {
			f.calls = append(f.calls, call)
		}
		switch action {
		case "":
			mi.DirtyBytes = f.dirty[id]
			mi.Clean = mi.DirtyBytes == 0
			_ = json.NewEncoder(w).Encode(mi)
		case "freeze":
			if f.firstFreeze.IsZero() {
				f.firstFreeze = time.Now()
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"frozen": true})
		case "flush":
			_ = json.NewEncoder(w).Encode(vold.CommitResult{Ref: &vold.CommitRef{CommitID: "c_paused"}})
		case "thaw":
			if f.thawNo[id] {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"busy","retryable":true}`))
				return
			}
			_, _ = w.Write([]byte(`{}`))
		case "commit":
			if f.noop[id] {
				_ = json.NewEncoder(w).Encode(vold.CommitResult{Outcome: "noop", Ref: &vold.CommitRef{CommitID: "c_paused"}})
				return
			}
			if f.slow[id] {
				f.dirty[id] = 0
				f.mu.Unlock()
				time.Sleep(500 * time.Millisecond) // past the test's volLateCommitWait
				f.mu.Lock()
				_ = json.NewEncoder(w).Encode(vold.CommitResult{Outcome: "committed", Ref: &vold.CommitRef{CommitID: "c_late"}})
				return
			}
			if f.fail[id] {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"object store unavailable","code":"commit_failed","retryable":true}`))
				return
			}
			f.dirty[id] = 0
			_ = json.NewEncoder(w).Encode(vold.CommitResult{Outcome: "committed", Ref: &vold.CommitRef{CommitID: "c_late"}})
		case "close":
			cr := vold.CloseResult{Flushed: f.dirty[id] == 0}
			if !cr.Flushed {
				cr.DirtyBytes = f.dirty[id]
			}
			_ = json.NewEncoder(w).Encode(cr)
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	volClientMu.Lock()
	prev := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prev
		volClientMu.Unlock()
	})
}

func (f *pauseTestVold) callsOf(id string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, c := range f.calls {
		if strings.HasPrefix(c, id+" ") {
			out = append(out, strings.TrimPrefix(c, id+" "))
		}
	}
	return out
}

func pauseTestMount(sbx, id string, gen int) vold.MountInfo {
	var m vold.MountInfo
	m.MountID, m.SandboxID, m.Generation = id, sbx, gen
	m.MountPath = "/" + id
	return m
}

// A mount that took writes after its pause freeze (it thawed before the VM
// paused) is not paired with the stop's commit: its memory image is not
// portable, and its late writes are committed before the stop completes,
// without a freeze. A mount that took none is portable at the paused commit,
// as before, and one whose late commit fails is reported unflushed.
func TestVolStopCommitsWritesAfterThePauseFreeze(t *testing.T) {
	const sbx = "sbx_pauselate"
	f := &pauseTestVold{
		dirty: map[string]int64{"vm_late": 3 << 20, "vm_fail": 1 << 20},
		fail:  map[string]bool{"vm_fail": true},
	}
	f.serve(t)
	var mu sync.Mutex
	reports := map[string]vold.MountReport{}
	prevReport := volReportFn
	volReportFn = func(_ context.Context, id string, r vold.MountReport) error {
		mu.Lock()
		defer mu.Unlock()
		reports[id] = r
		return nil
	}
	t.Cleanup(func() { volReportFn = prevReport })

	clean, late, failing := pauseTestMount(sbx, "vm_clean", 1), pauseTestMount(sbx, "vm_late", 2), pauseTestMount(sbx, "vm_fail", 3)
	s := &volPauseState{sandboxID: sbx, mounts: []vold.MountInfo{clean, late, failing}, frozen: []vold.MountInfo{clean, late, failing},
		notFrozen: map[string]bool{}}
	snapDir := t.TempDir()
	report := s.finish(snapDir)

	b, err := os.ReadFile(filepath.Join(snapDir, volMetaFile))
	if err != nil {
		t.Fatal(err)
	}
	var metas []volMeta
	if err := json.Unmarshal(b, &metas); err != nil {
		t.Fatal(err)
	}
	meta := map[string]volMeta{}
	for _, m := range metas {
		meta[m.Mount.MountID] = m
	}
	flushed := map[string]any{}
	commit := map[string]any{}
	for _, r := range report {
		flushed[r["mountId"].(string)] = r["flushed"]
		commit[r["mountId"].(string)] = r["commitId"]
	}

	if m := meta["vm_clean"]; !m.Portable || m.NotFrozen || m.Commit.CommitID != "c_paused" {
		t.Errorf("clean mount: %+v, want portable at the paused commit", m)
	}
	if got := strings.Join(f.callsOf("vm_clean"), ","); got != "flush,close noGuest" {
		t.Errorf("clean mount calls = %q, want flush and close (no commit)", got)
	}

	if m := meta["vm_late"]; m.Portable || m.NotFrozen || m.Commit.CommitID != "c_late" {
		t.Errorf("late-written mount: %+v, want not portable at the late commit", m)
	}
	if flushed["vm_late"] != true || commit["vm_late"] != "c_late" {
		t.Errorf("late-written mount reported flushed=%v commit=%v, want flushed at c_late", flushed["vm_late"], commit["vm_late"])
	}
	// The pause freeze is ended without the guest before the commit, or the
	// commit takes no epoch.
	if got := strings.Join(f.callsOf("vm_late"), ","); got != "flush,thaw noGuest,commit noFreeze,close noGuest" {
		t.Errorf("late-written mount calls = %q", got)
	}
	if _, ok := reports["vm_late"]; ok {
		t.Errorf("late-written mount reported %+v, want no unflushed report", reports["vm_late"])
	}

	if m := meta["vm_fail"]; m.Portable {
		t.Errorf("mount whose late commit failed: %+v, want not portable", m)
	}
	if flushed["vm_fail"] != false {
		t.Errorf("mount whose late commit failed reported flushed=%v", flushed["vm_fail"])
	}
	if r := reports["vm_fail"]; r.State != "unflushed" || r.DirtyBytes != 1<<20 || r.Generation != 3 {
		t.Errorf("mount whose late commit failed reported %+v, want unflushed with its bytes", r)
	}
}

// A stop takes every mount's gates before it freezes any: a mount frozen
// first and then left waiting behind a later mount's pull could thaw before
// the VM paused. The freezes then run side by side, each at the generation
// vold has once the gates are held.
func TestVolQuiesceTakesEveryGateBeforeFreezing(t *testing.T) {
	const sbx = "sbx_pausegates"
	a, b := pauseTestMount(sbx, "vm_gate_a", 1), pauseTestMount(sbx, "vm_gate_b", 1)
	f := &pauseTestVold{mounts: []vold.MountInfo{a, b}, dirty: map[string]int64{}}
	f.serve(t)
	volNoteSandbox(sbx)

	// A pull of b holds its gate for a while, and moves b to generation 2.
	gate := volPullGate(b.MountID)
	gate.Lock()
	var released time.Time
	go func() {
		time.Sleep(300 * time.Millisecond)
		f.mu.Lock()
		f.mounts[1].Generation = 2
		released = time.Now()
		f.mu.Unlock()
		gate.Unlock()
	}()
	s := volQuiesceForPause(sbx)
	defer s.release()
	if len(s.frozen) != 2 || len(s.notFrozen) != 0 {
		t.Fatalf("frozen %d mounts, not frozen %v; want both frozen", len(s.frozen), s.notFrozen)
	}
	if s.frozen[0].MountID != a.MountID || s.frozen[1].MountID != b.MountID || s.frozen[1].Generation != 2 {
		t.Fatalf("frozen = %+v, want a then b at generation 2", s.frozen)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if got := strings.Join(f.calls, ","); got != "vm_gate_a freeze,vm_gate_b freeze" && got != "vm_gate_b freeze,vm_gate_a freeze" {
		t.Fatalf("calls = %q, want one freeze of each", got)
	}
	if f.firstFreeze.Before(released) {
		t.Fatalf("a was frozen %s before b's gate was free", released.Sub(f.firstFreeze))
	}
}

// A late commit that did not take the mount's writes is not a flush: a thaw
// that failed, or a commit that answered without an epoch, leaves the mount
// reported unflushed. One that landed in vold after the stop stopped waiting
// is flushed when the close finds nothing left.
func TestVolStopLateCommitFlushedOnlyWhenClean(t *testing.T) {
	const sbx = "sbx_pauselate2"
	f := &pauseTestVold{
		dirty:  map[string]int64{"vm_thaw": 1 << 20, "vm_noop": 2 << 20, "vm_slow": 3 << 20},
		thawNo: map[string]bool{"vm_thaw": true},
		noop:   map[string]bool{"vm_noop": true},
		slow:   map[string]bool{"vm_slow": true},
	}
	prevWait := volLateCommitWait
	volLateCommitWait = 50 * time.Millisecond
	t.Cleanup(func() { volLateCommitWait = prevWait })
	f.serve(t)
	var mu sync.Mutex
	reports := map[string]vold.MountReport{}
	prevReport := volReportFn
	volReportFn = func(_ context.Context, id string, r vold.MountReport) error {
		mu.Lock()
		defer mu.Unlock()
		reports[id] = r
		return nil
	}
	t.Cleanup(func() { volReportFn = prevReport })

	thaw, noop, slow := pauseTestMount(sbx, "vm_thaw", 1), pauseTestMount(sbx, "vm_noop", 2), pauseTestMount(sbx, "vm_slow", 3)
	s := &volPauseState{sandboxID: sbx, mounts: []vold.MountInfo{thaw, noop, slow}, frozen: []vold.MountInfo{thaw, noop, slow},
		notFrozen: map[string]bool{}}
	report := s.finish(t.TempDir())
	flushed := map[string]any{}
	for _, r := range report {
		flushed[r["mountId"].(string)] = r["flushed"]
	}
	mu.Lock()
	defer mu.Unlock()
	if got := strings.Join(f.callsOf("vm_thaw"), ","); got != "flush,thaw noGuest,close noGuest" {
		t.Errorf("mount whose thaw failed: calls = %q, want no commit", got)
	}
	for id, want := range map[string]int64{"vm_thaw": 1 << 20, "vm_noop": 2 << 20} {
		if flushed[id] != false || reports[id].State != "unflushed" || reports[id].DirtyBytes != want {
			t.Errorf("%s: flushed=%v report=%+v, want unflushed with its bytes", id, flushed[id], reports[id])
		}
	}
	if _, ok := reports["vm_slow"]; ok || flushed["vm_slow"] != true {
		t.Errorf("mount whose late commit landed before the close: flushed=%v report=%+v, want flushed, no report", flushed["vm_slow"], reports["vm_slow"])
	}
}

// The freezes of a stop's mounts overlap: three mounts whose freeze takes
// 200 ms each quiesce in about one freeze, not three.
func TestVolQuiesceFreezesMountsSideBySide(t *testing.T) {
	const sbx = "sbx_pauseparallel"
	ms := []vold.MountInfo{pauseTestMount(sbx, "vm_par_a", 1), pauseTestMount(sbx, "vm_par_b", 1), pauseTestMount(sbx, "vm_par_c", 1)}
	f := &pauseTestVold{mounts: ms, dirty: map[string]int64{}, delay: map[string]time.Duration{"freeze": 200 * time.Millisecond}}
	f.serve(t)
	volNoteSandbox(sbx)
	t0 := time.Now()
	s := volQuiesceForPause(sbx)
	defer s.release()
	took := time.Since(t0)
	if len(s.frozen) != 3 || len(s.notFrozen) != 0 {
		t.Fatalf("frozen %d, not frozen %v; want all three frozen", len(s.frozen), s.notFrozen)
	}
	for i, m := range s.frozen {
		if m.MountID != ms[i].MountID {
			t.Fatalf("frozen[%d] = %s, want mount order", i, m.MountID)
		}
	}
	if took >= 500*time.Millisecond {
		t.Fatalf("quiesce of three mounts took %s: the freezes ran one after another", took)
	}
}

// The final commits start before the hypervisor pause (beginFlush) and finish
// only collects them: each frozen mount is flushed once, the flush overlaps
// whatever ran between the two calls, and a mount that was not frozen is
// flushed by finish as before.
func TestVolStopFinalCommitsRunUnderTheSnapshot(t *testing.T) {
	const sbx = "sbx_pauseearly"
	a, b, nf := pauseTestMount(sbx, "vm_early_a", 1), pauseTestMount(sbx, "vm_early_b", 1), pauseTestMount(sbx, "vm_early_nf", 1)
	f := &pauseTestVold{dirty: map[string]int64{}, delay: map[string]time.Duration{"flush": 300 * time.Millisecond}}
	f.serve(t)
	s := &volPauseState{sandboxID: sbx, mounts: []vold.MountInfo{a, b, nf}, frozen: []vold.MountInfo{a, b},
		notFrozen: map[string]bool{nf.MountID: true}}
	t0 := time.Now()
	s.beginFlush()
	time.Sleep(250 * time.Millisecond) // the pause, the snapshot and the teardown
	tFinish := time.Now()
	report := s.finish(t.TempDir())
	finishTook := time.Since(tFinish)
	for _, id := range []string{a.MountID, b.MountID} {
		if got := strings.Join(f.callsOf(id), ","); got != "flush,close noGuest" {
			t.Errorf("%s calls = %q, want one flush and the close", id, got)
		}
		f.mu.Lock()
		at := f.at[id+" flush"]
		f.mu.Unlock()
		if at.Sub(t0) > 100*time.Millisecond {
			t.Errorf("%s flush began %s after beginFlush: it must start there, not in finish", id, at.Sub(t0))
		}
	}
	f.mu.Lock()
	nfAt := f.at[nf.MountID+" flush"]
	f.mu.Unlock()
	if nfAt.Before(tFinish) {
		t.Errorf("the mount that was not frozen was flushed before finish")
	}
	// a and b had 250 ms of their 300 ms behind them; nf takes its whole 300 ms
	// in finish, side by side with them.
	if finishTook >= 550*time.Millisecond {
		t.Errorf("finish took %s", finishTook)
	}
	for _, r := range report {
		if r["mountId"] != nf.MountID && (r["flushed"] != true || r["commitId"] != "c_paused") {
			t.Errorf("report %+v, want flushed at c_paused", r)
		}
	}
}
