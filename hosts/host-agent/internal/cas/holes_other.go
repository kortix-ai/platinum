//go:build !linux

package cas

import "os"

// No SEEK_DATA off Linux (the host-agent only runs on Linux): read every chunk.
func newHoleCursor(*os.File) *holeCursor { return nil }
