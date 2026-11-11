package main

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A memory resume reopens its mounts from the stop's vol-meta.json; the
// start's mount set names the volume's format as it is now (which may differ
// from the format the mount was stopped at).
func TestVolStartFormat(t *testing.T) {
	volStashStart("sbx_fmt", []vold.VolMount{
		{MountID: "vm_a", Policy: vold.Policy{Format: 2}},
		{MountID: "vm_b"},
	})
	defer volTakeStart("sbx_fmt")
	if f := volStartFormat("sbx_fmt", "vm_a"); f != 2 {
		t.Fatalf("vm_a: %d", f)
	}
	if f := volStartFormat("sbx_fmt", "vm_b"); f != 0 {
		t.Fatalf("vm_b: %d", f)
	}
	if f := volStartFormat("sbx_other", "vm_a"); f != 0 {
		t.Fatalf("unknown start: %d", f)
	}
}
