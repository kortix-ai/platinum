package main

import "syscall"

// fsStats is what a byte budget cannot see on its own. Inodes are the second
// dimension: a cache of small objects can exhaust them with terabytes free, and
// the ENOSPC that follows is indistinguishable from a failing disk. Both inode
// fields are 0 on a filesystem that does not account them, which the control
// plane reads as "unknown" rather than "exhausted".
type fsStats struct {
	TotalBytes  int64
	FreeBytes   int64
	TotalInodes int64
	FreeInodes  int64
}

func filesystemStats(path string) (fsStats, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return fsStats{}, err
	}
	blockSize := uint64(st.Bsize)
	return fsStats{
		TotalBytes:  scaleBlocks(uint64(st.Blocks), blockSize),
		FreeBytes:   scaleBlocks(uint64(st.Bavail), blockSize),
		TotalInodes: clampInt64(uint64(st.Files)),
		FreeInodes:  clampInt64(uint64(st.Ffree)),
	}, nil
}

func scaleBlocks(blocks, blockSize uint64) int64 {
	if blockSize == 0 {
		return 0
	}
	const maxInt64 = uint64(^uint64(0) >> 1)
	if blocks > maxInt64/blockSize {
		return int64(maxInt64)
	}
	return int64(blocks * blockSize)
}

func clampInt64(v uint64) int64 {
	const maxInt64 = uint64(^uint64(0) >> 1)
	if v > maxInt64 {
		return int64(maxInt64)
	}
	return int64(v)
}
