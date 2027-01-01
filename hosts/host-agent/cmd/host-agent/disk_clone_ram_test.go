package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// A copy of a burst RAM sandbox (a clone, a fork, a create from a snapshot) cold-boots the snapshot's disk. The
// snapshot recorded the guest's burst RAM (snap-meta.json ramMb), and a cold boot's kernel initialises all of it,
// so the control plane names the RAM the source asked for (sandbox.clone ramMb) and the disk boots at that.
// Without a ramMb the disk boots at the snapshot's RAM, as before. Drives the real restoreVM with the boot stubbed.
func TestDiskOnlyCloneBootsAtTheCommandsRAM(t *testing.T) {
	for _, tc := range []struct {
		name      string
		diskRamMb int
		wantRam   int
	}{
		{"a copy of a burst RAM sandbox is named the RAM its source asked for", 1024, 1024},
		{"no ramMb: the snapshot's own RAM", 0, 16384},
	} {
		t.Run(tc.name, func(t *testing.T) {
			oldRoot, oldLaunch := dataRoot, restoreVMLaunch
			t.Cleanup(func() { dataRoot, restoreVMLaunch = oldRoot, oldLaunch })
			dataRoot = t.TempDir()
			const src, sbx, snap = "sbx_disk_ram_src", "sbx_disk_ram_copy", "snap_disk_ram"
			snapDir := filepath.Join(dataRoot, "snapshots", src, snap)
			if err := os.MkdirAll(snapDir, 0o755); err != nil {
				t.Fatal(err)
			}
			// What snapshotVM writes for a burst RAM guest charged 1 vCPU: its guest's 16 GiB.
			if err := os.WriteFile(filepath.Join(snapDir, "snap-meta.json"), []byte(`{"diskOnly":true,"cpu":1,"ramMb":16384}`), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(snapDir, "rootfs.ext4"), []byte("snapshot disk"), 0o644); err != nil {
				t.Fatal(err)
			}
			var gotCPU, gotRam int
			var gotRootfs string
			restoreVMLaunch.bootDisk = func(id string, cpu, ramMb, _, _ int, _, rootfsPath string, _ uint32, _ *egresspolicy.Wire) (string, error) {
				if id != sbx {
					t.Fatalf("booted %s, want the copy %s", id, sbx)
				}
				gotCPU, gotRam, gotRootfs = cpu, ramMb, rootfsPath
				return "10.0.0.9", nil
			}
			ip, err := restoreVM(sbx, snap, 7, true, src, "/nonexistent-kernel", "/template-rootfs", tc.diskRamMb, nil)
			if err != nil || ip != "10.0.0.9" {
				t.Fatalf("restoreVM = %q, %v", ip, err)
			}
			if gotRam != tc.wantRam || gotCPU != 1 {
				t.Fatalf("the disk booted with %d vCPU and %d MiB, want 1 vCPU and %d MiB", gotCPU, gotRam, tc.wantRam)
			}
			if gotRootfs != filepath.Join(snapDir, "rootfs.ext4") {
				t.Fatalf("the disk booted %s, want the snapshot's own disk", gotRootfs)
			}
		})
	}
}

// The control plane names a copy's RAM only to a host that says it boots a disk copy at it.
func TestRegisterAdvertisesDiskCloneRam(t *testing.T) {
	main := readSource(t, "main.go")
	if !strings.Contains(main, `"diskCloneRamV": diskCloneRamWireVersion,`) || diskCloneRamWireVersion < 1 {
		t.Fatal("register must advertise diskCloneRamV")
	}
	clone := main[strings.Index(main, `case "sandbox.clone":`):]
	clone = clone[:strings.Index(clone, "\tcase \"sandbox.archive\"")]
	if !strings.Contains(clone, "restoreVMWithSnapshotHeld(p.SandboxID, p.SnapshotID, p.VsockCid, true, p.SourceSandboxID, p.KernelPath, p.RootfsPath, p.RamMb, p.Egress)") {
		t.Fatal("sandbox.clone must hand its ramMb to the disk copy's boot")
	}
}
