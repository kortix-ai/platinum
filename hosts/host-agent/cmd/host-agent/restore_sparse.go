package main

import (
	"io/fs"
	"log"
	"path/filepath"
	"time"
)

// A RESTORED DISK MUST NOT ARRIVE AS GIGABYTES OF DIRTY ZEROS.
//
// sandbox.archive and sandbox.backup used to tar the jail without --sparse, so
// every hole in the 10 GiB rootfs (and the 1 GiB memory image) went into the
// tarball as literal zero bytes — free for zstd, but `tar -x` writes every one
// of them back. Measured on Development 2026-10-18 (host 51.159.110.159,
// 251 GB RAM): an unarchive of a 146 MB tarball left 11 GiB of dirty page
// cache. At 10% dirty_background_ratio a host that size starts writeback only
// past ~25 GB, so nothing was written until the resumed guest's first flush:
// the fs_thaw after resume (ext4 commits its journal, virtio-blk FLUSH, an
// fdatasync of rootfs.ext4 on the host) waited ~50 s for all of it. The thaw
// RPC timed out at 5 s, the guest stayed frozen until its own 60 s watchdog,
// and every write and most execs in it blocked that long (giga
// startkind.unarchive: a `date` exec took 57 s; 6 of 24 unarchives on that
// host, 0 of 1,227 other resumes). Small hosts hide it: 3 GB of background
// threshold writes the zeros back during the extraction itself.
//
// Two halves:
//   - archives and backups are written with --sparse, so a new tarball keeps
//     its holes and `tar -x` recreates them instead of writing zeros;
//   - a tarball written before that is still dense, so after extracting one the
//     zero runs are punched back to holes (punchZeroBlocks: read, then punch
//     only what reads as zeros — the file reads back byte-identical). Punching
//     drops those dirty pages without writing them, and the fsync at the end
//     writes back only the real data, here, inside the restore, not behind the
//     guest's first flush.
//
// sparseRestoreMinBytes skips the small files (stop-meta, config, the vsock
// socket's neighbours): only disk and memory images carry the zeros.
const sparseRestoreMinBytes = 64 << 20

// sparsifyRestoredTree punches the zero runs of every large regular file under
// dir back to holes and reports how many bytes it freed. Errors on one file are
// logged and skipped: a dense file is still a correct file.
func sparsifyRestoredTree(sandboxID, dir string) int64 {
	t0 := time.Now()
	var punched, files int64
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return nil
		}
		fi, ierr := d.Info()
		if ierr != nil || fi.Size() < sparseRestoreMinBytes {
			return nil
		}
		n, perr := punchZeroBlocks(path, 0, fi.Size(), 4096)
		if perr != nil {
			log.Printf("[host-agent] sandbox %s: sparsify %s after restore: %v (kept dense)", sandboxID, filepath.Base(path), perr)
			return nil
		}
		punched += n
		files++
		return nil
	})
	if files > 0 {
		log.Printf("[host-agent] sandbox %s: restored images sparsified: %d MiB of zeros back to holes in %d file(s), %dms",
			sandboxID, punched>>20, files, time.Since(t0).Milliseconds())
	}
	return punched
}
