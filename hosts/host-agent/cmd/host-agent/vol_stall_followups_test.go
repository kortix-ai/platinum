package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A healthy commit in flight that takes longer than any fixed hold budget
// (a large upload on a big volume) is not a stall: the sync's hold waits
// it out, as long as the sync's own deadline leaves the apply its reserve.
func TestVolSyncHoldWaitsOutASlowCommit(t *testing.T) {
	prevRun, prevR := volSyncRetryRun, volSyncApplyReserve
	volSyncRetryRun = func(string, string) {}
	volSyncApplyReserve = time.Second
	t.Cleanup(func() { volSyncRetryRun, volSyncApplyReserve = prevRun, prevR })
	rig := newSettleRig(t, "sbx_slowcommit", "vm_slowcommit", false)
	rig.hold = func(w http.ResponseWriter, r *http.Request, ms int64) bool {
		if ms > 0 {
			time.Sleep(1500 * time.Millisecond) // the commit in flight, uploading
		}
		return false
	}
	rig.head = func(w http.ResponseWriter, r *http.Request, _ int) {
		_ = json.NewEncoder(w).Encode(vold.HeadResp{Head: vold.CommitRef{CommitID: "vc_base", ImageSha: "a", IndexSha: "b"}})
	}
	r, msg := rig.runWithin(8 * time.Second) // a 3 s leftovers search first
	if msg != "" || r["deferred"] != nil {
		t.Fatalf("result = %v (failure %q), want the sync to finish", r, msg)
	}
}

// A stall that does not end is not deferred forever: past volSyncStallFor
// of deferrals in a row the sync fails (and pages) once, and a sync that
// ends otherwise starts the count again.
func TestVolSyncStallsInARowFail(t *testing.T) {
	prevRun, prevC, prevF := volSyncRetryRun, volSyncCommitBudget, volSyncStallFor
	volSyncRetryRun = func(string, string) {}
	volSyncCommitBudget, volSyncStallFor = 50*time.Millisecond, 0
	t.Cleanup(func() { volSyncRetryRun, volSyncCommitBudget, volSyncStallFor = prevRun, prevC, prevF })
	rig := newSettleRig(t, "sbx_stallrow", "vm_stallrow", false)
	var stalled atomic.Bool
	stalled.Store(true)
	rig.commit = func(w http.ResponseWriter, r *http.Request) {
		if stalled.Load() {
			<-r.Context().Done()
			return
		}
		_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_base", Outcome: "noop", HeadCommitID: "vc_base"})
	}
	want := func(i int, wantFail bool) {
		t.Helper()
		r, msg := rig.run()
		if wantFail != (msg != "") || !wantFail && r["deferred"] != "stalled" {
			t.Fatalf("sync %d: result = %v (failure %q), want failed=%v", i, r, msg, wantFail)
		}
	}
	want(1, false)
	want(2, true)
	want(3, false) // the failure started the count again
	stalled.Store(false)
	rig.run() // unsettled: not a stall
	stalled.Store(true)
	want(4, false)
	want(5, true)
}

// A deferred pass ends the run: the follow-up retries it, and another pass
// for a sync that coalesced meanwhile only runs into the same stall, past
// the command's visibility timeout.
func TestVolSyncDeferredPassEndsTheRun(t *testing.T) {
	prevRun, prevC := volSyncRetryRun, volSyncCommitBudget
	volSyncRetryRun = func(string, string) {}
	volSyncCommitBudget = 100 * time.Millisecond
	t.Cleanup(func() { volSyncRetryRun, volSyncCommitBudget = prevRun, prevC })
	rig := newSettleRig(t, "sbx_passes", "vm_passes", false)
	var commits atomic.Int32
	rig.commit = func(w http.ResponseWriter, r *http.Request) {
		commits.Add(1)
		volSyncMu.Lock()
		if run := volSyncRuns[rig.mount]; run != nil {
			run.again = true // a head move's sync coalesced
		}
		volSyncMu.Unlock()
		<-r.Context().Done()
	}
	if r, msg := rig.run(); msg != "" || r["deferred"] != "stalled" {
		t.Fatalf("result = %v (failure %q), want deferred=stalled", r, msg)
	}
	if n := commits.Load(); n != 1 {
		t.Fatalf("%d passes ran into the stall, want 1", n)
	}
}

// A log page whose body the stalled control plane stops sending mid-way
// is a read that timed out, not a malformed page.
func TestVolLogApplyStalledBodyDefers(t *testing.T) {
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"entries":[{"seq":1,`))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	t.Cleanup(cp.Close)
	prevCP, prevRoot, prevRun, prevT := cpURL, dataRoot, volLogRetryRun, volLogReadTimeout
	cpURL, dataRoot, volLogReadTimeout = cp.URL, t.TempDir(), 200*time.Millisecond
	volLogRetryRun = func(json.RawMessage) {}
	t.Cleanup(func() {
		cpURL, dataRoot, volLogRetryRun, volLogReadTimeout = prevCP, prevRoot, prevRun, prevT
		volLogFollowUp("vm_logbody", nil, nil)
	})
	payload, _ := json.Marshal(map[string]string{"sandboxId": "sbx_logbody", "mountId": "vm_logbody"})
	res, msg, _ := handleVolCommand(context.Background(), hostCommand{ID: "cmd_logbody", Op: "volume.logapply", Payload: payload})
	if msg != "" {
		t.Fatalf("the log apply failed (and would page): %s", msg)
	}
	if r, _ := res.(map[string]any); r["deferred"] != "cp_busy" {
		t.Fatalf("result = %v, want deferred=cp_busy", res)
	}
}

// A follow-up whose run then fails otherwise (the mount was deleted under
// it) ends the follow-ups, and a mount that ended drops what was pending.
func TestVolLogApplyFailedFollowUpForgetsTheMount(t *testing.T) {
	const mount = "vm_logforget"
	var gone atomic.Bool
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if gone.Load() {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"mount not found"}`))
			return
		}
		<-r.Context().Done()
	}))
	t.Cleanup(cp.Close)
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/mounts/"+mount) {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"mount not found"}`))
			return
		}
		_, _ = w.Write([]byte(`{}`))
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	prevCP, prevRoot, prevRun, prevT := cpURL, dataRoot, volLogRetryRun, volLogReadTimeout
	cpURL, dataRoot, volLogReadTimeout = cp.URL, t.TempDir(), 200*time.Millisecond
	volLogRetryRun = func(json.RawMessage) {}
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	t.Cleanup(func() {
		cpURL, dataRoot, volLogRetryRun, volLogReadTimeout = prevCP, prevRoot, prevRun, prevT
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volLogFollowUp(mount, nil, nil)
		volLogMu.Lock()
		delete(volLogPending, mount)
		volLogMu.Unlock()
	})
	payload, _ := json.Marshal(map[string]string{"sandboxId": "sbx_logforget", "mountId": mount})
	if res, err := volCmdLogApply(context.Background(), payload); err != nil || res.(map[string]any)["deferred"] != "cp_busy" {
		t.Fatalf("run = %v, %v; want deferred=cp_busy", res, err)
	}
	volLogMu.Lock()
	volLogPending[mount] = []*volLogEff{{}}
	volLogMu.Unlock()
	gone.Store(true)
	_, _ = volCmdLogApply(context.Background(), payload) // the follow-up
	volLogRetryMu.Lock()
	_, left := volLogRetries[mount]
	volLogRetryMu.Unlock()
	if left {
		t.Fatal("the failed follow-up left its follow-ups scheduled")
	}
	volLogMu.Lock()
	_, pending := volLogPending[mount]
	volLogMu.Unlock()
	if pending {
		t.Fatal("the ended mount kept what was pending")
	}
}
