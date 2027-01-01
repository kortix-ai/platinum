package main

import (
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

// helperRig is one sandbox volume on a stand-in vold, for the guest helper's
// requests. commit answers each commit; listed says whether the mount is
// still listed.
type helperRig struct {
	sbx, mount, serial string
	sock               string
	commits            atomic.Int32
	mu                 sync.Mutex
	commit             func(w http.ResponseWriter, r *http.Request, n int32)
	listed             bool
}

func newHelperRig(t *testing.T, install bool) *helperRig {
	t.Helper()
	rig := &helperRig{sbx: "sbx_helper_" + strings.ReplaceAll(t.Name(), "/", "_"), mount: "mnt_helper", serial: "ptvol-helper", listed: true}
	rig.sock = filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", rig.sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/mounts":
			rig.mu.Lock()
			listed := rig.listed
			rig.mu.Unlock()
			out := []vold.MountInfo{}
			if listed {
				mi := vold.MountInfo{MountPath: "/data"}
				mi.MountID, mi.SandboxID, mi.Generation = rig.mount, rig.sbx, 1
				mi.Device.Serial = rig.serial
				out = append(out, mi)
			}
			_ = json.NewEncoder(w).Encode(out)
		case strings.HasSuffix(r.URL.Path, "/commit"):
			n := rig.commits.Add(1)
			if rig.commit != nil {
				rig.commit(w, r, n)
				return
			}
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_1", Outcome: "committed", HeadCommitID: "vc_1"})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	volClientMu.Lock()
	prevC := volClientV
	volClientV = nil
	if install {
		volClientV = vold.NewClient(rig.sock)
	}
	volClientMu.Unlock()
	volNoteSandbox(rig.sbx)
	prevWin, prevMin, prevMax := volHelperRetryWindow, volHelperBackoffMin, volHelperBackoffMax
	volHelperRetryWindow, volHelperBackoffMin, volHelperBackoffMax = 5*time.Second, 20*time.Millisecond, 100*time.Millisecond
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volKnownMu.Lock()
		delete(volKnown, rig.sbx)
		volKnownMu.Unlock()
		volHelperRetryWindow, volHelperBackoffMin, volHelperBackoffMax = prevWin, prevMin, prevMax
	})
	return rig
}

func (rig *helperRig) commitReq() volHelperReq {
	return volHelperReq{Op: "vol.commit", Serial: rig.serial}
}

func codedErr(w http.ResponseWriter, code string, retryable bool) {
	w.WriteHeader(http.StatusConflict)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": "stand-in failure", "code": code, "retryable": retryable})
}

// A commit asked while the daemon is away (restarting) waits for it, instead
// of failing at once with "volume daemon unavailable".
func TestVolHelperCommitWaitsForDaemon(t *testing.T) {
	rig := newHelperRig(t, false)
	go func() {
		time.Sleep(400 * time.Millisecond)
		volSetClientForTest(vold.NewClient(rig.sock))
	}()
	start := time.Now()
	resp := volHelperServe(rig.sbx, rig.commitReq())
	if !resp.OK || resp.CommitID != "vc_1" {
		t.Fatalf("commit across a daemon restart: %+v", resp)
	}
	if el := time.Since(start); el < 300*time.Millisecond {
		t.Fatalf("answered in %v, before the daemon was back", el)
	}
}

// The wait is bounded: a daemon that never comes back fails the request
// (retryable) once the retry window ends.
func TestVolHelperDaemonAwayBounded(t *testing.T) {
	rig := newHelperRig(t, false)
	volHelperRetryWindow = 300 * time.Millisecond
	start := time.Now()
	resp := volHelperServe(rig.sbx, rig.commitReq())
	if resp.OK || resp.Code != "commit_failed" || !resp.Retryable {
		t.Fatalf("want a retryable commit_failed, got %+v", resp)
	}
	if el := time.Since(start); el > 2*time.Second {
		t.Fatalf("the wait ran %v, past its window", el)
	}
}

// A mount being reopened, or the daemon dying under the request (EOF), is
// tried again inside the one request.
func TestVolHelperCommitRetriesRetryable(t *testing.T) {
	rig := newHelperRig(t, true)
	rig.commit = func(w http.ResponseWriter, r *http.Request, n int32) {
		switch n {
		case 1:
			codedErr(w, "unavailable", true)
		case 2:
			// The daemon dies mid-request: the connection drops unanswered.
			conn, _, _ := w.(http.Hijacker).Hijack()
			conn.Close()
		default:
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_3", Outcome: "committed", HeadCommitID: "vc_3"})
		}
	}
	resp := volHelperServe(rig.sbx, rig.commitReq())
	if !resp.OK || resp.CommitID != "vc_3" {
		t.Fatalf("commit after two transient failures: %+v", resp)
	}
	if n := rig.commits.Load(); n != 3 {
		t.Fatalf("commit tries = %d, want 3", n)
	}
}

// A failure no wait for the daemon cures is answered at once: open files
// (busy), a commit refused for good, and any other failed commit, which the
// daemon retries itself (no object store, a guest that would not freeze).
func TestVolHelperCommitNoRetryOnFinal(t *testing.T) {
	for _, tc := range []struct {
		code      string
		retryable bool
	}{{"volume_busy", true}, {"mount_fenced", false}, {"commit_failed", true}} {
		t.Run(tc.code, func(t *testing.T) {
			rig := newHelperRig(t, true)
			rig.commit = func(w http.ResponseWriter, r *http.Request, n int32) { codedErr(w, tc.code, tc.retryable) }
			resp := volHelperServe(rig.sbx, rig.commitReq())
			if resp.OK || resp.Code != tc.code || resp.Retryable {
				t.Fatalf("got %+v", resp)
			}
			if n := rig.commits.Load(); n != 1 {
				t.Fatalf("commit tries = %d, want 1", n)
			}
		})
	}
}

// A mount that goes away after a commit try failed (its sandbox stopping)
// answers with that failure, not "not a volume".
func TestVolHelperMountGoneAfterFailure(t *testing.T) {
	rig := newHelperRig(t, true)
	rig.commit = func(w http.ResponseWriter, r *http.Request, n int32) {
		rig.mu.Lock()
		rig.listed = false
		rig.mu.Unlock()
		codedErr(w, "unavailable", true)
	}
	resp := volHelperServe(rig.sbx, rig.commitReq())
	if resp.OK || resp.Code != "unavailable" || resp.Retryable {
		t.Fatalf("got %+v, want the commit's failure, not retryable", resp)
	}
}

// A commit that ran longer than the retry window before its daemon died
// under it still gets tried again: the window counts the waiting, not the
// commit's own run.
func TestVolHelperCommitRetryAfterLongTry(t *testing.T) {
	rig := newHelperRig(t, true)
	volHelperRetryWindow = 300 * time.Millisecond
	rig.commit = func(w http.ResponseWriter, r *http.Request, n int32) {
		if n == 1 {
			time.Sleep(600 * time.Millisecond)
			conn, _, _ := w.(http.Hijacker).Hijack()
			conn.Close()
			return
		}
		_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_2", Outcome: "committed", HeadCommitID: "vc_2"})
	}
	resp := volHelperServe(rig.sbx, rig.commitReq())
	if !resp.OK || resp.CommitID != "vc_2" {
		t.Fatalf("commit after a long try lost its daemon: %+v", resp)
	}
}

// A wait finds the daemon away no longer than its own timeout, and ends as a
// wait does.
func TestVolHelperWaitDaemonAwayBoundedByTimeout(t *testing.T) {
	rig := newHelperRig(t, false)
	start := time.Now()
	resp := volHelperServe(rig.sbx, volHelperReq{Op: "vol.wait", Serial: rig.serial, Commit: "vc_1", TimeoutMs: 300})
	if resp.OK || resp.Code != "wait_timeout" {
		t.Fatalf("want wait_timeout, got %+v", resp)
	}
	if el := time.Since(start); el > 2*time.Second {
		t.Fatalf("the wait ran %v, past its 300 ms timeout", el)
	}
}

// timeout_ms sets how long a commit may run: past the default when asked,
// and an old helper, which sends none, keeps the default.
func TestVolHelperCommitTimeout(t *testing.T) {
	rig := newHelperRig(t, true)
	rig.commit = func(w http.ResponseWriter, r *http.Request, n int32) {
		select {
		case <-r.Context().Done():
		case <-time.After(200 * time.Millisecond):
		}
		_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_1", Outcome: "committed"})
	}
	req := rig.commitReq()
	req.TimeoutMs = 50
	if resp := volHelperServe(rig.sbx, req); resp.OK || resp.Retryable || resp.TimeoutMs != 50 {
		t.Fatalf("a commit past its 50 ms timeout: %+v", resp)
	}
	for _, tc := range []struct {
		ms   int64
		want time.Duration
	}{{0, volHelperOpTimeout}, {int64((20 * time.Minute) / time.Millisecond), 20 * time.Minute}, {int64((3 * time.Hour) / time.Millisecond), volHelperOpMax}} {
		if got := volHelperOpBound(volHelperReq{Op: "vol.commit", TimeoutMs: tc.ms}); got != tc.want {
			t.Fatalf("timeout_ms=%d: bound %v, want %v", tc.ms, got, tc.want)
		}
	}
	if got := volHelperOpBound(volHelperReq{Op: "vol.wait", TimeoutMs: 1000}); got != volHelperOpTimeout {
		t.Fatalf("vol.wait bound %v: its timeout_ms is the wait's, not the request's", got)
	}
}

func volSetClientForTest(c *vold.Client) {
	volClientMu.Lock()
	volClientV = c
	volClientMu.Unlock()
}
