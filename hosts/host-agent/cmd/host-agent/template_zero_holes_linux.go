//go:build linux

package main

import (
	"bytes"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

// punchZeroPageRuns turns runs of all-zero pages inside path's data extents
// into holes and reports the data pages it read, the pages it punched and the
// runs. A run is punched when it is minRun pages or longer, or when it touches
// either end of its extent (on a 4 KiB-block file system, the hosts' XFS, it
// then shrinks the extent instead of splitting it, so the image gains no extent
// for a short run). A page holding any non-zero byte is never touched, so the
// file reads back identically. At deadline it stops with what it has done
// (Partial); an error leaves the runs punched so far, each of which reads back
// as the zeros it held.
func punchZeroPageRuns(path string, minRun int64, deadline time.Time) (zeroHolesResult, error) {
	var res zeroHolesResult
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return res, err
	}
	defer f.Close()
	fd := int(f.Fd())
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return res, err
	}
	size := st.Size - st.Size%zeroHolesPage // whole pages only
	zero := make([]byte, zeroHolesPage)
	buf := make([]byte, 1<<20)
	for off := int64(0); off < size; {
		s, err := unix.Seek(fd, off, unix.SEEK_DATA)
		if err == unix.ENXIO {
			break // no data past off
		} else if err != nil {
			return res, err
		}
		e, err := unix.Seek(fd, s, unix.SEEK_HOLE)
		if err != nil {
			return res, err
		}
		next := e
		// Whole pages only: a file system with blocks under a page may report
		// an extent that starts or ends inside one.
		s -= s % zeroHolesPage
		if e > size {
			e = size
		}
		e -= e % zeroHolesPage
		run := int64(-1)
		flush := func(end int64) error {
			if run < 0 {
				return nil
			}
			start := run
			run = -1
			if n := (end - start) / zeroHolesPage; n < minRun && start != s && end != e {
				return nil
			}
			if err := unix.Fallocate(fd, unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, start, end-start); err != nil {
				return err
			}
			res.PunchedPages += (end - start) / zeroHolesPage
			res.Runs++
			return nil
		}
		for pos := s; pos < e; {
			if time.Now().After(deadline) {
				res.Partial = true
				return res, nil
			}
			n := int64(len(buf))
			if e-pos < n {
				n = e - pos
			}
			n -= n % zeroHolesPage
			if n <= 0 {
				break
			}
			if _, err := f.ReadAt(buf[:n], pos); err != nil {
				return res, err
			}
			for b := int64(0); b < n; b += zeroHolesPage {
				res.DataPages++
				if bytes.Equal(buf[b:b+zeroHolesPage], zero) {
					if run < 0 {
						run = pos + b
					}
				} else if err := flush(pos + b); err != nil {
					return res, err
				}
			}
			pos += n
		}
		if err := flush(e); err != nil {
			return res, err
		}
		if next <= off {
			next = off + zeroHolesPage
		}
		off = next
	}
	return res, nil
}
