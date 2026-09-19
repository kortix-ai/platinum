package main

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

// A volume's disk must carry the same Cloud Hypervisor device id however it was
// plugged in, because detach removes it by that id. When the cold-boot builder
// omitted it, a volume listed on sandbox create could be unmounted but never
// unplugged: remove-device answered "Failed to find device corresponding to the
// given identifier", the control plane held the volume `attached` for ever, and
// the only way to release it was deleting the sandbox.
func TestVolumeDeviceIDIsOneDefinition(t *testing.T) {
	if got := chVolumeDeviceID("vol_01ABC"); got != "vol_vol_01ABC" {
		t.Fatalf("device id changed shape: %q", got)
	}
	src := readVolumeSource(t, "volumes.go")
	// Exactly one literal construction, inside the helper itself.
	if n := strings.Count(src, `"vol_" + volumeID`); n != 1 {
		t.Fatalf(`volumes.go builds the device id literally %d times; it must be built once, in chVolumeDeviceID`, n)
	}
}

func TestColdBootVolumeDisksCarryTheDeviceID(t *testing.T) {
	src := readVolumeSource(t, "main.go")

	// The cold-boot builder must stamp the id on volume disks.
	if !strings.Contains(src, "chVolumeDeviceID(v.ID)") {
		t.Fatal("the cold-boot --disk builder does not stamp chVolumeDeviceID on volume disks; " +
			"a volume attached at sandbox create can then never be detached")
	}

	// And it must do so for every volume it appends, not just the first.
	loop := regexp.MustCompile(`for _, v := range vols \{\s*diskArgs = append\(diskArgs, ([^)]+)\)`)
	m := loop.FindStringSubmatch(src)
	if m == nil {
		t.Fatal("could not find the cold-boot volume disk loop; if it was restructured, re-pin this test")
	}
	if !strings.Contains(m[1], "volumeDiskSpec") {
		t.Fatalf("cold-boot volume disks are built with %q, which does not carry the device id", m[1])
	}
}

func readVolumeSource(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	return string(b)
}
