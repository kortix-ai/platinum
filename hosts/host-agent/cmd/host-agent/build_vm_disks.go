package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
)

// The disks of a build VM beside its root: the source it builds, the tools it
// builds with, and the blank one the finished image is written to. Each is a
// file in the VM's own jail, so the launch hands it to the VM's user and the
// end of the jail is the end of it. The name says all there is to say:
//
//	build-<name>.raw       the guest writes it
//	build-<name>.ro.raw    the guest only reads it
//
// The guest finds a disk by its serial, pt-build-<name>, never by its letter.
var buildDiskRe = regexp.MustCompile(`^(build-[a-z0-9]{1,8})(\.ro)?\.raw$`)

// buildDiskSpecs is the cold boot's CH --disk spec of each, in the order of
// their names; none for a VM that is no build VM. The type is always given: a
// guest that writes a disk must not choose how the host reads it.
func buildDiskSpecs(id string, queues int) []string {
	if !isBuildVM(id) {
		return nil
	}
	dir := filepath.Join(dataRoot, "vms", id)
	files, err := os.ReadDir(dir) // sorted
	if err != nil {
		return nil
	}
	var specs []string
	for _, f := range files {
		m := buildDiskRe.FindStringSubmatch(f.Name())
		if m == nil || !f.Type().IsRegular() {
			continue
		}
		readonly := "off"
		if m[2] != "" {
			readonly = "on"
		}
		specs = append(specs, fmt.Sprintf("path=%s,readonly=%s,image_type=raw,num_queues=%d,queue_size=256,serial=pt-%s",
			filepath.Join(dir, f.Name()), readonly, max(queues, 1), m[1]))
	}
	return specs
}
