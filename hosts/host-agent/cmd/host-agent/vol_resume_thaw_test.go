package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// frozenGuest stands in for a guest agent from between #1784 and #1912: its
// vol_mount of an already-mounted volume grows the filesystem, which waits out
// the volume's freeze, so the host sees an i/o timeout until the volume thaws.
type frozenGuest struct {
	mu     sync.Mutex
	frozen map[string]bool // serial -> still frozen
	events []string
	mounts int
}

func installFrozenGuest(t *testing.T, serials ...string) *frozenGuest {
	t.Helper()
	g := &frozenGuest{frozen: map[string]bool{}}
	for _, s := range serials {
		g.frozen[s] = true
	}
	oldThaw, oldMount, oldDelays := volPreThawFn, volGuestMountFn, volMountRetryDelays
	volPreThawFn = func(_ context.Context, _ string, serial string) error {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.frozen[serial] = false
		g.events = append(g.events, "thaw "+serial)
		return nil
	}
	volGuestMountFn = func(_ context.Context, _ string, req vold.GuestMountReq) (string, error) {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.mounts++
		g.events = append(g.events, "mount "+req.Serial)
		if g.frozen[req.Serial] {
			return "", errors.New("read unix @->vsock.sock: i/o timeout")
		}
		return "/dev/vdb", nil
	}
	volMountRetryDelays = []time.Duration{time.Millisecond, time.Millisecond}
	t.Cleanup(func() { volPreThawFn, volGuestMountFn, volMountRetryDelays = oldThaw, oldMount, oldDelays })
	return g
}

func writeVolMetas(t *testing.T, metas []volMeta) string {
	t.Helper()
	dir := t.TempDir()
	b, err := json.Marshal(metas)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, volMetaFile), b, 0o600); err != nil {
		t.Fatal(err)
	}
	disks := []string{"_disk0"}
	for _, m := range metas {
		id, _, _ := vold.DeviceNames(m.Mount.MountID, m.Mount.Generation, "")
		disks = append(disks, id)
	}
	writeImage(t, dir, disks, disks)
	return dir
}

func meta(serial, path string) volMeta {
	return volMeta{Serial: serial, Mount: vold.VolMount{MountID: "vm_" + serial, MountPath: path}}
}

// The resume that took ~45 s on prod: the mount check now finds the volume
// thawed and an old agent answers on the first attempt.
func TestResumeThawsVolumesBeforeTheMountCheck(t *testing.T) {
	g := installFrozenGuest(t, "s1")
	snap := writeVolMetas(t, []volMeta{meta("s1", "/drives/company")})

	volThawBeforeMountCheck("sbx_A", snap, true)
	if err := volEnsureMountedAfterRestore("sbx_A", snap, true); err != nil {
		t.Fatalf("mount check: %v", err)
	}
	if want := []string{"thaw s1", "mount s1"}; !slices.Equal(g.events, want) {
		t.Fatalf("events %v, want %v", g.events, want)
	}
}

// Without the thaw, the same guest fails every attempt: the failure the
// change removes, kept so the fake cannot pass by accident.
func TestFrozenVolumeFailsTheMountCheckWithoutTheThaw(t *testing.T) {
	g := installFrozenGuest(t, "s1")
	snap := writeVolMetas(t, []volMeta{meta("s1", "/drives/company")})

	if err := volEnsureMountedAfterRestore("sbx_A", snap, true); err == nil {
		t.Fatal("mount check passed on a frozen volume")
	}
	if g.mounts != 1+len(volMountRetryDelays) {
		t.Fatalf("%d mount attempts, want %d", g.mounts, 1+len(volMountRetryDelays))
	}
}

// What stays frozen until the root disk's own mount check passes: read-only
// mounts (never frozen), a root mount, and a volume another volume mounts
// beneath, whose writes would otherwise land in it if the inner one is gone.
func TestThawBeforeMountCheckSkips(t *testing.T) {
	g := installFrozenGuest(t)
	ro := meta("ro", "/ro")
	ro.ReadOnly = true
	view := meta("view", "/view")
	view.ReadOnly, view.View = true, true
	root := meta("root", "/")
	root.Mount.Root = true
	snap := writeVolMetas(t, []volMeta{
		meta("rw", "/drives/company"), ro, view, root,
		meta("outer", "/data"), meta("inner", "/data/sub"),
		meta("sibling", "/database"), {Mount: vold.VolMount{MountPath: "/noserial"}},
	})

	volThawBeforeMountCheck("sbx_A", snap, true)
	// The volumes thaw together, so the order they were asked in is not fixed.
	got := slices.Clone(g.events)
	slices.Sort(got)
	want := []string{"thaw inner", "thaw rw", "thaw sibling", "thaw view"}
	if !slices.Equal(got, want) {
		t.Fatalf("thawed %v, want %v", got, want)
	}
}
