package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// runWithin runs one volume.sync of the rig's mount whose own budget ends
// after d: the result, or what it failed with.
func (rig *settleRig) runWithin(d time.Duration) (map[string]any, string) {
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	payload, _ := json.Marshal(map[string]string{"sandboxId": rig.sbx, "mountId": rig.mount})
	res, msg, _ := handleVolCommand(ctx, hostCommand{ID: "cmd_deadline", Op: "volume.sync", Payload: payload})
	r, _ := res.(map[string]any)
	return r, msg
}

// A control plane whose database stalls (prod 2026-10-29, statement
// timeouts at 10:29Z and 12:43-12:45Z) keeps every wait a sync makes before
// it applies anything from ending: the commit's merge, the hold behind a
// commit in flight, the head read. Each ran into the sync's deadline and
// failed the command, which paged:
//
//	sync: head: Get ".../head?settled=1&waitMs=N": context deadline exceeded
//	Post http://vold/v1/mounts/<id>/commit: context deadline exceeded
//	sync: hold commits: Post http://vold/v1/mounts/<id>/hold: context deadline exceeded
//
// Nothing was applied, so each is a deferral the host retries.
func TestVolSyncStalledWaitsDeferTheSync(t *testing.T) {
	prevRun := volSyncRetryRun
	volSyncRetryRun = func(string, string) {}
	t.Cleanup(func() { volSyncRetryRun = prevRun })
	stall := func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }
	for name, setup := range map[string]func(*settleRig){
		"commit merge": func(rig *settleRig) { rig.commit = stall },
		"hold": func(rig *settleRig) {
			rig.hold = func(w http.ResponseWriter, r *http.Request, ms int64) bool {
				if ms > 0 {
					stall(w, r) // behind a commit in flight that does not end
				}
				return ms > 0
			}
		},
		"head": func(rig *settleRig) { rig.head = func(w http.ResponseWriter, r *http.Request, _ int) { stall(w, r) } },
	} {
		t.Run(name, func(t *testing.T) {
			rig := newSettleRig(t, "sbx_stall", "vm_stall_"+strings.ReplaceAll(name, " ", "_"), false)
			setup(rig)
			r, msg := rig.runWithin(6 * time.Second)
			if msg != "" {
				t.Fatalf("the sync failed (and would page): %s", msg)
			}
			if r["deferred"] != "stalled" {
				t.Fatalf("result = %v, want deferred=stalled", r)
			}
		})
	}
}

// volLogStallCP is a control plane whose change-log read stalls (status 0)
// or answers status with body.
func volLogStallCP(t *testing.T, status int, body string) {
	t.Helper()
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if status == 0 {
			<-r.Context().Done()
			return
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(cp.Close)
	prevCP, prevRoot, prevRun := cpURL, dataRoot, volLogRetryRun
	cpURL, dataRoot = cp.URL, t.TempDir()
	volLogRetryRun = func(json.RawMessage) {}
	t.Cleanup(func() {
		cpURL, dataRoot, volLogRetryRun = prevCP, prevRoot, prevRun
		volLogRetryMu.Lock()
		for m, r := range volLogRetries {
			r.timer.Stop()
			delete(volLogRetries, m)
		}
		volLogRetryMu.Unlock()
	})
}

// A change-log read the stalled control plane did not answer, or shed,
// failed the volume.logapply (prod: "read log: Get .../vol/mounts/<id>/log:
// context deadline exceeded"), which paged. It defers: the host keeps what
// it had not applied and runs again itself.
func TestVolLogApplyStalledReadDefers(t *testing.T) {
	for name, c := range map[string]struct {
		status int
		body   string
	}{
		"stalled":  {0, ""},
		"db reset": {503, `{"error":"database connection reset, retry","code":"unavailable"}`},
	} {
		t.Run(name, func(t *testing.T) {
			volLogStallCP(t, c.status, c.body)
			mount := "vm_logstall_" + strings.ReplaceAll(name, " ", "_")
			ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
			defer cancel()
			payload, _ := json.Marshal(map[string]string{"sandboxId": "sbx_logstall", "mountId": mount})
			res, msg, _ := handleVolCommand(ctx, hostCommand{ID: "cmd_logstall", Op: "volume.logapply", Payload: payload})
			if msg != "" {
				t.Fatalf("the log apply failed (and would page): %s", msg)
			}
			if r, _ := res.(map[string]any); r["deferred"] != "cp_busy" {
				t.Fatalf("result = %v, want deferred=cp_busy", res)
			}
		})
	}
	// Any other refusal of the route still fails.
	volLogStallCP(t, 400, `{"error":"bad cursor"}`)
	payload, _ := json.Marshal(map[string]string{"sandboxId": "sbx_logstall", "mountId": "vm_logstall_bad"})
	if _, msg, _ := handleVolCommand(context.Background(), hostCommand{ID: "cmd_logbad", Op: "volume.logapply", Payload: payload}); msg == "" {
		t.Fatal("a 400 log read did not fail")
	}
}

// volHoldStallVold is a daemon whose commit holds wait out a commit in
// flight that does not end; releases answer at once.
func volHoldStallVold(t *testing.T) string {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b struct {
			HoldMs int64 `json:"holdMs"`
		}
		_ = json.NewDecoder(r.Body).Decode(&b)
		if strings.HasSuffix(r.URL.Path, "/hold") && b.HoldMs > 0 {
			<-r.Context().Done()
			return
		}
		_, _ = w.Write([]byte(`{}`))
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return sock
}
