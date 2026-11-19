package main

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefstest"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// volShareTestDaemon stands in for the volume daemon's share server: a real
// vold.Shares behind the real RPC on a unix socket. It outlives whatever the
// test does to this agent's state, as the daemon outlives an agent restart.
type volShareTestDaemon struct {
	shares *vold.Shares
	sock   string
	srv    *http.Server
}

func startVolShareTestDaemon(t *testing.T) *volShareTestDaemon {
	t.Helper()
	// Not t.TempDir: a unix socket path must stay under 108 bytes.
	dir, err := os.MkdirTemp("", "vs")
	if err != nil {
		t.Fatal(err)
	}
	d := &volShareTestDaemon{shares: vold.NewShares(nodefs.Config{}), sock: filepath.Join(dir, "vold.sock")}
	ln, err := net.Listen("unix", d.sock)
	if err != nil {
		t.Fatal(err)
	}
	d.srv = &http.Server{Handler: d.shares}
	go d.srv.Serve(ln)
	t.Cleanup(func() {
		d.srv.Close()
		d.shares.Close()
		os.RemoveAll(dir)
	})
	return d
}

func (d *volShareTestDaemon) status(t *testing.T) vold.ShareStatus {
	t.Helper()
	st, err := vold.NewClient(d.sock).ShareStatus(context.Background())
	if err != nil {
		t.Fatalf("share status: %v", err)
	}
	return st
}

// volShareTestEnv gives a test its own data root, replica mount root, share
// registry and share daemon, and puts the seams back afterwards.
func volShareTestEnv(t *testing.T) (mntRoot string) {
	mntRoot, _ = volShareTestEnvDaemon(t)
	return mntRoot
}

func volShareTestEnvDaemon(t *testing.T) (mntRoot string, d *volShareTestDaemon) {
	t.Helper()
	oldRoot := dataRoot
	dataRoot = t.TempDir()
	mntRoot = t.TempDir()
	t.Setenv("PT_VOL_REPLICA_MNT_ROOT", mntRoot)
	oldGuest, oldReady, oldReport, oldSettle := volShareGuestFn, volShareReplicaReadyFn, volReportFn, volShareRemountSettle
	volSharesMu.Lock()
	volShares = map[string]map[string]volShareAtt{}
	volShareListening = map[string]bool{}
	volSharesMu.Unlock()
	volClientMu.Lock()
	oldClient := volClientV
	volClientMu.Unlock()
	wasLoaded := volShareLoaded.Swap(true)
	d = startVolShareTestDaemon(t)
	volClientMu.Lock()
	volClientV = vold.NewClient(d.sock)
	volClientMu.Unlock()
	t.Cleanup(func() {
		// Background remounts call the hooks restored below: let them finish.
		volShareRemounts.Wait()
		volSharesMu.Lock()
		volShares = map[string]map[string]volShareAtt{}
		volShareListening = map[string]bool{}
		volSharesMu.Unlock()
		volClientMu.Lock()
		volClientV = oldClient
		volClientMu.Unlock()
		volShareLoaded.Store(wasLoaded)
		dataRoot = oldRoot
		volShareGuestFn, volShareReplicaReadyFn, volReportFn, volShareRemountSettle = oldGuest, oldReady, oldReport, oldSettle
	})
	volShareReplicaReadyFn = func(context.Context, string) error { return nil }
	return mntRoot, d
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

func TestVolShareGrantsGiveASandboxOnlyItsOwn(t *testing.T) {
	mnt := volShareTestEnv(t)
	volShareSet("sbx_A", []volShareAtt{{AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/a", SubPath: "kids/a", ReadOnly: true}})
	volShareSet("sbx_B", []volShareAtt{{AttachmentID: "vm_2", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/b"}})
	grants := volShareGrants()
	if len(grants) != 2 {
		t.Fatalf("grants %+v", grants)
	}
	got := grants[volShareSocket("sbx_A")]
	if len(got) != 1 {
		t.Fatalf("A: %+v", got)
	}
	a := got[0]
	if a.ID != "vm_1" || a.Root != filepath.Join(mnt, "vol_1", "mnt") || a.Subdir != "kids/a" || !a.ReadOnly {
		t.Fatalf("A's grant %+v", a)
	}
	if b := grants[volShareSocket("sbx_B")]; len(b) != 1 || b[0].ID != "vm_2" {
		t.Fatalf("B: %+v", b)
	}
	if st := volShareTestStatus(t); st.Peers != 2 {
		t.Fatalf("the daemon holds grants for %d sockets, want 2", st.Peers)
	}
}

func volShareTestStatus(t *testing.T) vold.ShareStatus {
	t.Helper()
	st, err := volClient().ShareStatus(context.Background())
	if err != nil {
		t.Fatalf("share status: %v", err)
	}
	return st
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
	if volShareMovedInImage("sbx_A", snap) {
		t.Fatal("served from the same replica, but reads as moved")
	}
	// Served differently: another path, another subdir, read-only, another volume.
	for name, b := range map[string]volShareAtt{
		"path":     {AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/b"},
		"subdir":   {AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/a", SubPath: "kids"},
		"readonly": {AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/a", ReadOnly: true},
		"volume":   {AttachmentID: "vm_1", ReplicaID: "vnr_2", VolumeID: "vol_2", MountPath: "/a"},
	} {
		volShareSet("sbx_A", []volShareAtt{b})
		if gone := volShareDetachedFromImage("sbx_A", snap); gone != "vm_1" {
			t.Fatalf("%s changed: %q", name, gone)
		}
		if volShareMovedInImage("sbx_A", snap) {
			t.Fatalf("%s changed, but reads as moved", name)
		}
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

// P7: an attachment moved to another replica of the same volume (a
// cross-host move rehomed it onto this host's replica) is still served, so
// the memory image resumes, and it reads as moved, so its relay is mounted
// again at once.
func TestVolShareImageMovedToAnotherReplicaResumes(t *testing.T) {
	volShareTestEnv(t)
	snap := t.TempDir()
	volShareSet("sbx_A", []volShareAtt{{AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/a", SubPath: "kids/a"}})
	volShareSnapshot("sbx_A", snap)
	volShareSet("sbx_A", []volShareAtt{{AttachmentID: "vm_1", ReplicaID: "vnr_2", VolumeID: "vol_1", MountPath: "/a", SubPath: "kids/a"}})
	if gone := volShareDetachedFromImage("sbx_A", snap); gone != "" {
		t.Fatalf("moved replica cold-boots: %q", gone)
	}
	if !volShareMovedInImage("sbx_A", snap) {
		t.Fatal("moved replica does not read as moved")
	}
}

// The image's share record travels in the S3 sidecar, so the host that
// resumes a memory image elsewhere reads the same record.
func TestVolShareRecordTravelsInTheSidecar(t *testing.T) {
	volShareTestEnv(t)
	src := t.TempDir()
	volShareSet("sbx_A", []volShareAtt{{AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/a"}})
	volShareSnapshot("sbx_A", src)
	rec, err := os.ReadFile(filepath.Join(src, volShareSnapFile))
	if err != nil {
		t.Fatal(err)
	}
	entries := []struct {
		name     string
		typeflag byte
		body     string
	}{
		{"config.json", tar.TypeReg, `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576}}`},
		{"state.json", tar.TypeReg, `{"device_manager":{"id":"fixture"}}`},
		{"stop-meta.json", tar.TypeReg, `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/var/platinum/data/vms/sbx/rootfs.ext4"}`},
		{volShareSnapFile, tar.TypeReg, string(rec)},
	}
	dst := t.TempDir()
	if err := untarBytesInto(tarBody(t, entries), dst); err != nil {
		t.Fatalf("sidecar with the share record rejected: %v", err)
	}
	got := volShareImage(dst)
	if len(got) != 1 || got[0].ReplicaID != "vnr_1" || got[0].MountPath != "/a" {
		t.Fatalf("share record after the sidecar: %+v", got)
	}
	found := false
	for _, n := range optionalSidecarFileNames {
		found = found || n == volShareSnapFile
	}
	if !found {
		t.Fatal("vol-shares.json is not packed into the sidecar")
	}
}

// A moved image's shares are mounted again within volShareMovedRemounts,
// not after the 3 s settle of a same-host resume.
func TestVolShareMovedImageRemountsPromptly(t *testing.T) {
	volShareTestEnv(t)
	snap := t.TempDir()
	volShareSet("sbx_A", []volShareAtt{{AttachmentID: "vm_1", ReplicaID: "vnr_1", VolumeID: "vol_1", MountPath: "/a"}})
	volShareSnapshot("sbx_A", snap)
	volShareSet("sbx_A", []volShareAtt{{AttachmentID: "vm_1", ReplicaID: "vnr_2", VolumeID: "vol_1", MountPath: "/a"}})
	oldSched, oldSettle := volShareMovedRemounts, volShareRemountSettle
	volShareMovedRemounts = []time.Duration{10 * time.Millisecond, 10 * time.Millisecond}
	volShareRemountSettle = time.Hour
	t.Cleanup(func() { volShareMovedRemounts, volShareRemountSettle = oldSched, oldSettle })
	var mu sync.Mutex
	var mounts []time.Time
	volShareGuestFn = func(_ context.Context, _ string, r volGuestReq, _ time.Duration) (volGuestResp, error) {
		if r.Op == "vol_share_mount" {
			mu.Lock()
			mounts = append(mounts, time.Now())
			mu.Unlock()
		}
		return volGuestResp{OK: true}, nil
	}
	volReportFn = func(context.Context, string, vold.MountReport) error { return nil }
	t0 := time.Now()
	volAfterRestore("sbx_A", snap, false)
	deadline := time.Now().Add(2 * time.Second)
	for {
		mu.Lock()
		n := len(mounts)
		mu.Unlock()
		if n >= 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("moved image: %d remounts within 2 s", n)
		}
		time.Sleep(5 * time.Millisecond)
	}
	mu.Lock()
	first := mounts[0].Sub(t0)
	mu.Unlock()
	if first > time.Second {
		t.Fatalf("first remount after %v", first)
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
	if err := volShareRawWrite(filepath.Join(parent, "kids", "a", "result"), "42"); err != nil {
		t.Fatalf("parent write: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(root, "kids", "a", "result")); err != nil || string(b) != "42" {
		t.Fatalf("host replica: %q %v", b, err)
	}
	if b, err := volShareRawRead(filepath.Join(child, "result")); err != nil || b != "42" {
		t.Fatalf("child read: %q %v", b, err)
	}
	// The child is confined to its read-only subdir.
	if b, err := volShareRawRead(filepath.Join(child, "seed")); err != nil || b != "seed" {
		t.Fatalf("child seed: %q %v", b, err)
	}
	if err := volShareRawWrite(filepath.Join(child, "nope"), "x"); err == nil {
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
	if n := volShareTestStatus(t).Sessions; n != 1 {
		t.Fatalf("%d sessions after the child's detach, want 1", n)
	}
	if err := volShareRawWrite(filepath.Join(parent, "after"), "y"); err != nil {
		t.Fatalf("parent after detach: %v", err)
	}
	// The replica closing ends whatever still holds its root.
	volShareReleaseRoot("vol_1")
	if n := volShareTestStatus(t).Sessions; n != 0 {
		t.Fatalf("%d sessions after the replica's root was released", n)
	}
}

// volShareTestGuest stands in for a guest's invm-agent: vol_share_mount
// mounts the real relay dialing the sandbox's share socket, keeps a relay
// that is still alive (as invm-agent does) and replaces one that aborted.
type volShareTestGuest struct {
	t   *testing.T
	sid string

	mu       sync.Mutex
	relay    *nodefstest.Relay
	dir      string
	conn     *os.File // a dup of the relay's current connection's fd
	mounts   int
	replaced int
	old      []*nodefstest.Relay
	dirs     []string
}

func newVolShareTestGuest(t *testing.T, sid string) *volShareTestGuest {
	g := &volShareTestGuest{t: t, sid: sid}
	volShareGuestFn = func(_ context.Context, sandboxID string, r volGuestReq, _ time.Duration) (volGuestResp, error) {
		if sandboxID != sid {
			return volGuestResp{OK: false, Error: "unknown sandbox"}, nil
		}
		return g.verb(r), nil
	}
	t.Cleanup(func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		for _, rl := range append(g.old, g.relay) {
			if rl != nil {
				rl.Close()
			}
		}
		for _, d := range g.dirs {
			os.Remove(d)
		}
		if g.conn != nil {
			g.conn.Close()
		}
	})
	return g
}

func (g *volShareTestGuest) dial(ctx context.Context) (net.Conn, error) {
	var d net.Dialer
	c, err := d.DialContext(ctx, "unix", volShareSocket(g.sid))
	if err == nil {
		// The relay moves the connection to an fd of its own (and closes
		// this one): keep a dup, through which the test can cut the socket.
		if f, ferr := c.(*net.UnixConn).File(); ferr == nil {
			g.mu.Lock()
			if g.conn != nil {
				g.conn.Close()
			}
			g.conn = f
			g.mu.Unlock()
		}
	}
	return c, err
}

func (g *volShareTestGuest) verb(r volGuestReq) volGuestResp {
	g.mu.Lock()
	defer g.mu.Unlock()
	if r.Op != "vol_share_mount" {
		return volGuestResp{OK: true}
	}
	g.mounts++
	if g.relay != nil {
		select {
		case <-g.relay.Done():
			g.replaced++
			g.old = append(g.old, g.relay)
			g.relay = nil
		default:
			return volGuestResp{OK: true} // alive: nothing to do
		}
	}
	// Not t.TempDir: its cleanup would run while the share is still mounted.
	dir, err := os.MkdirTemp("", "share-guest-")
	if err != nil {
		return volGuestResp{OK: false, Error: "mount_failed", Stderr: err.Error()}
	}
	g.dirs = append(g.dirs, dir)
	g.mu.Unlock()
	rl, err := nodefstest.Mount(dir, r.AttachmentID, r.ReadOnly, g.dial)
	g.mu.Lock()
	if err != nil {
		return volGuestResp{OK: false, Error: "mount_failed", Stderr: err.Error()}
	}
	g.relay, g.dir = rl, dir
	return volGuestResp{OK: true}
}

func (g *volShareTestGuest) current() (*nodefstest.Relay, string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.relay, g.dir
}

// volShareTestWriter appends numbered lines to one file it keeps open on a
// share, as a guest process would, until stopped. It uses raw syscalls: Go's
// os.File on a FUSE file served by this same process can deadlock (nodefs
// doc, P0 "test-only self-deadlock").
type volShareTestWriter struct {
	n    atomic.Int64
	err  atomic.Pointer[error]
	stop chan struct{}
	done chan struct{}
}

func startVolShareTestWriter(t *testing.T, path string) *volShareTestWriter {
	t.Helper()
	fd, err := unix.Open(path, unix.O_WRONLY|unix.O_CREAT|unix.O_APPEND|unix.O_CLOEXEC, 0o644)
	if err != nil {
		t.Fatalf("open %s on the share: %v", path, err)
	}
	w := &volShareTestWriter{stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		defer close(w.done)
		defer unix.Close(fd)
		for i := 0; ; i++ {
			select {
			case <-w.stop:
				if err := unix.Fsync(fd); err != nil {
					w.err.Store(&err)
				}
				return
			default:
			}
			line := []byte(strconv.Itoa(i) + "\n")
			n, err := unix.Write(fd, line)
			if err == nil && n != len(line) {
				err = fmt.Errorf("short write %d of %d", n, len(line))
			}
			if err != nil {
				err = fmt.Errorf("write %d: %w", i, err)
				w.err.Store(&err)
				return
			}
			w.n.Add(1)
			time.Sleep(500 * time.Microsecond)
		}
	}()
	return w
}

func (w *volShareTestWriter) waitFor(t *testing.T, n int64) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for w.n.Load() < n {
		if e := w.err.Load(); e != nil {
			t.Fatalf("writer failed after %d lines: %v", w.n.Load(), *e)
		}
		if time.Now().After(deadline) {
			t.Fatalf("writer stuck at %d lines, want %d", w.n.Load(), n)
		}
		time.Sleep(time.Millisecond)
	}
}

// finish stops the writer and checks the host file holds 0..n-1, one line
// each, in order: nothing lost, nothing written twice.
func (w *volShareTestWriter) finish(t *testing.T, hostPath string) {
	t.Helper()
	close(w.stop)
	<-w.done
	if e := w.err.Load(); e != nil {
		t.Fatalf("the guest writer saw an error: %v", *e)
	}
	b, err := os.ReadFile(hostPath)
	if err != nil {
		t.Fatal(err)
	}
	var want bytes.Buffer
	for i := int64(0); i < w.n.Load(); i++ {
		want.WriteString(strconv.FormatInt(i, 10) + "\n")
	}
	if !bytes.Equal(b, want.Bytes()) {
		lines := bytes.Split(bytes.TrimSuffix(b, []byte("\n")), []byte("\n"))
		for i, l := range lines {
			if string(l) != strconv.Itoa(i) {
				t.Fatalf("host file line %d is %q (of %d lines, %d written): a gap or a duplicate", i, l, len(lines), w.n.Load())
			}
		}
		t.Fatalf("host file has %d lines, the writer wrote %d", len(lines), w.n.Load())
	}
}

func volShareNeedsFUSE(t *testing.T) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount FUSE")
	}
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Skip("needs /dev/fuse")
	}
}

// volShareTestAgentRestart throws away everything a host-agent process holds
// in memory about node shares (its registry, the sockets it asked for, its
// daemon client), then starts the way a new agent does: a fresh client, the
// registry from vol-shares.json, volShareStartup. During the gap it runs
// during (the agent is down).
func volShareTestAgentRestart(t *testing.T, sock string, during func()) {
	t.Helper()
	volClientMu.Lock()
	volClientV = nil
	volClientMu.Unlock()
	volShareLoaded.Store(false)
	volSharesMu.Lock()
	volShares = map[string]map[string]volShareAtt{}
	volShareListening = map[string]bool{}
	volSharesMu.Unlock()
	if during != nil {
		during()
	}
	volClientMu.Lock()
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	volShareStartup()
}

// A host-agent restart with a guest process writing through a node share:
// the share is served by the volume daemon, which the restart leaves
// running, so the writer's open file, its session and its connection carry
// on. While no agent runs the guest's connection also drops once (a vsock
// blip): the relay redials the daemon's socket and resumes its session,
// authorized by the grants the daemon kept. The new agent's remount finds
// the relay alive and leaves it. Every line the writer wrote is on the host,
// once, in order, and no write failed.
func TestVolShareWriterSurvivesAnAgentRestart(t *testing.T) {
	volShareNeedsFUSE(t)
	mnt, d := volShareTestEnvDaemon(t)
	root := filepath.Join(mnt, "vol_1", "mnt")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	volShareRemountSettle = 20 * time.Millisecond
	reported := make(chan string, 8)
	volReportFn = func(_ context.Context, mountID string, r vold.MountReport) error {
		if r.State == "mounted" {
			reported <- mountID
		}
		return nil
	}
	vmsMu.Lock()
	oldVMs := vms
	vms = map[string]*vmEntry{"sbx_W": {}}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); vms = oldVMs; vmsMu.Unlock() })
	g := newVolShareTestGuest(t, "sbx_W")

	p, _ := json.Marshal(map[string]any{"sandboxId": "sbx_W", "attachmentId": "vm_w", "replicaId": "vnr_1", "volumeId": "vol_1", "mountPath": "/shared"})
	if _, err := volCmdShareAttach(context.Background(), p); err != nil {
		t.Fatalf("attach: %v", err)
	}
	relay, dir := g.current()
	w := startVolShareTestWriter(t, filepath.Join(dir, "log"))
	w.waitFor(t, 200)

	volShareTestAgentRestart(t, d.sock, func() {
		at := w.n.Load()
		w.waitFor(t, at+100) // the guest keeps writing with no agent at all
		// shutdown(2) acts on the socket under every fd, the relay's too.
		g.mu.Lock()
		unix.Shutdown(int(g.conn.Fd()), unix.SHUT_RDWR)
		g.mu.Unlock()
		deadline := time.Now().Add(5 * time.Second)
		for relay.Reconnects() == 0 {
			if time.Now().After(deadline) {
				t.Fatalf("the relay never reconnected (stopped: %v; daemon %+v)", relay.Err(), d.status(t))
			}
			time.Sleep(time.Millisecond)
		}
		w.waitFor(t, w.n.Load()+100)
	})
	select {
	case id := <-reported:
		if id != "vm_w" {
			t.Fatalf("reported %q", id)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the new agent never reported the share mounted")
	}
	w.waitFor(t, w.n.Load()+200)

	select {
	case <-relay.Done():
		t.Fatalf("the relay stopped: %v", relay.Err())
	default:
	}
	w.finish(t, filepath.Join(root, "log"))
	g.mu.Lock()
	mounts, replaced := g.mounts, g.replaced
	g.mu.Unlock()
	if mounts != 2 || replaced != 0 {
		t.Fatalf("guest mounts %d (want the attach and the new agent's remount), replaced %d (want 0)", mounts, replaced)
	}
	// One reconnect, and it resumed: a refused resume would have stopped the
	// relay, and a new session would show as a second one in the daemon.
	if n := relay.Reconnects(); n != 1 {
		t.Fatalf("%d reconnects, want 1", n)
	}
	st := d.status(t)
	if st.Sessions != 1 || len(st.Listening) != 1 || st.Listening[0] != volShareSocket("sbx_W") {
		t.Fatalf("daemon after the restart: %+v", st)
	}
	t.Logf("%d lines through the restart and 1 resumed reconnect", w.n.Load())
}

// A new volume daemon (a build handoff or a crash) holds no session: the
// agent gives it the registry again (volShareResync) and the guest, whose
// relay was refused, is mounted again and works.
func TestVolShareNewDaemonGetsTheRegistryAndRemounts(t *testing.T) {
	volShareNeedsFUSE(t)
	mnt, d := volShareTestEnvDaemon(t)
	root := filepath.Join(mnt, "vol_1", "mnt")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	volShareRemountSettle = 20 * time.Millisecond
	reported := make(chan string, 8)
	volReportFn = func(_ context.Context, mountID string, r vold.MountReport) error {
		reported <- mountID
		return nil
	}
	vmsMu.Lock()
	oldVMs := vms
	vms = map[string]*vmEntry{"sbx_N": {}}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); vms = oldVMs; vmsMu.Unlock() })
	g := newVolShareTestGuest(t, "sbx_N")
	p, _ := json.Marshal(map[string]any{"sandboxId": "sbx_N", "attachmentId": "vm_n", "replicaId": "vnr_1", "volumeId": "vol_1", "mountPath": "/shared"})
	if _, err := volCmdShareAttach(context.Background(), p); err != nil {
		t.Fatalf("attach: %v", err)
	}
	old, _ := g.current()

	// The old daemon goes, and its sessions with it.
	d.srv.Close()
	d.shares.Close()
	select {
	case <-old.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("the old relay outlived its daemon")
	}
	nd := startVolShareTestDaemon(t)
	volClientMu.Lock()
	volClientV = vold.NewClient(nd.sock)
	volClientMu.Unlock()
	volShareResync()
	select {
	case <-reported:
	case <-time.After(10 * time.Second):
		t.Fatal("never remounted")
	}
	rl, dir := g.current()
	if rl == old || rl == nil {
		t.Fatal("the aborted relay was not replaced")
	}
	if err := volShareRawWrite(filepath.Join(dir, "after"), "ok"); err != nil {
		t.Fatalf("write through the new mount: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(root, "after")); err != nil || string(b) != "ok" {
		t.Fatalf("host replica: %q %v", b, err)
	}
	if st := nd.status(t); st.Sessions != 1 || st.Peers != 1 {
		t.Fatalf("new daemon: %+v", st)
	}
}

// volShareRawWrite and volShareRawRead touch a file on a share mount with raw
// syscalls. Never os.Open a file on a mount this process serves: os.Open
// registers the fd with the netpoller, which makes the kernel send a FUSE
// POLL from runtime code that cannot be preempted. A GC stop-the-world then
// waits on that thread, and the server goroutine that would answer the POLL
// never runs (nodefs doc, P0 "test-only self-deadlock"). On the runner this
// hung the end-to-end test under -race and left its mounts behind.
func volShareRawWrite(path, data string) error {
	fd, err := unix.Open(path, unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC|unix.O_CLOEXEC, 0o644)
	if err != nil {
		return err
	}
	_, werr := unix.Write(fd, []byte(data))
	if cerr := unix.Close(fd); werr == nil {
		werr = cerr
	}
	return werr
}

func volShareRawRead(path string) (string, error) {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return "", err
	}
	defer unix.Close(fd)
	var out []byte
	buf := make([]byte, 64<<10)
	for {
		n, err := unix.Read(fd, buf)
		if err != nil {
			return "", err
		}
		if n == 0 {
			return string(out), nil
		}
		out = append(out, buf[:n]...)
	}
}
