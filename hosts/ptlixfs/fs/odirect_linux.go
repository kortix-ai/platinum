//go:build linux

package fs

import "syscall"

const oDirectFlag = syscall.O_DIRECT

// xattrNoData is the errno for "attribute does not exist".
const xattrNoData = syscall.ENODATA
