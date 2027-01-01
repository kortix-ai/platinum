//go:build !linux

package cas

import "os"

func cloneSourceRange(dst, src *os.File, offset, length int64) error {
	return errCloneUnsupported
}
