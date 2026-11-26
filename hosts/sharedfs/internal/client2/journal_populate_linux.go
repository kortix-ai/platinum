package client2

import "golang.org/x/sys/unix"

// populate pre-faults a mapped journal region writable in one call
// (MADV_POPULATE_WRITE, Linux 5.14+), so appending lines does not take a
// page fault per 4 KiB page. Best effort: older kernels just fault lazily.
func populate(b []byte) {
	if len(b) > 0 {
		unix.Madvise(b, 23 /* MADV_POPULATE_WRITE */)
	}
}
