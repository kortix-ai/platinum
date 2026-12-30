package main

import "strings"

// A build VM is a VM this agent starts for one template build and removes when
// the build ends. The control plane keeps no row for it: only this host knows
// it, and only for as long as the build command runs.

// buildVMPrefix starts the id of every build VM. A sandbox's starts with "sbx_".
const buildVMPrefix = "buildvm-"

// isBuildVM: id names a build VM, which no control plane knows.
func isBuildVM(id string) bool { return strings.HasPrefix(id, buildVMPrefix) }

// vmsSlice holds the VMs of sandboxes, buildsSlice the work of template builds
// (infra/systemd). A build VM is build work: it gets that slice's CPU and disk
// weights, not a sandbox's.
const (
	vmsSlice    = "pt-vms.slice"
	buildsSlice = "pt-builds.slice"
)

// vmSliceOf is the slice the VM id runs in.
func vmSliceOf(id string) string {
	if isBuildVM(id) {
		return buildsSlice
	}
	return vmsSlice
}

// vmSliceOfUnit is vmSliceOf for the VM a scope unit was named for
// (pt-vm-<id>-<ns>).
func vmSliceOfUnit(unit string) string { return vmSliceOf(strings.TrimPrefix(unit, "pt-vm-")) }
