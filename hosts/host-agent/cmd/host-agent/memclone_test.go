package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
)

// stoppedSource lays out a stopped sandbox's jail as pause.go leaves it.
func stoppedSource(t *testing.T, id string, meta stopSnapMeta) string {
	t.Helper()
	jail := filepath.Join(dataRoot, "vms", id)
	stop := filepath.Join(jail, "stop-snap")
	if err := os.MkdirAll(stop, 0o755); err != nil {
		t.Fatal(err)
	}
	mb, _ := json.Marshal(meta)
	for name, body := range map[string][]byte{
		"stop-meta.json": mb, "config.json": []byte(`{"net":[{"mac":"` + meta.Mac + `"}],"disks":[{"id":"_disk0"}]}`),
		"state.json": []byte("{}"), "memory-ranges": []byte("guest memory"),
	} {
		if err := os.WriteFile(filepath.Join(stop, name), body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), []byte("disk at the stop"), 0o644); err != nil {
		t.Fatal(err)
	}
	return jail
}

func withMemcloneRoot(t *testing.T) {
	t.Helper()
	oldRoot, oldPin := dataRoot, pinRootfs
	dataRoot = t.TempDir()
	pinRootfs = func(src, dst string) (int64, error) { // plain copy: no reflink on CI filesystems
		in, err := os.Open(src)
		if err != nil {
			return 0, err
		}
		defer in.Close()
		out, err := os.Create(dst)
		if err != nil {
			return 0, err
		}
		defer out.Close()
		_, err = io.Copy(out, in)
		return 0, err
	}
	t.Cleanup(func() { dataRoot, pinRootfs = oldRoot, oldPin })
}

func TestPinStopImageLinksTheStopImageAndSurvivesTheSourceNextStop(t *testing.T) {
	withMemcloneRoot(t)
	jail := stoppedSource(t, "sbx_src", stopSnapMeta{IP: "10.0.0.7", Mac: "02:00:0a:00:00:07", FsFrozen: true})
	img, _, err := pinStopImage("sbx_src", "sbx_child")
	if err != nil {
		t.Fatalf("pin: %v", err)
	}
	if img.bindBaked {
		t.Fatal("a clone of a stopped sandbox must not get the source's own IP/MAC on its bridge port")
	}
	if !img.thawFS || img.bakedMac != "02:00:0a:00:00:07" || img.bakedIP != "10.0.0.7" {
		t.Fatalf("image fields: %+v", img)
	}
	for _, f := range []string{"config.json", "state.json", "memory-ranges"} {
		a, _ := os.Stat(filepath.Join(jail, "stop-snap", f))
		b, err := os.Stat(filepath.Join(img.snapDir, f))
		if err != nil || !os.SameFile(a, b) {
			t.Fatalf("%s is not a hard link of the stop image: %v", f, err)
		}
	}
	// The source's next stop removes its stop-snap (pause.go RemoveAll); the clone keeps reading.
	if err := os.RemoveAll(filepath.Join(jail, "stop-snap")); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(img.snapDir, "memory-ranges")); err != nil || string(b) != "guest memory" {
		t.Fatalf("pinned memory gone with the source's stop-snap: %q %v", b, err)
	}
	if b, err := os.ReadFile(img.rootfs); err != nil || string(b) != "disk at the stop" {
		t.Fatalf("pinned rootfs: %q %v", b, err)
	}
}

func TestPinStopImageRefusesWhatCannotBeCloned(t *testing.T) {
	withMemcloneRoot(t)
	stoppedSource(t, "sbx_disk", stopSnapMeta{Mac: "02:00:0a:00:00:08", DiskOnly: true})
	if _, _, err := pinStopImage("sbx_disk", "c1"); !errors.Is(err, errMemoryCloneNoImage) {
		t.Fatalf("disk-only stop: %v", err)
	}
	if _, _, err := pinStopImage("sbx_never_here", "c2"); !errors.Is(err, errMemoryCloneNotLocal) {
		t.Fatalf("no image on this host: %v", err)
	}
	stoppedSource(t, "sbx_run", stopSnapMeta{Mac: "02:00:0a:00:00:09"})
	vmsMu.Lock()
	vms["sbx_run"] = &vmEntry{}
	vmsMu.Unlock()
	defer func() { vmsMu.Lock(); delete(vms, "sbx_run"); vmsMu.Unlock() }()
	if _, _, err := pinStopImage("sbx_run", "c3"); !errors.Is(err, errMemoryCloneSourceRunning) {
		t.Fatalf("running source: %v", err)
	}
}
