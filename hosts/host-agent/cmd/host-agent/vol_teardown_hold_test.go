package main

// A teardown that stops the VM holds its mounts' commits from their final
// commit until their devices close, and holds the stale reap off while it
// runs.
//
// Rig 2026-11-01 (bug 03): a delete and the heartbeat's stale reap of the same
// sandbox ran side by side. The reap's final commits, begun with the guest up,
// reached a mount after the delete had stopped the VM: its guest sync and
// freeze waited out a vsock that was gone (3 s, then the freeze and its thaw),
// the delete's close of that mount stalled behind it (one timed out at 30 s),
// and the control plane kept the volume closed to new mounts (volume_flushing)
// for 26 s, and 107 s in the bench, after the last commit had landed.

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// voldLists says whether recordingVold's daemon lists its mounts (func() bool),
// voldCommitFails whether its commits fail.
var (
	voldLists       atomic.Value
	voldCommitFails atomic.Bool
)

// recordingVold answers the calls a teardown makes for one read/write mount
// and records them in order: "commit" (or "commit without a freeze"), "hold",
// "close". onCommit, if any, runs while the commit is on its way.
func recordingVold(t *testing.T, sandboxID, mountID string, onCommit ...func()) func() []string {
	t.Helper()
	voldLists.Store(func() bool { return true })
	voldCommitFails.Store(false)
	var mu sync.Mutex
	var calls []string
	closed := false
	var mi vold.MountInfo
	mi.MountID, mi.SandboxID, mi.Generation, mi.Device.CHID = mountID, sandboxID, 1, "vol-1"
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := strings.TrimPrefix(r.URL.Path, "/v1/")
		mu.Lock()
		defer mu.Unlock()
		switch {
		case p == "mounts":
			if !voldLists.Load().(func() bool)() {
				http.Error(w, `{"error":"busy"}`, http.StatusInternalServerError)
				return
			}
			out := []vold.MountInfo{}
			if !closed {
				out = append(out, mi)
			}
			_ = json.NewEncoder(w).Encode(out)
		case p == "mounts/"+mountID && !closed:
			_ = json.NewEncoder(w).Encode(mi)
		case strings.HasPrefix(p, "mounts/"+mountID+"/"):
			action := strings.TrimPrefix(p, "mounts/"+mountID+"/")
			call := action
			if action == "commit" {
				var req struct{ Opts vold.CommitOpts }
				if json.NewDecoder(r.Body).Decode(&req) == nil && req.Opts.NoFreeze {
					call += " without a freeze"
				}
				for _, f := range onCommit {
					f()
				}
			}
			calls = append(calls, call)
			switch action {
			case "commit":
				if voldCommitFails.Load() {
					http.Error(w, `{"error":"the store is away"}`, http.StatusInternalServerError)
					return
				}
				_ = json.NewEncoder(w).Encode(vold.CommitResult{Outcome: "noop"})
			case "close":
				closed = true
				_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: true})
			default:
				_, _ = w.Write([]byte(`{}`))
			}
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	setVoldClient(t, vold.NewClient(sock))
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), calls...)
	}
}

func TestStaleReapHoldsCommitsFromTheFinalCommitToTheClose(t *testing.T) {
	const sbx, mount = "sbx_teardown_hold", "vm_teardown_hold"
	calls := recordingVold(t, sbx, mount)
	volNoteSandbox(sbx)
	t.Cleanup(func() {
		if mark, ok := volKnownMark(sbx); ok {
			volForget(sbx, mark)
		}
	})
	prevReport := volReportFn
	volReportFn = func(context.Context, string, vold.MountReport) error { return nil }
	t.Cleanup(func() { volReportFn = prevReport })

	volReapStaleVM(sbx, reportedVM{})
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, running := volReaping.Load(sbx); !running && len(calls()) > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the reap did not finish; calls %v", calls())
		}
		time.Sleep(10 * time.Millisecond)
	}
	got := strings.Join(calls(), ",")
	commit, hold, closeAt := strings.Index(got, "commit"), strings.Index(got, "hold"), strings.Index(got, "close")
	if commit < 0 || hold < 0 || closeAt < 0 || !(commit < hold && hold < closeAt) {
		t.Fatalf("teardown calls %q: want the final commit, then a hold of the mount's commits, then its close", got)
	}
}

// The commit takes time, and a start can come during it: it is answered with the
// VM, which keeps running with its volumes open.
func TestStaleReapLeavesAVMToAStartDuringItsFinalCommit(t *testing.T) {
	const sbx, mount = "sbx_teardown_moved", "vm_teardown_moved"
	release := func() {}
	calls := recordingVold(t, sbx, mount, func() { release = holdBootAgainstStaleReap(sbx, time.Now().Add(time.Minute)) })
	defer func() { release() }()
	volNoteSandbox(sbx)
	t.Cleanup(func() {
		if mark, ok := volKnownMark(sbx); ok {
			volForget(sbx, mark)
		}
	})
	now := &vmEntry{}
	track(t, sbx, now)
	volReapStaleVM(sbx, beat()[sbx])
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, running := volReaping.Load(sbx); !running {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the reap did not finish; calls %v", calls())
		}
	}
	if got := strings.Join(calls(), ","); got != "commit" {
		t.Fatalf("calls %q; want the commit alone", got)
	}
	vmsMu.Lock()
	defer vmsMu.Unlock()
	if vms[sbx] != now {
		t.Fatal("the VM lost its entry")
	}
}

func TestDeleteHoldsCommitsBetweenItsFinalCommitAndTheVMStop(t *testing.T) {
	src := stripGoComments(readSource(t, "main.go"))
	i := strings.Index(src, `case "sandbox.delete":`)
	if i < 0 {
		t.Fatal("sandbox.delete handler not found")
	}
	body := src[i:]
	final := strings.Index(body, "volFinalCommit(p.SandboxID, volGuestAlive)")
	hold := strings.Index(body, "volHoldForTeardown(p.SandboxID)")
	stop := strings.Index(body, "stopVM(p.SandboxID)")
	if final < 0 || hold < 0 || stop < 0 || !(final < hold && hold < stop) {
		t.Fatalf("sandbox.delete must hold its mounts' commits after their final commit and before the VM stops (final=%d hold=%d stop=%d)", final, hold, stop)
	}
}

func TestStaleListSparesASandboxBeingTornDown(t *testing.T) {
	for _, op := range []string{"sandbox.delete", "sandbox.stop", "sandbox.archive"} {
		if !vmTeardownOps[op] {
			t.Errorf("%s tears the VM down and saves its volumes but does not hold off the stale reap", op)
		}
	}
	src := stripGoComments(readSource(t, "main.go"))
	if !strings.Contains(src, "if vmLifecycleOps[c.Op] || vmTeardownOps[c.Op] {") {
		t.Fatal("handle() no longer holds a sandbox being torn down against the stale reap")
	}
	reaped := withStaleReapRecorder(t)
	const deleting = "sbx_stale_deleting"
	release := holdBootAgainstStaleReap(deleting, time.Now().Add(time.Minute)) // what handle() takes for sandbox.delete
	applyStaleList([]string{deleting}, beat())
	if len(*reaped) != 0 {
		t.Fatalf("reaped %v under a delete in flight on this host", *reaped)
	}
	release()
	applyStaleList([]string{deleting}, beat())
	if len(*reaped) != 1 {
		t.Fatalf("reaped %v once the delete ended; the deferral must not become a cancel", *reaped)
	}
}
