package main

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefsrelay"
)

func TestGuestCapsAdvertiseNodefsOnlyWithFuse(t *testing.T) {
	old := volShareFusePath
	t.Cleanup(func() { volShareFusePath = old })
	dir := t.TempDir()
	volShareFusePath = filepath.Join(dir, "fuse")
	if slices.Contains(guestCaps(), volShareCap) {
		t.Fatal("vol1.nodefs advertised without /dev/fuse")
	}
	if !slices.Contains(guestCaps(), "vol1") {
		t.Fatal("vol1 missing")
	}
	os.WriteFile(volShareFusePath, nil, 0o600)
	if !slices.Contains(guestCaps(), volShareCap) {
		t.Fatal("vol1.nodefs not advertised with /dev/fuse")
	}
}

func TestVolShareMountRefusesWhatItMustNotMount(t *testing.T) {
	oldFuse, oldDial := volShareFusePath, volShareDial
	t.Cleanup(func() { volShareFusePath, volShareDial = oldFuse, oldDial })
	volShareFusePath = filepath.Join(t.TempDir(), "fuse")
	os.WriteFile(volShareFusePath, nil, 0o600)

	for _, r := range []req{
		{Op: "vol_share_mount", MountPath: "/data"},                              // no attachment
		{Op: "vol_share_mount", AttachmentID: "vm_1", MountPath: "/"},            // the root
		{Op: "vol_share_mount", AttachmentID: "vm_1", MountPath: "/etc/x"},       // protected
		{Op: "vol_share_mount", AttachmentID: "vm_1", MountPath: "/proc/1"},      // protected
		{Op: "vol_share_mount", AttachmentID: "vm_1", MountPath: "data"},         // relative
		{Op: "vol_share_mount", AttachmentID: "vm_1", MountPath: "/data/../etc"}, // unclean
		{Op: "vol_share_mount", AttachmentID: strings.Repeat("a", 200), MountPath: "/d"},
	} {
		if out := doVolShareMount(r); out.OK || out.Error != volErrBadRequest {
			t.Fatalf("%+v: %+v", r, out)
		}
	}
	// No FUSE in the kernel: refused, never half-mounted.
	volShareFusePath = filepath.Join(t.TempDir(), "none")
	if out := doVolShareMount(req{AttachmentID: "vm_1", MountPath: filepath.Join(t.TempDir(), "m")}); out.OK || out.Error != volErrMountFailed {
		t.Fatalf("without fuse: %+v", out)
	}
}

func TestVolShareMountFailsCleanlyWhenTheHostDoesNotAnswer(t *testing.T) {
	oldFuse, oldDial := volShareFusePath, volShareDial
	t.Cleanup(func() { volShareFusePath, volShareDial = oldFuse, oldDial })
	volShareFusePath = filepath.Join(t.TempDir(), "fuse")
	os.WriteFile(volShareFusePath, nil, 0o600)
	volShareDial = func(context.Context) (net.Conn, error) { return nil, errors.New("connection refused") }
	target := filepath.Join(t.TempDir(), "shared")
	out := doVolShareMount(req{AttachmentID: "vm_1", MountPath: target})
	if out.OK || out.Error != volErrMountFailed || !strings.Contains(out.Stderr, "refused") {
		t.Fatalf("%+v", out)
	}
	volSharesMu.Lock()
	n := len(volShares)
	volSharesMu.Unlock()
	if n != 0 {
		t.Fatal("a failed mount was recorded")
	}
	// Unmounting what was never mounted is done.
	if out := doVolShareUnmount(req{AttachmentID: "vm_1", MountPath: target}); !out.OK {
		t.Fatalf("unmount of nothing: %+v", out)
	}
	if out := doVolShareUnmount(req{MountPath: "/"}); out.OK {
		t.Fatal("unmount of / accepted")
	}
}

// The mount point is sealed before the relay mounts and unsealed when the
// mount fails or the share is unmounted: while a share is ours, a write to
// the bare directory (between a dead relay and its replacement) must fail,
// never land on the root disk (the P7 move gate's lost first append).
func TestVolShareSealsTheMountPointForTheShareLifetime(t *testing.T) {
	oldFuse, oldDial, oldSeal, oldMount := volShareFusePath, volShareDial, volShareSeal, volShareMountRelay
	t.Cleanup(func() {
		volShareFusePath, volShareDial, volShareSeal, volShareMountRelay = oldFuse, oldDial, oldSeal, oldMount
	})
	volShareFusePath = filepath.Join(t.TempDir(), "fuse")
	os.WriteFile(volShareFusePath, nil, 0o600)
	var calls []string
	volShareSeal = func(dir string, on bool) error {
		if on {
			calls = append(calls, "seal")
		} else {
			calls = append(calls, "unseal")
		}
		return nil
	}
	volShareMountRelay = func(nodefsrelay.Options) (*nodefsrelay.Relay, error) {
		calls = append(calls, "mount")
		return nil, errors.New("connection refused")
	}
	target := filepath.Join(t.TempDir(), "shared")
	if out := doVolShareMount(req{AttachmentID: "vm_1", MountPath: target}); out.OK {
		t.Fatalf("%+v", out)
	}
	if strings.Join(calls, ",") != "seal,mount,unseal" {
		t.Fatalf("calls %v", calls)
	}
}

// volShareSetImmutable on a real directory: sealed, nothing can be created
// in it (root included); unsealed, it is a plain directory again.
func TestVolShareSetImmutableBlocksWritesIntoTheBareDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "m")
	os.Mkdir(dir, 0o755)
	if err := volShareSetImmutable(dir, true); err != nil {
		if errors.Is(err, syscall.ENOTTY) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EOPNOTSUPP) || errors.Is(err, syscall.EINVAL) {
			t.Skipf("the test file system cannot seal (%v): run with TMPDIR on ext4 as root", err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() { volShareSetImmutable(dir, false) })
	if err := os.WriteFile(filepath.Join(dir, "log"), []byte("1\n"), 0o644); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("write into a sealed directory: %v", err)
	}
	if err := volShareSetImmutable(dir, true); err != nil { // idempotent
		t.Fatal(err)
	}
	if err := volShareSetImmutable(dir, false); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "log"), []byte("1\n"), 0o644); err != nil {
		t.Fatalf("write after unseal: %v", err)
	}
}
