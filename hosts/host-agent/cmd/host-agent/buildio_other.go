//go:build !linux

package main

// Non-Linux (dev machines, e.g. macOS) stub for ioprioSetIdleSelf. ioprio_set is
// Linux-only; the host-agent only runs in prod on Linux, so this keeps `go build`
// / `go vet` / tests green on a developer's Mac without pulling in the syscall.
func ioprioSetIdleSelf() (ok bool, unlock func()) {
	return false, func() {}
}
