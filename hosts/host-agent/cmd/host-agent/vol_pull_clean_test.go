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

// pullNoopOpensAt runs a pull whose commit is a noop on base and reports the
// commit the next generation was opened at. The control plane's head reads
// answer cpHead, settled; a read that asks fromLanded=1 also gets landed
// (whether base is on that head) unless landed is nil, as from a control
// plane that predates it. The open itself is refused: the pull stops there.
func pullNoopOpensAt(t *testing.T, base vold.CommitRef, reqHead *vold.CommitRef, cpHead vold.CommitRef, landed *bool) string {
	t.Helper()
	const sbx, mount = "sbx_pullnoop", "vm_pullnoop"
	opened := vold.CommitRef{CommitID: "vc_opened", ImageSha: "img_opened"} // what this generation opened at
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
			mi := vold.MountInfo{MountPath: "/data", BaseRef: base, Mounted: opened}
			mi.MountID, mi.SandboxID, mi.Generation = mount, sbx, 1
			mi.Device.CHID, mi.Device.Serial = "vol1", "pv-pullnoop"
			mi.Clean = true // nothing to commit: the guest wrote nothing since its base
			_ = json.NewEncoder(w).Encode(mi)
		case p == "mounts/"+mount+"/commit":
			b := base
			_ = json.NewEncoder(w).Encode(vold.CommitResult{CommitID: b.CommitID, Outcome: "noop", HeadCommitID: b.CommitID, Ref: &b})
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
		if !strings.HasSuffix(r.URL.Path, "/vol/mounts/"+mount+"/head") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		out := map[string]any{"head": cpHead}
		if q := r.URL.Query(); landed != nil && q.Get("fromLanded") == "1" && q.Get("from") == base.CommitID {
			out["fromLanded"] = *landed
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(out)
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
	_, _ = volPull(context.Background(), sbx, mount, reqHead)
	mu.Lock()
	defer mu.Unlock()
	return openedAt
}

var (
	pullB0  = vold.CommitRef{CommitID: "vc_b0", ImageSha: "img_b0"}   // the mount's base, a head
	pullB1  = vold.CommitRef{CommitID: "vc_b1", ImageSha: "img_b1"}   // a files-API write on b0
	pullOwn = vold.CommitRef{CommitID: "vc_own", ImageSha: "img_own"} // a save of the mount's own
	pullB2  = vold.CommitRef{CommitID: "vc_b2", ImageSha: "img_b2"}   // a files-API write on own
)

func landedIs(b bool) *bool { return &b }

// A git-mode pull must move a clean mount that is behind the head to the
// head. Prod 2026-11-16 (docs verification): a files-API write committed B1
// over the mount's B0; the pull's commit was a noop on base B0, and since B0
// was not the request's head the pull took it for a save of the mount's own
// that landed after that head was read. It asked the control plane for the
// settled head, got B1 again, read "the same head" as stale, and reopened the
// mount at B0: noop, mounted_commit_id != head_commit_id, stale: true, and
// the file never appeared. The control plane now says whether the base is on
// that head (by its head sequence), and when it is, the same head is current.
// The rig row keeps the case that logic was written for (#3075): a base newer
// than the request's head opens at the settled head, never at the request's.
func TestVolPullNoopOnABaseBehindTheHeadOpensTheHead(t *testing.T) {
	for _, tc := range []struct {
		name    string
		base    vold.CommitRef  // the mount's base, which the noop commit answers as its ref
		reqHead *vold.CommitRef // what the request carried (nil: the in-guest pt-vol pull)
		cpHead  vold.CommitRef  // the control plane's head now (settled)
		want    vold.CommitRef
	}{
		{"files-API commit, then pull", pullB0, &pullB1, pullB1, pullB1},
		{"files-API commit, then pt-vol pull", pullB0, nil, pullB1, pullB1},
		{"own save, then a files-API commit, then pull", pullOwn, &pullB2, pullB2, pullB2},
		{"own save landed after the request read the head (rig 2026-11-08)", pullOwn, &pullB0, pullOwn, pullOwn},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The base is on the control plane's head in every row.
			if got := pullNoopOpensAt(t, tc.base, tc.reqHead, tc.cpHead, landedIs(true)); got != tc.want.CommitID {
				t.Fatalf("the next generation opened at %q, want %q (base %s, head %s)", got, tc.want.CommitID, tc.base.CommitID, tc.cpHead.CommitID)
			}
		})
	}
}

// A settled head that is the request's own, while the mount's base is AHEAD
// of it, opens at the base: the guest keeps its own saved file. The base is
// a save of the mount's that is on no head: its merge was given up, or the
// control plane did not know its job; vold's merge wait drops both and the
// pull's commit answers noop, and a settled read counts only queued and
// running merges. Opened at the request's head, the next generation showed
// the guest without its own save (the #3075 data loss). A control plane that
// cannot say where the base is gets the same answer: the base, never a head
// that may predate it.
func TestVolPullNoopOnTheSameHeadWithTheBaseAheadOpensTheBase(t *testing.T) {
	for _, tc := range []struct {
		name    string
		base    vold.CommitRef
		reqHead vold.CommitRef
		landed  *bool
	}{
		{"own save not on the head", pullOwn, pullB0, landedIs(false)},
		{"own save, a control plane that cannot order it", pullOwn, pullB0, nil},
		{"files-API commit, a control plane that cannot order the base", pullB0, pullB1, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := tc.reqHead
			if got := pullNoopOpensAt(t, tc.base, &req, tc.reqHead, tc.landed); got != tc.base.CommitID {
				t.Fatalf("the next generation opened at %q, want the mount's base %q (the settled head was the request's %s)", got, tc.base.CommitID, tc.reqHead.CommitID)
			}
		})
	}
}
