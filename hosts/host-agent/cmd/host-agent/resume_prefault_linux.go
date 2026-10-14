//go:build linux

package main

import (
	"log"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

// fileExtent is one allocated (non-hole) byte range of a sparse file.
type fileExtent struct {
	off    int64
	length int64
}

// dataExtents enumerates the allocated byte ranges of fd using SEEK_DATA /
// SEEK_HOLE, skipping holes entirely — the same hole-awareness CH's patched
// prefault relies on (infra/ch/patches/0004). It returns the extents and their
// total byte count. A filesystem that does not support SEEK_HOLE (lseek returns
// EINVAL) yields no extents and dataBytes 0, so the caller declines to warm
// rather than risk pulling unbacked zero-holes into cache.
func dataExtents(fd int, size int64) (exts []fileExtent, dataBytes int64) {
	for off := int64(0); off < size; {
		dataStart, err := unix.Seek(fd, off, unix.SEEK_DATA)
		if err != nil {
			break // ENXIO past the last data extent; EINVAL if SEEK_DATA unsupported
		}
		holeStart, err := unix.Seek(fd, dataStart, unix.SEEK_HOLE)
		if err != nil || holeStart <= dataStart {
			holeStart = size // trailing data extent runs to EOF
		}
		exts = append(exts, fileExtent{off: dataStart, length: holeStart - dataStart})
		dataBytes += holeStart - dataStart
		off = holeStart
	}
	return exts, dataBytes
}

// warmStopSnapMemoryAsync bulk-reads the resume memory image into the host page
// cache in the background, so the UFFD restore faults the guest's working set
// from warm cache instead of demand-paging it page-by-page off a cold disk.
//
// Fire-and-forget by contract: it launches a goroutine and returns at once, so
// it NEVER sits on the resume critical path. FADV_WILLNEED only kicks async
// kernel readahead and returns immediately — the resume races ahead and the I/O
// lands behind it. Everything here is best-effort: a missing image (disk-only
// stop, or the fetch_snap case that already left pages hot), an unreadable file,
// or a tight-memory skip all degrade silently to today's demand-paged resume.
func warmStopSnapMemoryAsync(sandboxID, snapDir string) {
	go func() {
		path := filepath.Join(snapDir, "memory-ranges")
		f, err := os.Open(path)
		if err != nil {
			return // no memory image to warm (disk-only, or not present) — no-op
		}
		defer f.Close()
		fi, err := f.Stat()
		if err != nil || fi.Size() <= 0 {
			return
		}
		fd := int(f.Fd())

		// Size the budget against the image's REAL (hole-excluded) data, not its
		// logical size, so a sparse guest-RAM image is judged by what it will
		// actually read.
		exts, dataBytes := dataExtents(fd, fi.Size())
		avail := memAvailableBytes()
		budget := readaheadBudget(dataBytes, avail)
		if budget <= 0 {
			log.Printf("[perf] %s memWarm skip (data=%dMiB memAvail=%dMiB) — resume demand-pages as before",
				sandboxID, dataBytes>>20, avail>>20)
			return
		}

		t0 := time.Now()
		var warmed int64
		for _, e := range exts {
			if warmed >= budget {
				break
			}
			for off, end := e.off, e.off+e.length; off < end && warmed < budget; {
				chunk := warmMemoryImageChunk
				if rem := end - off; chunk > rem {
					chunk = rem
				}
				if rem := budget - warmed; chunk > rem {
					chunk = rem
				}
				// Async kernel readahead over [off, off+chunk); returns at once.
				_ = unix.Fadvise(fd, off, chunk, unix.FADV_WILLNEED)
				off += chunk
				warmed += chunk
			}
		}
		log.Printf("[perf] %s memWarm willneed=%dMiB (data=%dMiB extents=%d memAvail=%dMiB) issued in %dms",
			sandboxID, warmed>>20, dataBytes>>20, len(exts), avail>>20, time.Since(t0).Milliseconds())
	}()
}
