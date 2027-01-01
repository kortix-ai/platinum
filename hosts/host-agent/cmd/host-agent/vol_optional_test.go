package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// An optional mount (the caller said required: false) never fails its
// sandbox's boot. Prod 2026-11-01: one drive folder that could not be
// prepared failed every create that mounted it. A mount the host cannot open
// or the guest cannot mount is left out, its disk out of the VM and closed,
// and it is reported failed for the control plane to hold and attach later.
// A required mount still refuses the boot, as before.

type stagedDisk struct {
	path string
	mod  func(*vold.VolMount)
}

func optional(m *vold.VolMount) { m.Optional = true }

func stageDisks(sandboxID string, ds ...stagedDisk) {
	disks := make([]volBootDisk, 0, len(ds))
	for i, d := range ds {
		m := vold.VolMount{MountID: "vm_" + d.path[1:], MountPath: d.path, Generation: 1, Commit: vold.CommitRef{CommitID: "vc_1"}}
		if d.mod != nil {
			d.mod(&m)
		}
		disks = append(disks, volBootDisk{Mount: m, Device: vold.Device{Serial: "ptvol" + string(rune('a'+i)), CHID: "d" + string(rune('a'+i))}})
	}
	volBootMu.Lock()
	volBootDisks[sandboxID] = disks
	volBootMu.Unlock()
}

// withDropRecorder records the disks and shares a boot leaves out instead of
// calling Cloud Hypervisor and the daemon.
func withDropRecorder(t *testing.T) *[]string {
	t.Helper()
	var mu sync.Mutex
	dropped := []string{}
	oldDisk, oldShare := volDropBootDiskFn, volDropShareFn
	volDropBootDiskFn = func(sandboxID string, d volBootDisk) {
		volNoteDropped(sandboxID, d.Mount.MountID)
		mu.Lock()
		dropped = append(dropped, d.Mount.MountID)
		mu.Unlock()
	}
	volDropShareFn = func(_ string, a volShareAtt) {
		mu.Lock()
		dropped = append(dropped, a.AttachmentID)
		mu.Unlock()
	}
	t.Cleanup(func() { volDropBootDiskFn, volDropShareFn = oldDisk, oldShare })
	return &dropped
}

func TestVolAfterBootGoesOnWithoutAFailedOptionalMount(t *testing.T) {
	ebadmsg := errors.New("guest vol_mount: mount_failed mount /dev/vdb on /drives/company: bad message")

	t.Run("the box boots, the optional mount is out of the VM and reported failed", func(t *testing.T) {
		g := withFakeBootGuest(t, map[string][]error{"/drives": {ebadmsg, ebadmsg, ebadmsg}})
		dropped := withDropRecorder(t)
		stageDisks("sbx_opt_a", stagedDisk{"/drives", optional}, stagedDisk{"/data", nil})
		if refused := volAfterBoot(context.Background(), "sbx_opt_a", volBootFailCreate); refused != nil {
			t.Fatalf("refused = %+v, want the boot to go on", refused)
		}
		if r := g.reports["vm_drives"]; r.State != "failed" || r.Code != volOptionalGuestFailed || r.Generation != 1 {
			t.Fatalf("optional report = %+v, want failed %s", r, volOptionalGuestFailed)
		}
		if r := g.reports["vm_data"]; r.State != "mounted" || r.Serial == "" {
			t.Fatalf("required report = %+v, want mounted", r)
		}
		if len(*dropped) != 1 || (*dropped)[0] != "vm_drives" {
			t.Fatalf("dropped = %v, want [vm_drives]", *dropped)
		}
		if !volWasDropped("sbx_opt_a", "vm_drives") || volWasDropped("sbx_opt_a", "vm_data") {
			t.Fatal("the pull after the boot must skip exactly the dropped mount")
		}
	})

	t.Run("the guest's own code is kept", func(t *testing.T) {
		inUse := &vold.CodedError{Code: "mount_path_in_use", Msg: "/tmp is already a mount point (tmpfs)"}
		g := withFakeBootGuest(t, map[string][]error{"/tmp": {inUse}})
		withDropRecorder(t)
		stageDisks("sbx_opt_b", stagedDisk{"/tmp", optional})
		if refused := volAfterBoot(context.Background(), "sbx_opt_b", volBootFailStart); refused != nil {
			t.Fatalf("refused = %+v", refused)
		}
		if r := g.reports["vm_tmp"]; r.State != "failed" || r.Code != "mount_path_in_use" {
			t.Fatalf("report = %+v, want failed mount_path_in_use", r)
		}
	})

	t.Run("a required mount that fails still refuses the boot, optional ones with it", func(t *testing.T) {
		g := withFakeBootGuest(t, map[string][]error{"/drives": {ebadmsg, ebadmsg, ebadmsg}, "/data": {ebadmsg, ebadmsg, ebadmsg}})
		dropped := withDropRecorder(t)
		stageDisks("sbx_opt_c", stagedDisk{"/drives", optional}, stagedDisk{"/data", nil})
		refused := volAfterBoot(context.Background(), "sbx_opt_c", volBootFailCreate)
		if refused == nil || !refused.mountFailed {
			t.Fatalf("refused = %+v, want the required mount to fail the boot", refused)
		}
		refused.closeDisks(nil)
		for _, id := range []string{"vm_drives", "vm_data"} {
			if r := g.reports[id]; r.State != "failed" {
				t.Fatalf("report %s = %+v, want failed", id, r)
			}
		}
		// The refused boot's caller closes every disk once the VM is down.
		if len(*dropped) != 0 || len(refused.disks) != 2 {
			t.Fatalf("dropped = %v, refused disks = %d: a refused boot closes its disks itself", *dropped, len(refused.disks))
		}
	})

	t.Run("optional on a root disk, an exclusive mount or an unflushed reopen keeps the boot strict", func(t *testing.T) {
		for name, mod := range map[string]func(*vold.VolMount){
			"exclusive": func(m *vold.VolMount) { m.Optional, m.Exclusive = true, true },
			"reopen":    func(m *vold.VolMount) { m.Optional, m.Reopen = true, true },
		} {
			withFakeBootGuest(t, map[string][]error{"/w": {ebadmsg, ebadmsg, ebadmsg}})
			withDropRecorder(t)
			stageDisks("sbx_opt_d", stagedDisk{"/w", mod})
			if refused := volAfterBoot(context.Background(), "sbx_opt_d", volBootFailCreate); refused == nil {
				t.Fatalf("%s: the boot went on without a mount it must not lose", name)
			}
		}
		if volOptional(vold.VolMount{Optional: true, Root: true}) {
			t.Fatal("a root disk is never optional")
		}
	})

	t.Run("a guest with no volume verbs and only optional mounts boots without them", func(t *testing.T) {
		g := withFakeBootGuest(t, nil)
		volGuestSupportFn = func(context.Context, string, bool) (bool, []string, error) { return false, []string{"exec1"}, nil }
		dropped := withDropRecorder(t)
		stageDisks("sbx_opt_e", stagedDisk{"/drives", optional})
		if refused := volAfterBoot(context.Background(), "sbx_opt_e", volBootFailCreate); refused != nil {
			t.Fatalf("refused = %+v, want the boot to go on", refused)
		}
		if r := g.reports["vm_drives"]; r.State != "failed" || r.Code != volTemplateLacksSupport {
			t.Fatalf("report = %+v, want failed %s", r, volTemplateLacksSupport)
		}
		if len(*dropped) != 1 {
			t.Fatalf("dropped = %v", *dropped)
		}
		// With a required mount beside it, the boot is refused as before.
		g = withFakeBootGuest(t, nil)
		volGuestSupportFn = func(context.Context, string, bool) (bool, []string, error) { return false, []string{"exec1"}, nil }
		stageDisks("sbx_opt_f", stagedDisk{"/drives", optional}, stagedDisk{"/data", nil})
		refused := volAfterBoot(context.Background(), "sbx_opt_f", volBootFailCreate)
		if refused == nil {
			t.Fatal("a required mount on a guest with no volume verbs must refuse the boot")
		}
		if len(g.reports) != 0 {
			t.Fatalf("reported %v while its VM is up: the next sandbox gets the volumes", g.reports)
		}
		refused.closeDisks(nil)
		if g.reports["vm_drives"].State != "failed" || g.reports["vm_data"].State != "failed" {
			t.Fatalf("reports = %+v, want both failed", g.reports)
		}
	})
}

// fakeVold answers Open: a mount whose id is in fail answers 503, every other
// opens with a device.
func fakeVold(t *testing.T, fail map[string]bool) {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/v1/open" {
			_, _ = w.Write([]byte(`{}`))
			return
		}
		var spec vold.MountSpec
		_ = json.NewDecoder(r.Body).Decode(&spec)
		if fail[spec.MountID] {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"s3: GET block: timeout awaiting response headers"}`))
			return
		}
		var mi vold.MountInfo
		mi.MountID, mi.Generation = spec.MountID, spec.Generation
		mi.Device = vold.Device{NodePath: "/dev/null", Serial: "ptvol" + spec.MountID, CHID: "ch-" + spec.MountID}
		_ = json.NewEncoder(w).Encode(mi)
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	setVoldClient(t, vold.NewClient(sock))
}

func setVoldClient(t *testing.T, c *vold.Client) {
	t.Helper()
	volClientMu.Lock()
	prev := volClientV
	volClientV = c
	volClientMu.Unlock()
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prev
		volClientMu.Unlock()
	})
}

func TestVolPrepareBootLeavesOutAnOptionalMountItCannotOpen(t *testing.T) {
	g := withFakeBootGuest(t, nil)
	fakeVold(t, map[string]bool{"vm_drives": true, "vm_strict": true})
	const sbx = "sbx_opt_prep"

	err := volPrepareBoot(context.Background(), sbx, []vold.VolMount{
		{MountID: "vm_drives", MountPath: "/drives", Generation: 2, Optional: true},
		{MountID: "vm_data", MountPath: "/data", Generation: 1},
	})
	if err != nil {
		t.Fatalf("volPrepareBoot = %v, want the boot to go on", err)
	}
	volBootMu.Lock()
	disks := volBootDisks[sbx]
	delete(volBootDisks, sbx)
	volBootMu.Unlock()
	if len(disks) != 1 || disks[0].Mount.MountID != "vm_data" {
		t.Fatalf("boot disks = %+v, want only vm_data", disks)
	}
	if r := g.reports["vm_drives"]; r.State != "failed" || r.Code != volOptionalOpenFailed || r.Generation != 2 {
		t.Fatalf("report = %+v, want failed %s", r, volOptionalOpenFailed)
	}
	if !volWasDropped(sbx, "vm_drives") {
		t.Fatal("the dropped mount must be skipped by the pull after the boot")
	}

	// A required mount that cannot be opened fails the boot, as before.
	if err := volPrepareBoot(context.Background(), sbx, []vold.VolMount{{MountID: "vm_strict", MountPath: "/s", Generation: 1}}); err == nil {
		t.Fatal("a required mount that cannot be opened must fail the boot")
	}
}

func TestVolPrepareBootWithoutTheDaemon(t *testing.T) {
	g := withFakeBootGuest(t, nil)
	setVoldClient(t, nil)
	if err := volPrepareBoot(context.Background(), "sbx_opt_nod", []vold.VolMount{{MountID: "vm_a", MountPath: "/a", Generation: 1, Optional: true}}); err != nil {
		t.Fatalf("only optional mounts and no daemon: %v, want the boot to go on", err)
	}
	if r := g.reports["vm_a"]; r.State != "failed" || r.Code != volOptionalNoDaemon {
		t.Fatalf("report = %+v", r)
	}
	err := volPrepareBoot(context.Background(), "sbx_opt_nod", []vold.VolMount{
		{MountID: "vm_a", MountPath: "/a", Generation: 1, Optional: true}, {MountID: "vm_b", MountPath: "/b", Generation: 1},
	})
	if !errors.Is(err, errVolUnavailable) {
		t.Fatalf("a required mount and no daemon: %v, want errVolUnavailable", err)
	}
}

func TestIsOptionalVolumeAttach(t *testing.T) {
	for _, c := range []struct {
		op, payload string
		want        bool
	}{
		{"volume.mount", `{"sandboxId":"s","mount":{"mountId":"vm_a","optional":true}}`, true},
		{"volume.mount", `{"sandboxId":"s","mount":{"mountId":"vm_a"}}`, false},
		{"volume.share.attach", `{"attachmentId":"vm_a","optional":true}`, true},
		{"volume.share.attach", `{"attachmentId":"vm_a"}`, false},
		{"volume.pull", `{"mountId":"vm_a","optional":true}`, false},
		{"volume.mount", `not json`, false},
	} {
		if got := isOptionalVolumeAttach(c.op, json.RawMessage(c.payload)); got != c.want {
			t.Errorf("isOptionalVolumeAttach(%s, %s) = %v, want %v", c.op, c.payload, got, c.want)
		}
	}
}
