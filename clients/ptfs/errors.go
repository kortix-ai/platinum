package main

import (
	"context"
	"errors"
	"os"
	"syscall"
)

// errnoOf maps a files-API refusal (or a local error) to the errno a
// program on the mount sees. The API's codes are the contract; the HTTP
// status is the fallback.
func errnoOf(err error) syscall.Errno {
	if err == nil {
		return 0
	}
	var en syscall.Errno
	if errors.As(err, &en) {
		return en
	}
	var ae *APIError
	if errors.As(err, &ae) {
		switch ae.Code {
		case "path_not_found", "volume_not_found":
			return syscall.ENOENT
		case "path_exists":
			return syscall.EEXIST
		case "not_empty":
			return syscall.ENOTEMPTY
		case "not_a_directory":
			return syscall.ENOTDIR
		case "is_a_directory":
			return syscall.EISDIR
		case "quota_exceeded", "volume_full":
			return syscall.ENOSPC
		case "file_too_large", "payload_too_large":
			return syscall.EFBIG
		case "insufficient_scope":
			return syscall.EROFS
		case "block_unsupported", "sharedfs_unsupported", "not_found":
			// not_found: an API without the route (one older than this ptfs)
			return syscall.ENOTSUP
		case "read_point_gone", "precondition_failed":
			return syscall.ESTALE
		case "bad_request":
			return syscall.EINVAL
		case "too_many_requests", "rate_limited":
			return syscall.EAGAIN
		}
		switch {
		case ae.Status == 401 || ae.Status == 403:
			return syscall.EACCES
		case ae.Status == 404:
			return syscall.ENOENT
		case ae.Status == 409:
			return syscall.EEXIST
		case ae.Status == 413:
			return syscall.EFBIG
		case ae.Status == 507:
			return syscall.ENOSPC
		}
		return syscall.EIO
	}
	switch {
	case errors.Is(err, os.ErrNotExist):
		return syscall.ENOENT
	case errors.Is(err, os.ErrExist):
		return syscall.EEXIST
	case errors.Is(err, os.ErrPermission):
		return syscall.EACCES
	case errors.Is(err, context.Canceled):
		return syscall.EINTR
	}
	return syscall.EIO
}

// pathErr wraps an error for the NFS front end, whose library reads
// os.IsNotExist and friends: the errno travels inside.
func pathErr(op, p string, err error) error {
	if err == nil {
		return nil
	}
	e := errnoOf(err)
	if e == syscall.EIO {
		logf("%s %s: %v", op, p, err)
	}
	return &os.PathError{Op: op, Path: p, Err: e}
}
