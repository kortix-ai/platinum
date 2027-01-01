//go:build !linux

package main

import "errors"

// punchZeroBlocks needs FALLOC_FL_PUNCH_HOLE; the host-agent only prepares
// templates on Linux hosts, and this stub keeps the package building elsewhere.
func punchZeroBlocks(img string, off, length, blockSize int64) (int64, error) {
	return 0, errors.New("hole punching is Linux-only")
}

func punchImpliedHoles(img string, off int64) (int64, error) {
	return 0, errors.New("hole punching is Linux-only")
}
