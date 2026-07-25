package cas

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// checkDiskSpace returns nil if there's at least needBytes free on the
// filesystem hosting path, plus a 256 MiB safety margin so we don't
// materialize right up to the edge of `df` zero. Returns a clear error
// otherwise — caller fails the spawn cleanly instead of running out of
// space mid-write.
//
// We walk up the directory tree to the nearest EXISTING ancestor before
// calling statfs. The leaf rootfs file (and its template-specific parent
// dir) don't exist yet on a host doing first-time materialize, so a
// naive statfs on filepath.Dir(path) would ENOENT-fail and the caller
// would surface that as "disk check failed". The filesystem we'd write
// to is the same one whether the subdirectory has been mkdir'd yet or
// not — what matters is finding any ancestor that exists.
func checkDiskSpace(path string, needBytes int64) error {
	const safetyMargin = 256 << 20 // 256 MiB

	dir := filepath.Dir(path)
	for {
		if dir == "" || dir == "/" || dir == "." {
			dir = "/"
			break
		}
		if _, err := os.Stat(dir); err == nil {
			break
		}
		dir = filepath.Dir(dir)
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return fmt.Errorf("statfs %s: %w", dir, err)
	}
	avail := int64(st.Bavail) * int64(st.Bsize)
	// needBytes is always the manifest's LOGICAL TotalSize, never the
	// smaller physical size a sparse (zero-skip) materialize might end up
	// consuming. Deliberately conservative: sizing the gate to the
	// physical footprint would let two concurrent materializes each pass
	// this check based on their own optimistic physical estimate, then
	// both convert holes to real blocks as their guests write, and race
	// each other into ENOSPC well after the gate said "fits".
	required := needBytes + safetyMargin
	if avail < required {
		return fmt.Errorf("insufficient disk on %s: %d bytes available, %d needed (incl. %d safety margin)",
			dir, avail, required, int64(safetyMargin))
	}
	return nil
}
