//go:build linux

package main

import (
	"bytes"
	"os"

	"golang.org/x/sys/unix"
)

// punchZeroBlocks returns every all-zero block of [off, off+length) in img to a
// hole and reports how many bytes it punched. It reads before it punches, so
// a block holding anything at all (the journal superblock) is left alone and
// the file reads back identically.
//
// Not `fallocate --dig-holes`: tune2fs "zeroes" the journal with
// FALLOC_FL_ZERO_RANGE, which leaves UNWRITTEN extents (allocated, reading as
// zeros), and SEEK_DATA reports those as holes, so --dig-holes skips the very
// 64 MB it is meant to free (measured on XFS and ext4, 2026-10-15).
func punchZeroBlocks(img string, off, length, blockSize int64) (int64, error) {
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	zero := make([]byte, blockSize)
	buf := make([]byte, 256*blockSize)
	var punched int64
	run := int64(-1)
	flush := func(end int64) error {
		if run < 0 {
			return nil
		}
		if err := unix.Fallocate(int(f.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, run, end-run); err != nil {
			return err
		}
		punched += end - run
		run = -1
		return nil
	}
	for pos, end := off, off+length; pos < end; {
		n := int64(len(buf))
		if end-pos < n {
			n = end - pos
		}
		if _, err := f.ReadAt(buf[:n], pos); err != nil {
			return punched, err
		}
		for b := int64(0); b+blockSize <= n; b += blockSize {
			if bytes.Equal(buf[b:b+blockSize], zero) {
				if run < 0 {
					run = pos + b
				}
			} else if err := flush(pos + b); err != nil {
				return punched, err
			}
		}
		pos += n
	}
	if err := flush(off + length); err != nil {
		return punched, err
	}
	return punched, f.Sync()
}
