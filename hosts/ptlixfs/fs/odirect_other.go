//go:build !linux

package fs

import "syscall"

// O_DIRECT does not exist on this platform; the constant is only used to
// recognise and refuse the flag, and a zero mask never matches.
const oDirectFlag = 0

// Darwin has no ENODATA; ENOATTR is the equivalent.
const xattrNoData = syscall.ENOATTR
