//go:build !linux

package main

import (
	"errors"
	"time"
)

// punchZeroPageRuns needs SEEK_DATA and FALLOC_FL_PUNCH_HOLE; templates are
// captured on Linux hosts only, and this stub keeps the package building elsewhere.
func punchZeroPageRuns(path string, minRun int64, deadline time.Time) (zeroHolesResult, error) {
	return zeroHolesResult{}, errors.New("hole punching is Linux-only")
}
