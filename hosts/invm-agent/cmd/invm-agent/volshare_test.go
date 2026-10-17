package main

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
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
