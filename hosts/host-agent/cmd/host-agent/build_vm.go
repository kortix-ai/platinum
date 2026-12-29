package main

import "strings"

// A build VM is a VM this agent starts for one template build and removes when
// the build ends. The control plane keeps no row for it: only this host knows
// it, and only for as long as the build command runs.

// buildVMPrefix starts the id of every build VM. A sandbox's starts with "sbx_".
const buildVMPrefix = "buildvm-"

// isBuildVM: id names a build VM, which no control plane knows.
func isBuildVM(id string) bool { return strings.HasPrefix(id, buildVMPrefix) }
