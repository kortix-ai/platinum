package main

import "fmt"

// defaultPatchMode is applied when a patchFile omits Mode (regular file, 0644).
const defaultPatchMode uint32 = 0o100644
const regularFileType uint32 = 0o100000
const fileTypeMask uint32 = 0o170000

// normalizePatchMode accepts the permission-bit form users naturally send
// (0755 / decimal 493) as well as a complete regular-file inode mode. debugfs
// `sif mode` needs the file-type bit, so passing 0755 through verbatim creates
// an invalid inode that a later fsck can discard.
func normalizePatchMode(mode uint32) (uint32, error) {
	if mode == 0 {
		return defaultPatchMode, nil
	}
	if mode&fileTypeMask == 0 {
		return regularFileType | mode, nil
	}
	if mode&fileTypeMask != regularFileType {
		return 0, fmt.Errorf("mode 0%o is not a regular file", mode)
	}
	return mode, nil
}
