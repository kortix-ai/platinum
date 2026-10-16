//go:build !linux

package main

import "os"

// warmStopSnapMemoryAsync is a no-op off Linux: the host-agent only ever
// resumes guests on Linux hosts (SEEK_DATA/SEEK_HOLE + posix_fadvise), and this
// stub keeps the package building for local development on other platforms.
func warmStopSnapMemoryAsync(sandboxID, snapDir string) {}

// warmDataExtents reports false off Linux: no SEEK_DATA/SEEK_HOLE here, so the
// caller reads the whole file.
func warmDataExtents(f *os.File, size int64) (int64, bool) { return 0, false }
