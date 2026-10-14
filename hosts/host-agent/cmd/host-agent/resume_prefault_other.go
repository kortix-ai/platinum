//go:build !linux

package main

// warmStopSnapMemoryAsync is a no-op off Linux: the host-agent only ever
// resumes guests on Linux hosts (SEEK_DATA/SEEK_HOLE + posix_fadvise), and this
// stub keeps the package building for local development on other platforms.
func warmStopSnapMemoryAsync(sandboxID, snapDir string) {}
