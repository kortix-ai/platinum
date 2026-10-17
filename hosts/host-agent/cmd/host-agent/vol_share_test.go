package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefstest"
)

// volShareTestEnv gives a test its own data root, replica mount root and
// share registry, and puts the seams back afterwards.
func volShareTestEnv(t *testing.T) (mntRoot string) {
	t.Helper()
	oldRoot := dataRoot
	dataRoot = t.TempDir()
	mntRoot = t.TempDir()
	t.Setenv("PT_VOL_REPLICA_MNT_ROOT", mntRoot)
	oldGuest, oldReady, oldReport := volShareGuestFn, volShareReplicaReadyFn, volReportFn
	volSharesMu.Lock()
	volShares = map[string]map[string]volShareAtt{}
	volSharesMu.Unlock()
	t.Cleanup(func() {
		volSharesMu.Lock()
		ids := make([]string, 0, len(volShareListeners))
		for id := range volShareListeners {
			ids = append(ids, id)
		}
		volSharesMu.Unlock()
		for _, id := range ids {
			volShareStopListener(id)
		}
		volSharesMu.Lock()
		volShares = map[string]map[string]volShareAtt{}
		volSharesMu.Unlock()
		dataRoot = oldRoot
		volShareGuestFn, volShareReplicaReadyFn, volReportFn = oldGuest, oldReady, oldReport
	})
	volShareReplicaReadyFn = func(context.Context, string) error { return nil }
	return mntRoot
}

func TestVolMountsSplitIntoDevicesAndShares(t *testing.T) {
	raw := json.RawMessage(`[
	  {"mountId":"vm_A","volumeId":"vol_1","orgId":"o","mountPath":"/data","generation":2,"commit":{"commitId":"vc_1"}},
	  {"share":"node","mountId":"vm_B","attachmentId":"vm_B","replicaId":"vnr_1","volumeId":"vol_1","orgId":"o","mountPath":"/shared","subPath":"kids/a","readOnly":true,"generation":1},
	  {"share":"node","attachmentId":"vm_C","replicaId":"vnr_1","volumeId":"vol_1","mountPath":"/"}
	]`)
	ms := volParseMounts(raw)
	if len(ms) != 1 || ms[0].MountID != "vm_A" {
		t.Fatalf("device mounts %+v", ms)
	}
	sh := volParseShares(raw)
	want := volShareAtt{AttachmentID: "vm_B", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/shared", SubPath: "kids/a", ReadOnly: true}
	// The root path is no data mount: refused.
	if len(sh) != 1 || sh[0] != want {
		t.Fatalf("shares %+v", sh)
	}
}

func TestVolShareAuthorizerGivesASandboxOnlyItsOwn(t *testing.T) {
	mnt := volShareTestEnv(t)
	volShareSet("sbx_A", []volShareAtt{{AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/a", SubPath: "kids/a", ReadOnly: true}})
	volShareSet("sbx_B", []volShareAtt{{AttachmentID: "vm_2", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/b"}})
	got, err := volShareAuthorize(volShareSocket("sbx_A"))
	if err != nil || len(got) != 1 {
		t.Fatalf("A: %+v %v", got, err)
	}
	a := got[0]
	if a.ID != "vm_1" || a.Root != filepath.Join(mnt, "vol_1", "mnt") || a.Subdir != "kids/a" || !a.ReadOnly {
		t.Fatalf("A's attachment %+v", a)
	}
	for _, peer := range []string{"", "/elsewhere/sbx_A/vsock.sock_18050", filepath.Join(jailDirFor("sbx_A"), "vsock.sock_18049"), filepath.Join(jailDirFor("sbx_C"), "vsock.sock_18050")} {
		if got, _ := volShareAuthorize(peer); len(got) != 0 {
			t.Fatalf("peer %q got %+v", peer, got)
		}
	}
}

func TestVolShareRegistrySurvivesARestart(t *testing.T) {
	volShareTestEnv(t)
	a := volShareAtt{AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/a"}
	volShareRegister("sbx_A", a)
	volShareRegister("sbx_A", volShareAtt{AttachmentID: "vm_2", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/b"})
	volShareDeregister("sbx_A", "vm_2")
	volSharesMu.Lock()
	volShares = map[string]map[string]volShareAtt{}
	volSharesMu.Unlock()
	volShareLoad()
	if got := volSharesOf("sbx_A"); len(got) != 1 || got[0] != a {
		t.Fatalf("after reload %+v", got)
	}
	// A boot with none clears the sandbox.
	volShareFromBoot("sbx_A", nil)
	volShareLoad()
	if got := volSharesOf("sbx_A"); len(got) != 0 {
		t.Fatalf("after an empty boot %+v", got)
	}
}

func TestVolShareImageWithAnAttachmentNotServedHereColdBoots(t *testing.T) {
	volShareTestEnv(t)
	snap := t.TempDir()
	a := volShareAtt{AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/a"}
	volShareSet("sbx_A", []volShareAtt{a})
	volShareSnapshot("sbx_A", snap)
	if gone := volShareDetachedFromImage("sbx_A", snap); gone != "" {
		t.Fatalf("still served, but %q", gone)
	}
	// Drained to private (the boot no longer lists it), or moved to another replica.
	volShareSet("sbx_A", []volShareAtt{{AttachmentID: "vm_1", ReplicaID: "vnr_2", VolumeID: "vol_1", MountPath: "/a"}})
	if gone := volShareDetachedFromImage("sbx_A", snap); gone != "vm_1" {
		t.Fatalf("moved replica: %q", gone)
	}
	volShareSet("sbx_A", nil)
	if gone := volShareDetachedFromImage("sbx_A", snap); gone != "vm_1" {
		t.Fatalf("detached: %q", gone)
	}
	// An image with no shares never cold-boots for them.
	if gone := volShareDetachedFromImage("sbx_A", t.TempDir()); gone != "" {
		t.Fatalf("no image shares: %q", gone)
	}
}

func TestVolShareAttachAndDetachCommands(t *testing.T) {
	volShareTestEnv(t)
	var mu sync.Mutex
	var calls []volGuestReq
	fail := false
	volShareGuestFn = func(_ context.Context, sid string, r volGuestReq, _ time.Duration) (volGuestResp, error) {
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, r)
		if fail {
			return volGuestResp{OK: false, Error: "mount_failed", Stderr: "nope"}, nil
		}
		return volGuestResp{OK: true}, nil
	}
	vmsMu.Lock()
	oldVMs := vms
	vms = map[string]*vmEntry{"sbx_A": {}}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); vms = oldVMs; vmsMu.Unlock() })

	payload := `{"sandboxId":"sbx_A","attachmentId":"vm_1","replicaId":"vnr_1","volumeId":"vol_1","mountPath":"/shared","subPath":"","readOnly":false}`
	res, err := volCmdShareAttach(context.Background(), json.RawMessage(payload))
	if err != nil || res.(map[string]any)["attachmentId"] != "vm_1" {
		t.Fatalf("attach: %v %v", res, err)
	}
	if len(volSharesOf("sbx_A")) != 1 {
		t.Fatal("not registered")
	}
	if _, err := os.Stat(volShareSocket("sbx_A")); err != nil {
		t.Fatalf("no share socket: %v", err)
	}
	if c := calls[len(calls)-1]; c.Op != "vol_share_mount" || c.AttachmentID != "vm_1" || c.MountPath != "/shared" {
		t.Fatalf("guest call %+v", c)
	}
	if _, err := volCmdShareDetach(context.Background(), json.RawMessage(`{"sandboxId":"sbx_A","attachmentId":"vm_1"}`)); err != nil {
		t.Fatalf("detach: %v", err)
	}
	if c := calls[len(calls)-1]; c.Op != "vol_share_unmount" || c.MountPath != "/shared" {
		t.Fatalf("guest call %+v", c)
	}
	if len(volSharesOf("sbx_A")) != 0 {
		t.Fatal("still registered")
	}
	if _, err := os.Stat(volShareSocket("sbx_A")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("share socket left behind: %v", err)
	}
	// A guest that cannot mount it: the attach fails and nothing stays registered.
	fail = true
	if _, err := volCmdShareAttach(context.Background(), json.RawMessage(payload)); err == nil {
		t.Fatal("attach succeeded with a failing guest")
	}
	if len(volSharesOf("sbx_A")) != 0 {
		t.Fatal("a failed attach stayed registered")
	}
	// A replica that never mounts on this host fails the attach too.
	fail = false
	volShareReplicaReadyFn = func(context.Context, string) error { return errors.New("replica_not_open") }
	if _, err := volCmdShareAttach(context.Background(), json.RawMessage(payload)); err == nil {
		t.Fatal("attach succeeded without its replica")
	}
	// Bad payloads.
	for _, bad := range []string{`{}`, `{"sandboxId":"sbx_A","attachmentId":"vm_1","replicaId":"vnr_1","volumeId":"vol_1","mountPath":"/"}`,
		`{"sandboxId":"sbx_A","attachmentId":"vm_1","replicaId":"vnr_1","volumeId":"../x","mountPath":"/a"}`} {
		if _, err := volCmdShareAttach(context.Background(), json.RawMessage(bad)); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
}

// End to end without a VM: the share.attach handler registers the
// attachment and opens the sandbox's share socket; the stand-in guest
// mounts the real relay (the copy of invm-agent's) dialing that socket as
// Cloud Hypervisor would forward vsock 18050; two sandboxes share one replica
// directory, one through a read-only subdir; a detach ends the session.
func TestVolShareEndToEndThroughTheAttachHandler(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount FUSE")
	}
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Skip("needs /dev/fuse")
	}
	mnt := volShareTestEnv(t)
	root := filepath.Join(mnt, "vol_1", "mnt")
	if err := os.MkdirAll(filepath.Join(root, "kids", "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(root, "kids", "a", "seed"), []byte("seed"), 0o644)

	var mu sync.Mutex
	relays := map[string]*nodefstest.Relay{}
	guestDirs := map[string]string{}
	volShareGuestFn = func(_ context.Context, sid string, r volGuestReq, _ time.Duration) (volGuestResp, error) {
		mu.Lock()
		defer mu.Unlock()
		key := sid + r.MountPath
		switch r.Op {
		case "vol_share_mount":
			if relays[key] != nil {
				return volGuestResp{OK: true}, nil
			}
			// Not t.TempDir: its cleanup would run while the share is still mounted.
			dir, err := os.MkdirTemp("", "share-guest-")
			if err != nil {
				return volGuestResp{}, err
			}
			sock := volShareSocket(sid)
			rl, err := nodefstest.Mount(dir, r.AttachmentID, r.ReadOnly, func(ctx context.Context) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sock)
			})
			if err != nil {
				return volGuestResp{OK: false, Error: "mount_failed", Stderr: err.Error()}, nil
			}
			relays[key], guestDirs[key] = rl, dir
		case "vol_share_unmount":
			if rl := relays[key]; rl != nil {
				rl.Close()
				delete(relays, key)
			}
		}
		return volGuestResp{OK: true}, nil
	}
	t.Cleanup(func() {
		mu.Lock()
		defer mu.Unlock()
		for _, rl := range relays {
			rl.Close()
		}
		for _, d := range guestDirs {
			os.Remove(d)
		}
	})
	vmsMu.Lock()
	oldVMs := vms
	vms = map[string]*vmEntry{"sbx_P": {}, "sbx_C": {}}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); vms = oldVMs; vmsMu.Unlock() })

	attach := func(sid, att, path, sub string, ro bool) string {
		t.Helper()
		p, _ := json.Marshal(map[string]any{"sandboxId": sid, "attachmentId": att, "replicaId": "vnr_1", "volumeId": "vol_1", "mountPath": path, "subPath": sub, "readOnly": ro})
		if _, err := volCmdShareAttach(context.Background(), p); err != nil {
			t.Fatalf("attach %s: %v", att, err)
		}
		mu.Lock()
		defer mu.Unlock()
		return guestDirs[sid+path]
	}
	parent := attach("sbx_P", "vm_parent", "/agents", "", false)
	child := attach("sbx_C", "vm_child", "/out", "kids/a", true)

	// The parent writes through its share; the host replica and the child see it at once.
	if err := os.WriteFile(filepath.Join(parent, "kids", "a", "result"), []byte("42"), 0o644); err != nil {
		t.Fatalf("parent write: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(root, "kids", "a", "result")); err != nil || string(b) != "42" {
		t.Fatalf("host replica: %q %v", b, err)
	}
	if b, err := os.ReadFile(filepath.Join(child, "result")); err != nil || string(b) != "42" {
		t.Fatalf("child read: %q %v", b, err)
	}
	// The child is confined to its read-only subdir.
	if b, err := os.ReadFile(filepath.Join(child, "seed")); err != nil || string(b) != "seed" {
		t.Fatalf("child seed: %q %v", b, err)
	}
	if err := os.WriteFile(filepath.Join(child, "nope"), []byte("x"), 0o644); err == nil {
		t.Fatal("a read-only attachment took a write")
	}
	// A guest naming an attachment that is not its own is refused.
	stray, _ := os.MkdirTemp("", "share-stray-")
	defer os.Remove(stray)
	if rl, err := nodefstest.Mount(stray, "vm_child", false, func(ctx context.Context) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", volShareSocket("sbx_P"))
	}); err == nil {
		rl.Close()
		t.Fatal("the parent's socket served the child's attachment")
	}

	// Detach the child: its session ends, the parent keeps serving.
	if _, err := volCmdShareDetach(context.Background(), json.RawMessage(`{"sandboxId":"sbx_C","attachmentId":"vm_child"}`)); err != nil {
		t.Fatalf("detach: %v", err)
	}
	if n := volShareHub().Sessions(); n != 1 {
		t.Fatalf("%d sessions after the child's detach, want 1", n)
	}
	if err := os.WriteFile(filepath.Join(parent, "after"), []byte("y"), 0o644); err != nil {
		t.Fatalf("parent after detach: %v", err)
	}
	// The replica closing ends whatever still holds its root.
	volShareReleaseRoot("vol_1")
	if n := volShareHub().Sessions(); n != 0 {
		t.Fatalf("%d sessions after the replica's root was released", n)
	}
}
