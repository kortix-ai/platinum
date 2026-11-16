//go:build linux

package main

import (
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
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

// warmDataExtents reads only the allocated byte ranges of f, so they land in the
// page cache, and returns the bytes read. ok is false when the filesystem cannot
// report holes (SEEK_DATA answers EINVAL); the caller then reads the whole file.
// A file that is all hole (SEEK_DATA answers ENXIO at 0) reads nothing.
func warmDataExtents(f *os.File, size int64) (read int64, ok bool) {
	return warmDataExtentsAdvised(f, size, unix.Fadvise)
}

// Advice applies only to this warm's private file description. It neither
// substitutes for synchronous reads nor changes which extents must be resident.
// Unsupported advice leaves the original sendfile/ReadAt path intact.
func warmDataExtentsAdvised(f *os.File, size int64, advise func(int, int64, int64, int) error) (read int64, ok bool) {
	fd := int(f.Fd())
	if _, err := unix.Seek(fd, 0, unix.SEEK_DATA); err != nil && err != unix.ENXIO {
		return 0, false
	}
	exts, _ := dataExtents(fd, size)
	if len(exts) > 0 {
		_ = advise(fd, 0, size, unix.FADV_SEQUENTIAL)
	}
	// sendfile obtains the source's pages synchronously, but passes them to
	// /dev/null inside the kernel instead of copying every data byte into a
	// userspace buffer. Keep this descriptor local to the warm: no shared file
	// offset or reader survives the readiness boundary. Unsupported filesystems
	// or kernels still take the original ReadAt path below.
	sink, _ := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if sink != nil {
		defer sink.Close()
	}
	var buf []byte
	for _, e := range exts {
		off, end := e.off, e.off+e.length
		if sink != nil {
			n := warmExtentSendfile(int(sink.Fd()), fd, off, e.length, unix.Sendfile)
			read += n
			off += n
		}
		if off < end && buf == nil {
			buf = make([]byte, 4<<20)
		}
		for off < end {
			n := int64(len(buf))
			if rem := end - off; rem < n {
				n = rem
			}
			m, err := f.ReadAt(buf[:n], off)
			read += int64(m)
			if m <= 0 || (err != nil && err != io.EOF) {
				break
			}
			off += int64(m)
		}
	}
	return read, true
}

// warmExtentSendfile returns only completed bytes from [off, off+length).
// A short transfer continues at the first incomplete byte; an unsupported
// operation, EOF or any other failure leaves the remainder for ReadAt. The
// explicit offset must not disturb SEEK_DATA/SEEK_HOLE's file position.
func warmExtentSendfile(dstFD, srcFD int, off, length int64, send func(int, int, *int64, int) (int, error)) int64 {
	var read int64
	for read < length {
		n := int64(4 << 20)
		if rem := length - read; n > rem {
			n = rem
		}
		pos := off + read
		m, err := send(dstFD, srcFD, &pos, int(n))
		if m > 0 {
			read += int64(m)
		}
		if err == unix.EINTR {
			continue
		}
		if m <= 0 || err != nil {
			break
		}
	}
	return read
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
//
// At the IDLE I/O class (PT_RESUME_WARM_IDLE_IO=0 keeps the default class). The
// readahead runs while the guest is waking: its demand faults read the same
// image through the UFFD handler, and they must not queue behind the bulk read.
// That bulk read is the WHOLE image's data, and images grow with what a guest
// ever touched: prod 2026-11-03, one tenant's 12 GiB boxes resumed with 11-12
// GB images on hosts whose data array was 99.9% busy, and their guest_ready went
// 199 -> 293 ms p50 within the hour (resume total 381 -> 475). The readahead is
// queued by FADV_WILLNEED in this thread, so its bios carry this thread's class.
func warmStopSnapMemoryAsync(sandboxID, snapDir string) {
	go func() {
		if resumeWarmIdleIO() {
			_, unlock := ioprioSetIdleSelf()
			defer unlock()
		}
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

// resumeWarmIdleIO: the resume readahead runs at the idle I/O class unless
// PT_RESUME_WARM_IDLE_IO=0 (a per-host kill switch, no redeploy).
func resumeWarmIdleIO() bool {
	return strings.TrimSpace(os.Getenv("PT_RESUME_WARM_IDLE_IO")) != "0"
}
