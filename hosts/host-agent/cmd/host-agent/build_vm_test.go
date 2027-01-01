package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// The control plane has no row for a build VM: an id it is told of and does
// not know is answered as stale, and the agent then ends that VM.
func TestBuildVMsStayOffTheControlPlanesBooksAndGuestSweeps(t *testing.T) {
	newWarmRig(t)
	vmsMu.Lock()
	vms["sbx_REAL"], vms[buildVMPrefix+"1"] = &vmEntry{}, &vmEntry{}
	vmsMu.Unlock()
	owned, inMap := ownedSandboxSnapshot()
	if len(owned) != 1 || owned[0] != "sbx_REAL" || len(inMap) != 1 {
		t.Fatalf("owned %v, in the map %v", owned, inMap)
	}
	for file, fn := range map[string]string{"guest_trim.go": "func trimAllGuests(", "guest_tmp.go": "func migrateAllGuestsTmp("} {
		if !strings.Contains(funcBody(t, srcOf(t, file), fn), "isBuildVM(id)") {
			t.Errorf("%s) reaches a build VM's guest", fn)
		}
	}
}

// Its hypervisor's death ends its build, which says so itself; a sandbox's is
// still told to the control plane.
func TestABuildVMsDeathIsNotPublished(t *testing.T) {
	newWarmRig(t)
	var posts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		posts.Add(1)
		_, _ = w.Write([]byte("{}"))
	}))
	defer srv.Close()
	oldURL := cpURL
	cpURL = srv.URL
	defer func() { cpURL = oldURL }()
	for id, want := range map[string]int32{buildVMPrefix + "1": 0, "sbx_REAL": 1} {
		posts.Store(0)
		vmsMu.Lock()
		vms[id] = &vmEntry{epoch: 7}
		vmsMu.Unlock()
		releaseDeadVM(id, "pid=1 test", true, 7)
		vmsMu.Lock()
		_, tracked := vms[id]
		vmsMu.Unlock()
		if tracked {
			t.Errorf("%s is still tracked", id)
		}
		if got := posts.Load(); got != want {
			t.Errorf("%s: %d reports to the control plane, want %d", id, got, want)
		}
		posts.Store(0)
		publishSandboxFailed(id, "test")
		if got := posts.Load(); got != want {
			t.Errorf("%s: publishSandboxFailed sent %d, want %d", id, got, want)
		}
	}
}
