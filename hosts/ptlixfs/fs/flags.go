package fs

import "syscall"

// rejectDirectIO refuses O_DIRECT.
//
// O_DIRECT asks the kernel to bypass the page cache and hand the device the
// caller's buffer. ptlixfs has no device: every read is a whole-row SELECT and
// every write a whole-row UPDATE through an HTTP daemon, always buffered in
// this process. Accepting the flag would mean accepting a promise we cannot
// keep, so we return EINVAL, which is what open(2) documents for a file whose
// backing store cannot support direct I/O.
func rejectDirectIO(flags uint32) syscall.Errno {
	if oDirectFlag != 0 && flags&uint32(oDirectFlag) != 0 {
		return syscall.EINVAL
	}
	return 0
}
