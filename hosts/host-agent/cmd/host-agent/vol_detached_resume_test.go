package main

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A mount detached while the sandbox was stopped is gone from the start's
// mount set but still mounted in the memory image. Resuming that image left
// the guest writing into the detached volume at a path nothing could mount
// again, so the start must cold-boot instead.
func TestVolDetachedFromImageForcesColdBoot(t *testing.T) {
	const sbx = "sbx_detached_resume"
	image := []volMeta{{Mount: vold.VolMount{MountID: "vm_kept"}}, {Mount: vold.VolMount{MountID: "vm_detached"}}}
	t.Cleanup(func() { volTakeStart(sbx) })

	if got := volDetachedFromImage(sbx, image); got != "" {
		t.Fatalf("no start set known: got %q, want the image resumed as before", got)
	}
	volStashStart(sbx, []vold.VolMount{{MountID: "vm_kept"}, {MountID: "vm_detached"}})
	if got := volDetachedFromImage(sbx, image); got != "" {
		t.Fatalf("every image mount still attached: got %q", got)
	}
	volStashStart(sbx, []vold.VolMount{{MountID: "vm_kept"}})
	if got := volDetachedFromImage(sbx, image); got != "vm_detached" {
		t.Fatalf("got %q, want vm_detached", got)
	}
	// The last mount detached: the start carries no mounts at all.
	volStashStart(sbx, nil)
	if got := volDetachedFromImage(sbx, image[:1]); got != "vm_kept" {
		t.Fatalf("empty start set: got %q, want vm_kept", got)
	}
}
