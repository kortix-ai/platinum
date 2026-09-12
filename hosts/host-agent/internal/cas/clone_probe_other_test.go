//go:build !linux

package cas

import (
	"errors"
	"os"
)

// No reflink ioctl off Linux, so the probe reports unsupported and the tests
// assert the pwrite fallback — which is all a developer macOS run can prove.
func reflinkProbe(dst *os.File, srcPath string, srcLen, dstOffset int64) error {
	return errors.New("cas: reflink probe unsupported on this platform")
}
