package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// The control plane judges a beat's owned set against the moment the beat
// ARRIVES: a running sandbox started more than 60 s ago that is missing from
// the list is marked failed-start, and the next beat reaps its VM as stale.
// So the list has to describe the host at send time. A VM that entered the
// vms map while the beat was still gathering telemetry (a stalled probe can
// hold a beat for over a minute) must be on the beat that finally goes out.
func TestHeartbeatOwnedSetIsSnapshottedAtSend(t *testing.T) {
	oldID, oldURL, oldHook := hostID, cpURL, heartbeatBeforeSend
	vmsMu.Lock()
	saved := vms
	vms = map[string]*vmEntry{}
	vmsMu.Unlock()
	defer func() {
		hostID, cpURL, heartbeatBeforeSend = oldID, oldURL, oldHook
		vmsMu.Lock()
		vms = saved
		vmsMu.Unlock()
	}()

	var body struct {
		Owned      []string `json:"ownedSandboxes"`
		OwnedAgeMs *int64   `json:"ownedSandboxesAgeMs"`
		BuildMs    *int64   `json:"heartbeatBuildMs"`
	}
	posted := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/hosts/host_owned_at_send/heartbeat" {
			t.Errorf("path = %q", r.URL.Path)
		}
		posted = true
		_ = json.NewDecoder(r.Body).Decode(&body)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()
	hostID, cpURL = "host_owned_at_send", srv.URL

	// A sandbox launched while this beat was still building.
	heartbeatBeforeSend = func() {
		vmsMu.Lock()
		vms["sbx_late"] = &vmEntry{}
		vmsMu.Unlock()
	}

	heartbeatOnce(1)

	if !posted {
		t.Fatal("heartbeatOnce did not post a heartbeat")
	}
	if len(body.Owned) != 1 || body.Owned[0] != "sbx_late" {
		t.Fatalf("ownedSandboxes = %v, want [sbx_late]: the owned set was captured before the beat finished building, so a VM launched during the build is reported absent and the control plane reaps it", body.Owned)
	}
	if body.OwnedAgeMs == nil || *body.OwnedAgeMs < 0 || *body.OwnedAgeMs >= 1000 {
		t.Fatalf("ownedSandboxesAgeMs = %v, want present and under 1000", body.OwnedAgeMs)
	}
	if body.BuildMs == nil || *body.BuildMs < 0 {
		t.Fatalf("heartbeatBuildMs = %v, want present and non-negative", body.BuildMs)
	}
}
