package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// resumeVold opens every mount but those in fail (a generic error), and
// records each close with whether it discarded. Closes answer flushed only
// for the mounts in clean.
type resumeVold struct {
	mu     sync.Mutex
	opens  []string
	closes map[string]bool // mount -> discard
}

func newResumeVold(t *testing.T, fail, clean map[string]bool) *resumeVold {
	t.Helper()
	v := &resumeVold{closes: map[string]bool{}}
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := strings.TrimPrefix(r.URL.Path, "/v1/")
		switch {
		case p == "open":
			var spec vold.MountSpec
			_ = json.NewDecoder(r.Body).Decode(&spec)
			v.mu.Lock()
			v.opens = append(v.opens, spec.MountID)
			v.mu.Unlock()
			if fail[spec.MountID] {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"open overlay: input/output error","code":"commit_failed","retryable":true}`))
				return
			}
			var mi vold.MountInfo
			mi.MountID, mi.Generation = spec.MountID, spec.Generation
			mi.Device = vold.Device{NodePath: "/dev/null", Serial: "ptvol" + spec.MountID, CHID: "ch-" + spec.MountID}
			_ = json.NewEncoder(w).Encode(mi)
		case strings.HasSuffix(p, "/close"):
			id := strings.TrimSuffix(strings.TrimPrefix(p, "mounts/"), "/close")
			var req struct {
				Discard bool `json:"discard"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			v.mu.Lock()
			v.closes[id] = req.Discard
			v.mu.Unlock()
			_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: clean[id]})
		case p == "mounts":
			_, _ = w.Write([]byte(`[]`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	setVoldClient(t, vold.NewClient(sock))
	return v
}

// A memory resume whose volume daemon is not up waits for it a moment, then
// cold-boots instead of failing the start.
func TestResumeWithTheVolumeDaemonDownColdBoots(t *testing.T) {
	setVoldClient(t, nil)
	prev := volResumeDaemonWait
	volResumeDaemonWait = 50 * time.Millisecond
	t.Cleanup(func() { volResumeDaemonWait = prev })
	snap := writeVolMetas(t, []volMeta{{Mount: vold.VolMount{MountID: "vm_a", MountPath: "/a", Generation: 2}, Portable: true}})

	t0 := time.Now()
	cold, why := volPrepareForRestore(context.Background(), "sbx_resume_nod", snap)
	if !cold || !strings.Contains(why, "daemon") {
		t.Fatalf("cold=%v why=%q; want a cold boot for the missing daemon", cold, why)
	}
	if took := time.Since(t0); took > 5*time.Second {
		t.Fatalf("waited %s for the daemon", took)
	}
}

// A reopen that fails for a reason of its own (not not_restorable or
// generation_gone) is tried once more, then cold-boots too, and a mount the
// resume already reopened is closed without a discard (its overlays may still
// wait for S3).
func TestResumeWithAFailedReopenColdBoots(t *testing.T) {
	prev := volReopenRetryDelay
	volReopenRetryDelay = 10 * time.Millisecond
	t.Cleanup(func() { volReopenRetryDelay = prev })
	v := newResumeVold(t, map[string]bool{"vm_b": true}, nil)
	snap := writeVolMetas(t, []volMeta{
		{Mount: vold.VolMount{MountID: "vm_b", MountPath: "/b", Generation: 3}, Portable: true},
	})
	cold, why := volPrepareForRestore(context.Background(), "sbx_resume_err", snap)
	if !cold || !strings.Contains(why, "vm_b") {
		t.Fatalf("cold=%v why=%q; want a cold boot naming the mount", cold, why)
	}
	v.mu.Lock()
	tries := len(v.opens)
	v.mu.Unlock()
	if tries != 2 {
		t.Fatalf("reopen tried %d times; want once more before the memory image is given up", tries)
	}
	// An unreadable vol-meta.json cold-boots as well.
	bad := t.TempDir()
	if err := os.WriteFile(filepath.Join(bad, volMetaFile), []byte("{torn"), 0o644); err != nil {
		t.Fatal(err)
	}
	if cold, _ := volPrepareForRestore(context.Background(), "sbx_resume_err", bad); !cold {
		t.Fatal("a torn vol-meta.json failed the resume instead of cold-booting")
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	for id, discard := range v.closes {
		if discard {
			t.Fatalf("%s was closed with a discard", id)
		}
	}
}

// A stop that died between the memory snapshot and its volumes' finish (the
// host agent killed) leaves an image whose VM config still holds the volume
// devices but no vol-meta.json. Restored, CH exits on the missing device
// node and the start fails: it boots cold instead. An image with no volume
// device and no vol-meta.json is an ordinary one.
func TestResumeOfAnImageWithVolumeDevicesButNoVolMetaColdBoots(t *testing.T) {
	setVoldClient(t, nil)
	snap := t.TempDir()
	cfg := `{"disks":[{"path":"/jail/rootfs.ext4","id":"_disk0"},{"path":"/jail/vol/vm_a.g2","id":"vol-vm_a-g2"}]}`
	if err := os.WriteFile(filepath.Join(snap, "config.json"), []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	cold, why := volPrepareForRestore(context.Background(), "sbx_resume_nometa", snap)
	if !cold || !strings.Contains(why, "vol-vm_a-g2") {
		t.Fatalf("cold=%v why=%q; want a cold boot naming the volume device", cold, why)
	}
	// One that names another volume and not this one is no better.
	part := writeVolMetas(t, []volMeta{{Mount: vold.VolMount{MountID: "vm_b", Generation: 1}, Portable: true}})
	cfg = `{"disks":[{"path":"/jail/vol/vm_a.g2","id":"vol-vm_a-g2"},{"path":"/jail/vol/vm_b.g1","id":"vol-vm_b-g1"}]}`
	if err := os.WriteFile(filepath.Join(part, "config.json"), []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	if cold, why := volPrepareForRestore(context.Background(), "sbx_resume_partmeta", part); !cold || !strings.Contains(why, "(vol-vm_a-g2)") {
		t.Fatalf("cold=%v why=%q; want a cold boot naming the volume device that is left out", cold, why)
	}
	plain := t.TempDir()
	if err := os.WriteFile(filepath.Join(plain, "config.json"), []byte(`{"disks":[{"path":"/jail/rootfs.ext4","id":"_disk0"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if cold, why := volPrepareForRestore(context.Background(), "sbx_resume_novol", plain); cold {
		t.Fatalf("an image without volumes cold-boots: %q", why)
	}
}

// The cold boot a resume falls back to never fails on a volume it may run
// without: a mount whose device cannot be opened, required or not, is left out
// and reported, and the sandbox starts with the rest. A required one is parked
// with why; an optional one is held for the retry loop. The root disk, an
// exclusive mount and an unflushed reopen still fail the boot: the sandbox
// must never run with an empty directory where one should be.
func TestDegradingBootLeavesOutMountsItCannotOpen(t *testing.T) {
	reports := recordResumeReports(t)
	const sbx = "sbx_degrade_boot"
	fail := map[string]bool{"vm_req": true, "vm_opt": true, "vm_unfl": true, "vm_excl": true, "vm_root": true}
	newResumeVold(t, fail, nil)
	mounts := []vold.VolMount{
		{MountID: "vm_ok", MountPath: "/ok", Generation: 1},
		{MountID: "vm_req", MountPath: "/req", Generation: 1},
		{MountID: "vm_opt", MountPath: "/opt", Generation: 1, Optional: true},
	}
	if err := volPrepareBootDegrading(context.Background(), sbx, mounts); err != nil {
		t.Fatalf("degrading boot failed on a volume: %v", err)
	}
	volBootMu.Lock()
	disks := volBootDisks[sbx]
	delete(volBootDisks, sbx)
	volBootMu.Unlock()
	if len(disks) != 1 || disks[0].Mount.MountID != "vm_ok" {
		t.Fatalf("boot disks = %+v; want only the mount that opened", disks)
	}
	r := reports()
	if r["vm_req"].State != "unmounted" || !strings.Contains(r["vm_req"].Error, "without this volume") {
		t.Errorf("required mount reported %+v; want it parked with why", r["vm_req"])
	}
	if r["vm_opt"].State != "failed" {
		t.Errorf("optional mount reported %+v; want it held (failed)", r["vm_opt"])
	}
	for _, id := range []string{"vm_req", "vm_opt"} {
		if !volWasDropped(sbx, id) {
			t.Errorf("%s is not noted as left out: the pull after the boot would try it", id)
		}
	}
	for _, strict := range []vold.VolMount{
		{MountID: "vm_unfl", MountPath: "/unfl", Generation: 4, Reopen: true},
		{MountID: "vm_excl", MountPath: "/work", Generation: 2, Exclusive: true},
		{MountID: "vm_root", MountPath: "/", Generation: 1, Root: true},
	} {
		if err := volPrepareBootDegrading(context.Background(), sbx, []vold.VolMount{mounts[0], strict}); err == nil {
			t.Errorf("a boot went on without %s", strict.MountID)
		}
	}

	// The volume daemon down: the same, every mount it may run without left out.
	setVoldClient(t, nil)
	if err := volPrepareBootDegrading(context.Background(), sbx, mounts); err != nil {
		t.Fatalf("degrading boot with no daemon: %v", err)
	}
	if err := volPrepareBootDegrading(context.Background(), sbx, []vold.VolMount{{MountID: "vm_excl", MountPath: "/work", Generation: 2, Exclusive: true}}); err == nil {
		t.Fatal("a boot went on without its exclusive mount and no daemon")
	}
	// The strict boot is unchanged.
	if err := volPrepareBoot(context.Background(), sbx, mounts[:2]); err == nil {
		t.Fatal("a strict boot went on without a required mount")
	}
}

// A disk-only resume whose guest did not come ready with volume disks
// attached boots once more without them (prod: 16 starts failed "guest not
// ready post-resume (disk-only boot)" after a guest wedge). The devices are
// closed without a discard and each mount is reported left out.
func TestDiskOnlyResumeBootsWithoutVolumesWhenTheGuestIsNotReady(t *testing.T) {
	reports := recordResumeReports(t)
	const sbx = "sbx_degrade_ready"
	v := newResumeVold(t, nil, map[string]bool{"vm_clean": true})
	setBootDisks := func(ds ...volBootDisk) {
		volBootMu.Lock()
		volBootDisks[sbx] = ds
		volBootMu.Unlock()
	}
	t.Cleanup(func() {
		volBootMu.Lock()
		delete(volBootDisks, sbx)
		volBootMu.Unlock()
	})
	setBootDisks(
		volBootDisk{Mount: vold.VolMount{MountID: "vm_clean", MountPath: "/c", Generation: 1}},
		volBootDisk{Mount: vold.VolMount{MountID: "vm_dirty", MountPath: "/d", Generation: 2}},
		volBootDisk{Mount: vold.VolMount{MountID: "vm_optional", MountPath: "/o", Generation: 1, Optional: true}},
	)
	var boots, again int
	var disksAtSecondBoot int
	boot := func() (string, error) {
		boots++
		if boots == 1 {
			return "", errGuestNotReadyDiskOnly
		}
		volBootMu.Lock()
		disksAtSecondBoot = len(volBootDisks[sbx])
		volBootMu.Unlock()
		return "10.0.0.9", nil
	}
	ip, err := bootWithoutVolumesIfNotReady(sbx, boot, func() { again++ })
	if err != nil || ip != "10.0.0.9" || boots != 2 || again != 1 {
		t.Fatalf("ip=%q err=%v boots=%d again=%d; want a second boot, and it to succeed", ip, err, boots, again)
	}
	if disksAtSecondBoot != 0 {
		t.Fatalf("the second boot still had %d volume disks", disksAtSecondBoot)
	}
	v.mu.Lock()
	for _, id := range []string{"vm_clean", "vm_dirty", "vm_optional"} {
		discard, closed := v.closes[id]
		if !closed || discard {
			t.Errorf("%s: closed=%v discard=%v; want it closed, its writes kept", id, closed, discard)
		}
	}
	v.mu.Unlock()
	r := reports()
	if r["vm_clean"].State != "unmounted" || r["vm_dirty"].State != "unflushed" || r["vm_optional"].State != "failed" {
		t.Fatalf("reports clean=%+v dirty=%+v optional=%+v", r["vm_clean"], r["vm_dirty"], r["vm_optional"])
	}

	// Not ready without volumes either: the start fails as before.
	boots = 0
	if _, err := bootWithoutVolumesIfNotReady(sbx, func() (string, error) { boots++; return "", errGuestNotReadyDiskOnly }, nil); !errors.Is(err, errGuestNotReadyDiskOnly) || boots != 1 {
		t.Fatalf("err=%v boots=%d; with no volume to leave out, one boot and its failure", err, boots)
	}
	// Never without a root disk, an exclusive mount or an unflushed reopen.
	for _, d := range []volBootDisk{
		{Mount: vold.VolMount{MountID: "vm_root", MountPath: "/", Generation: 1, Root: true}},
		{Mount: vold.VolMount{MountID: "vm_excl", MountPath: "/work", Generation: 1, Exclusive: true}},
		{Mount: vold.VolMount{MountID: "vm_fb", MountPath: "/fb", Generation: 5}, Reopened: true},
	} {
		setBootDisks(d)
		boots = 0
		if _, err := bootWithoutVolumesIfNotReady(sbx, func() (string, error) { boots++; return "", errGuestNotReadyDiskOnly }, nil); !errors.Is(err, errGuestNotReadyDiskOnly) || boots != 1 {
			t.Fatalf("%s: err=%v boots=%d; not retried without it", d.Mount.MountID, err, boots)
		}
	}

	// Too little of the start's deadline left for another boot: none.
	setBootDisks(volBootDisk{Mount: vold.VolMount{MountID: "vm_late", MountPath: "/l", Generation: 1}})
	resumeDeadlines.Store(sbx, time.Now().Add(5*time.Second))
	t.Cleanup(func() { resumeDeadlines.Delete(sbx) })
	boots = 0
	if _, err := bootWithoutVolumesIfNotReady(sbx, func() (string, error) { boots++; return "", errGuestNotReadyDiskOnly }, nil); !errors.Is(err, errGuestNotReadyDiskOnly) || boots != 1 {
		t.Fatalf("err=%v boots=%d; a second boot past the start's deadline", err, boots)
	}
}

func recordResumeReports(t *testing.T) func() map[string]vold.MountReport {
	t.Helper()
	var mu sync.Mutex
	got := map[string]vold.MountReport{}
	prev := volReportFn
	volReportFn = func(_ context.Context, mountID string, r vold.MountReport) error {
		mu.Lock()
		defer mu.Unlock()
		got[mountID] = r
		return nil
	}
	t.Cleanup(func() { volReportFn = prev })
	return func() map[string]vold.MountReport {
		mu.Lock()
		defer mu.Unlock()
		out := map[string]vold.MountReport{}
		for k, v := range got {
			out[k] = v
		}
		return out
	}
}
