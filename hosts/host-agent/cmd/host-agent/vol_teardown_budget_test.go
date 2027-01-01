package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// teardownVold serves a sandbox's read/write mounts for a teardown: the
// commit of "vm_slow*" never lands (its upload is stuck on the object store),
// that of "vm_bad*" fails, and the rest land. It records the peak of commits
// in flight at once and every close request.
type teardownVold struct {
	mu       sync.Mutex
	closes   map[string]json.RawMessage
	inFlight atomic.Int32
	peak     atomic.Int32
}

func newTeardownVold(t *testing.T, sandboxID string, mounts []string) *teardownVold {
	t.Helper()
	v := &teardownVold{closes: map[string]json.RawMessage{}}
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := strings.TrimPrefix(r.URL.Path, "/v1/")
		if p == "mounts" {
			v.mu.Lock()
			out := []vold.MountInfo{}
			for _, id := range mounts {
				if _, closed := v.closes[id]; closed {
					continue
				}
				var mi vold.MountInfo
				mi.MountID, mi.SandboxID, mi.Generation, mi.DirtyBytes = id, sandboxID, 1, 1<<20
				out = append(out, mi)
			}
			v.mu.Unlock()
			_ = json.NewEncoder(w).Encode(out)
			return
		}
		id, action, _ := strings.Cut(strings.TrimPrefix(p, "mounts/"), "/")
		switch action {
		case "commit":
			n := v.inFlight.Add(1)
			defer v.inFlight.Add(-1)
			for p := v.peak.Load(); n > p && !v.peak.CompareAndSwap(p, n); p = v.peak.Load() {
			}
			switch {
			case strings.HasPrefix(id, "vm_slow"):
				<-r.Context().Done() // the upload outlasts whoever waits for it
				return
			case strings.HasPrefix(id, "vm_bad"):
				time.Sleep(100 * time.Millisecond)
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"s3: put: 503 SlowDown","code":"commit_failed","retryable":true}`))
				return
			}
			time.Sleep(100 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(vold.CommitResult{Outcome: "fast"})
		case "close":
			var body json.RawMessage
			_ = json.NewDecoder(r.Body).Decode(&body)
			v.mu.Lock()
			v.closes[id] = body
			v.mu.Unlock()
			// A close never waits on the object store: a dirty mount answers
			// at once, its overlays kept for the closed mount to commit.
			flushed := !strings.HasPrefix(id, "vm_slow") && !strings.HasPrefix(id, "vm_bad")
			_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: flushed})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	setVoldClient(t, vold.NewClient(sock))
	return v
}

func withTeardownBudget(t *testing.T, d time.Duration) {
	t.Helper()
	prev := volTeardownBudget
	volTeardownBudget = d
	t.Cleanup(func() { volTeardownBudget = prev })
}

func recordVolReports(t *testing.T) func() map[string]vold.MountReport {
	t.Helper()
	var mu sync.Mutex
	got := map[string]vold.MountReport{}
	prev := volReportFn
	volReportFn = func(_ context.Context, mountID string, r vold.MountReport) error {
		mu.Lock()
		defer mu.Unlock()
		got[mountID] = r
		return nil
	}
	t.Cleanup(func() { volReportFn = prev })
	return func() map[string]vold.MountReport {
		mu.Lock()
		defer mu.Unlock()
		out := map[string]vold.MountReport{}
		for k, v := range got {
			out[k] = v
		}
		return out
	}
}

func noteTeardownSandbox(t *testing.T, sbx string) {
	t.Helper()
	volNoteSandbox(sbx)
	t.Cleanup(func() {
		if mark, ok := volKnownMark(sbx); ok {
			volForget(sbx, mark)
		}
	})
}

// A delete's or stop's final commits run side by side within one budget, and
// a mount whose commit is stuck on the object store or fails holds up neither
// the VM's teardown nor the close past it: one after another, 90 s each, they
// kept the VM up for minutes. The close keeps such a mount's overlays (no
// discard) and reports it unflushed, and the closed mount commits it later.
func TestTeardownFinalCommitsRunSideBySideWithinTheBudget(t *testing.T) {
	const sbx = "sbx_teardown_budget"
	mounts := []string{"vm_slow_a", "vm_slow_b", "vm_bad_c", "vm_ok_d"}
	v := newTeardownVold(t, sbx, mounts)
	noteTeardownSandbox(t, sbx)
	reports := recordVolReports(t)
	const budget = 400 * time.Millisecond
	withTeardownBudget(t, budget)

	t0 := time.Now()
	failed := volFinalCommit(sbx, true)
	committed := time.Since(t0)
	volHoldForTeardown(sbx)
	unflushed := volCloseAll(sbx, true)
	took := time.Since(t0)

	if committed > budget+time.Second || took > budget+2*time.Second {
		t.Fatalf("final commits took %s and the teardown %s; want both within the budget (%s) of four stuck or failing mounts", committed, took, budget)
	}
	if v.peak.Load() < int32(len(mounts)) {
		t.Fatalf("at most %d commits ran at once; want all %d side by side", v.peak.Load(), len(mounts))
	}
	var gotFailed []string
	for id := range failed {
		gotFailed = append(gotFailed, id)
	}
	sort.Strings(gotFailed)
	if strings.Join(gotFailed, ",") != "vm_bad_c,vm_slow_a,vm_slow_b" {
		t.Fatalf("failed = %v; want the stuck and the failing mounts", gotFailed)
	}
	v.mu.Lock()
	for _, id := range mounts {
		body, ok := v.closes[id]
		if !ok {
			t.Errorf("%s was never closed", id)
			continue
		}
		var req struct {
			Discard bool `json:"discard"`
		}
		_ = json.Unmarshal(body, &req)
		if req.Discard {
			t.Errorf("%s was closed with a discard; its overlay must be kept", id)
		}
	}
	v.mu.Unlock()
	var left []string
	for _, u := range unflushed {
		left = append(left, u.MountID)
	}
	if strings.Join(left, ",") != "vm_bad_c,vm_slow_a,vm_slow_b" {
		t.Fatalf("unflushed = %v; want the mounts whose commit did not land, kept for the closed mount to commit", left)
	}
	r := reports()
	for _, id := range []string{"vm_slow_a", "vm_slow_b", "vm_bad_c"} {
		if r[id].State != "unflushed" {
			t.Errorf("%s reported %+v; want unflushed", id, r[id])
		}
	}
	if r["vm_ok_d"].State != "unmounted" {
		t.Errorf("vm_ok_d reported %+v; want unmounted", r["vm_ok_d"])
	}
}

// A stale reap of a sandbox whose guest does not answer and whose commits do
// not land tears it down within the budget, not one commit timeout per mount
// (rig: two volumes kept such a VM alive 42 s).
func TestStaleReapWithStuckCommitsFinishesWithinTheBudget(t *testing.T) {
	const sbx = "sbx_teardown_reap"
	newTeardownVold(t, sbx, []string{"vm_slow_1", "vm_slow_2", "vm_slow_3"})
	noteTeardownSandbox(t, sbx)
	recordVolReports(t)
	const budget = 300 * time.Millisecond
	withTeardownBudget(t, budget)

	t0 := time.Now()
	volReapStaleVM(sbx, reportedVM{})
	for {
		if _, running := volReaping.Load(sbx); !running {
			break
		}
		if time.Since(t0) > 10*time.Second {
			t.Fatal("the reap never finished")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if took := time.Since(t0); took > budget+2*time.Second {
		t.Fatalf("the reap took %s; want it within the budget (%s), whatever the number of stuck mounts", took, budget)
	}
}
