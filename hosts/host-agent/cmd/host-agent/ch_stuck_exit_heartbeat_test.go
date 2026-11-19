package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// A CP that does not know chStuckExits (rolled back below it) 400s any beat
// carrying it. The agent resends that beat once without the key, and never
// sends the key again in this process: the host never ages to lost over it.
func TestHeartbeatDropsChStuckExitsForACPThatRefusesIt(t *testing.T) {
	var mu sync.Mutex
	var bodies []map[string]any
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		mu.Lock()
		bodies = append(bodies, b)
		mu.Unlock()
		if _, ok := b["chStuckExits"]; ok {
			http.Error(w, `{"error":"unrecognized key chStuckExits"}`, http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer cp.Close()
	prevURL := cpURL
	cpURL = cp.URL
	chStuckExitsRefused.Store(false)
	t.Cleanup(func() { cpURL = prevURL; chStuckExitsRefused.Store(false) })

	beat := func() map[string]any {
		b := map[string]any{"agentInstanceId": "test"}
		// The heartbeat's own gate (main.go).
		if !chStuckExitsRefused.Load() {
			b["chStuckExits"] = []chStuckExit{{SandboxID: "sbx_01M64RYV0QDVE3BRDBB8D05EBA", PID: 1860678, Since: "2026-10-30T17:37:18Z", Wchan: "submit_bio_wait", ThreadsInD: 4}}
		}
		return b
	}
	var resp map[string]any
	if err := postHeartbeat("/internal/hosts/h/heartbeat", beat(), &resp); err != nil {
		t.Fatalf("the resend without chStuckExits must succeed: %v", err)
	}
	if err := postHeartbeat("/internal/hosts/h/heartbeat", beat(), &resp); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(bodies) != 3 {
		t.Fatalf("POSTs = %d, want 3 (refused, resent once, then a beat without the key)", len(bodies))
	}
	if _, ok := bodies[0]["chStuckExits"]; !ok {
		t.Fatal("the first beat carries chStuckExits")
	}
	for i, b := range bodies[1:] {
		if _, ok := b["chStuckExits"]; ok {
			t.Fatalf("POST %d still carries chStuckExits", i+2)
		}
		if b["agentInstanceId"] != "test" {
			t.Fatalf("POST %d is not the same beat: %v", i+2, b)
		}
	}
	if !chStuckExitsRefused.Load() {
		t.Fatal("the refusal must stick for the life of the process")
	}
	// The real heartbeat builds the field behind the same gate.
	if !strings.Contains(srcOf(t, "main.go"), "len(stuck) > 0 && !chStuckExitsRefused.Load()") ||
		!strings.Contains(srcOf(t, "main.go"), "postHeartbeat(fmt.Sprintf(\"/internal/hosts/%s/heartbeat\", hostID), body, &resp)") {
		t.Fatal("the heartbeat must gate chStuckExits on the refusal and post through postHeartbeat")
	}
}

// Any other failure is the caller's: no resend, and the key is kept.
func TestHeartbeatDoesNotResendOnOtherFailures(t *testing.T) {
	calls := 0
	prev := heartbeatPost
	heartbeatPost = func(string, any, any) error {
		calls++
		return &httpStatusError{status: http.StatusServiceUnavailable}
	}
	chStuckExitsRefused.Store(false)
	t.Cleanup(func() { heartbeatPost = prev; chStuckExitsRefused.Store(false) })
	body := map[string]any{"chStuckExits": []chStuckExit{{PID: 1}}}
	if err := postHeartbeat("/x", body, nil); err == nil || calls != 1 {
		t.Fatalf("a 503 must not be resent: err=%v calls=%d", err, calls)
	}
	if _, ok := body["chStuckExits"]; !ok || chStuckExitsRefused.Load() {
		t.Fatal("a 503 says nothing about the key")
	}
	// A 400 on a beat without the key is not ours to fix either.
	heartbeatPost = func(string, any, any) error {
		calls++
		return &httpStatusError{status: http.StatusBadRequest}
	}
	calls = 0
	if err := postHeartbeat("/x", map[string]any{}, nil); err == nil || calls != 1 {
		t.Fatalf("a 400 without the key must not be resent: calls=%d", calls)
	}
	// A resend that is refused again is returned, never retried.
	calls = 0
	if err := postHeartbeat("/x", map[string]any{"chStuckExits": 1}, nil); err == nil || calls != 2 {
		t.Fatalf("one resend at most: calls=%d", calls)
	}
}
