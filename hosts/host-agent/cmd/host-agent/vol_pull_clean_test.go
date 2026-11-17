package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A pull right after a delete must commit the delete. The device looked
// clean (the guest still held the unlink in its page cache and journal), so
// the pull answered commit: null and the head kept the file until the next
// cadence save. The pull now syncs the guest before trusting Clean, and
// unmounts with a hold so writes meanwhile cannot land under the mount point.
func TestVolPullAfterADeleteSyncsTheGuestAndCommits(t *testing.T) {
	const sbx, mount = "sbx_pullclean", "vm_pullclean"
	head := vold.CommitRef{CommitID: "vc_head", ImageSha: "img_head"}

	var mu sync.Mutex
	synced, commits := false, 0
	var guestOps []string
	var unmountHold bool
	fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
		var op string
		_ = json.Unmarshal(req["op"], &op)
		mu.Lock()
		guestOps = append(guestOps, op)
		switch op {
		case "vol_sync":
			synced = true // the unlink reaches the device
		case "vol_unmount":
			_ = json.Unmarshal(req["hold"], &unmountHold)
		}
		mu.Unlock()
		_ = writeJSON(c, volGuestResp{OK: true})
	})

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
		case p == "mounts/"+mount && r.Method == http.MethodGet:
			mi := vold.MountInfo{MountPath: "/data", BaseRef: head}
			mi.MountID, mi.SandboxID, mi.Generation = mount, sbx, 1
			mi.Device.CHID, mi.Device.Serial = "vol1", "pv-pullclean"
			mi.Clean = !synced
			_ = json.NewEncoder(w).Encode(mi)
		case p == "mounts/"+mount+"/commit":
			commits++
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: "vc_delete", Outcome: "fast",
				Ref: &vold.CommitRef{CommitID: "vc_delete", ImageSha: "img_delete"}})
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"not in this test"}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	vmsMu.Lock()
	vms[sbx] = &vmEntry{apiSock: filepath.Join(t.TempDir(), "api.sock"), cpu: 1}
	vmsMu.Unlock()
	t.Cleanup(func() {
		_ = srv.Close()
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		vmsMu.Lock()
		delete(vms, sbx)
		vmsMu.Unlock()
		volKnownMu.Lock()
		delete(volKnown, sbx)
		volKnownMu.Unlock()
	})

	// The next generation's open is not served here: the pull stops after its
	// commit, which is the part under test.
	res, err := volPull(context.Background(), sbx, mount, &head)
	mu.Lock()
	defer mu.Unlock()
	if err == nil && res["commit"] == nil {
		t.Fatalf("the pull answered without committing the delete: %v", res)
	}
	if commits != 1 {
		t.Fatalf("daemon saw %d commits, want the pull's 1 (guest ops %v)", commits, guestOps)
	}
	if len(guestOps) < 3 || strings.Join(guestOps[:3], ",") != "vol_busy,vol_sync,vol_unmount" {
		t.Fatalf("guest was asked %v, want busy, sync, then unmount", guestOps)
	}
	if !unmountHold {
		t.Fatal("the pull's unmount did not ask the guest to hold the mount point")
	}
}

// A pull whose commit is a noop on a base newer than the head its request
// carried opens the next generation at that base (or the settled head), never
// at the request's head. Rig 2026-11-08: the control plane read the head
// before the mount's own fsync save landed; the pull's commit found nothing
// new, opened the next generation at that older head, and the guest's own
// saved file vanished from its view.
func TestVolPullNoopOnANewerBaseNeverOpensTheStaleHead(t *testing.T) {
	const sbx, mount = "sbx_pullstale", "vm_pullstale"
	stale := vold.CommitRef{CommitID: "vc_stale", ImageSha: "img_stale"}
	own := vold.CommitRef{CommitID: "vc_own", ImageSha: "img_own"}

	fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
		_ = writeJSON(c, volGuestResp{OK: true})
	})
	var mu sync.Mutex
	var openedAt string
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
		case p == "mounts/"+mount && r.Method == http.MethodGet:
			mi := vold.MountInfo{MountPath: "/data", BaseRef: own}
			mi.MountID, mi.SandboxID, mi.Generation = mount, sbx, 1
			mi.Device.CHID, mi.Device.Serial = "vol1", "pv-pullstale"
			mi.Clean = false // thaw noise the commit then finds nothing in
			_ = json.NewEncoder(w).Encode(mi)
		case p == "mounts/"+mount+"/commit":
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: own.CommitID, Outcome: "noop", HeadCommitID: own.CommitID, Ref: &own})
		case p == "open":
			var spec vold.MountSpec
			_ = json.NewDecoder(r.Body).Decode(&spec)
			openedAt = spec.Commit.CommitID
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"not in this test"}`))
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"not in this test"}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	// The control plane does not answer the head read: the pull falls back
	// to the mount's base.
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	origURL := cpURL
	cpURL = cp.URL
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	vmsMu.Lock()
	vms[sbx] = &vmEntry{apiSock: filepath.Join(t.TempDir(), "api.sock"), cpu: 1}
	vmsMu.Unlock()
	t.Cleanup(func() {
		_ = srv.Close()
		cp.Close()
		cpURL = origURL
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		vmsMu.Lock()
		delete(vms, sbx)
		vmsMu.Unlock()
		volKnownMu.Lock()
		delete(volKnown, sbx)
		volKnownMu.Unlock()
	})

	_, _ = volPull(context.Background(), sbx, mount, &stale)
	mu.Lock()
	defer mu.Unlock()
	if openedAt != own.CommitID {
		t.Fatalf("the next generation opened at %q, want the mount's own base %q (never the stale request head)", openedAt, own.CommitID)
	}
}

// noopPullOpenedAt runs a pull whose commit is a noop on base, in a mount
// that opened its generation at mounted, for a request carrying reqHead; the
// control plane answers the settled head read with cpHead (nil: 404). It
// returns the commit the next generation was opened at.
func noopPullOpenedAt(t *testing.T, sbx, mount string, base, mounted, reqHead vold.CommitRef, cpHead *vold.CommitRef) string {
	t.Helper()
	fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
		_ = writeJSON(c, volGuestResp{OK: true})
	})
	var mu sync.Mutex
	var openedAt string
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
		case p == "mounts/"+mount && r.Method == http.MethodGet:
			mi := vold.MountInfo{MountPath: "/data", BaseRef: base, Mounted: mounted}
			mi.MountID, mi.SandboxID, mi.Generation = mount, sbx, 1
			mi.Device.CHID, mi.Device.Serial = "vol1", "pv-"+mount
			_ = json.NewEncoder(w).Encode(mi)
		case p == "mounts/"+mount+"/commit":
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: base.CommitID, Outcome: "noop", HeadCommitID: base.CommitID, Ref: &base})
		case p == "open":
			var spec vold.MountSpec
			_ = json.NewDecoder(r.Body).Decode(&spec)
			openedAt = spec.Commit.CommitID
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"not in this test"}`))
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"not in this test"}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cpHead == nil || !strings.HasSuffix(r.URL.Path, "/head") || r.URL.Query().Get("settled") != "1" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(vold.HeadResp{Head: *cpHead})
	}))
	origURL := cpURL
	cpURL = cp.URL
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	vmsMu.Lock()
	vms[sbx] = &vmEntry{apiSock: filepath.Join(t.TempDir(), "api.sock"), cpu: 1}
	vmsMu.Unlock()
	t.Cleanup(func() {
		_ = srv.Close()
		cp.Close()
		cpURL = origURL
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		vmsMu.Lock()
		delete(vms, sbx)
		vmsMu.Unlock()
		volKnownMu.Lock()
		delete(volKnown, sbx)
		volKnownMu.Unlock()
	})

	_, _ = volPull(context.Background(), sbx, mount, &reqHead)
	mu.Lock()
	defer mu.Unlock()
	return openedAt
}

// A pull with nothing to commit, on a mount that committed nothing of its own
// since it opened, while another mount moved the head: the base is older than
// the request's head, so the settled head (the request's head again) is the
// answer. It was taken for a stale head and the pull reopened at the old
// base: the mount never saw the other mount's commits.
func TestVolPullNoopOnAnOlderBaseOpensTheHead(t *testing.T) {
	old := vold.CommitRef{CommitID: "vc_old", ImageSha: "img_old"}
	head := vold.CommitRef{CommitID: "vc_head", ImageSha: "img_head"}
	if got := noopPullOpenedAt(t, "sbx_pullbehind", "vm_pullbehind", old, old, head, &head); got != head.CommitID {
		t.Fatalf("the next generation opened at %q, want the head %q", got, head.CommitID)
	}
}

// The case the stale-head check is for: the base is the mount's own commit,
// and the control plane's settled head is still the request's head, which
// predates it. The pull keeps the base.
func TestVolPullNoopOnAnOwnBaseNeverTakesTheSameStaleHead(t *testing.T) {
	opened := vold.CommitRef{CommitID: "vc_opened", ImageSha: "img_opened"}
	own := vold.CommitRef{CommitID: "vc_own", ImageSha: "img_own"}
	if got := noopPullOpenedAt(t, "sbx_pullown", "vm_pullown", own, opened, opened, &opened); got != own.CommitID {
		t.Fatalf("the next generation opened at %q, want the mount's own base %q (never the stale request head)", got, own.CommitID)
	}
}
