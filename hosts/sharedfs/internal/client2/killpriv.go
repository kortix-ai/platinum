package client2

// HANDLE_KILLPRIV_V2 (exp "killpriv"): the kernel no longer clears suid/sgid
// itself (no getattr before a chown, security.capability read once per inode
// instead of per write); it tells the server when to, and the server must:
//   - WRITE with FUSE_WRITE_KILL_SUIDGID (a write by a caller without
//     CAP_FSETID to a file with suid, or sgid+group-exec): drop them;
//   - OPEN with FUSE_OPEN_KILL_SUIDGID (O_TRUNC): the same;
//   - SETATTR with FATTR_KILL_SUIDGID (truncate): the same;
//   - SETATTR changing uid or gid of a non-directory: always drop suid,
//     and sgid when group-exec is set (Linux chown semantics).
// The kill is done as a mode change through the same node code, so local-
// class files and shared files behave alike.

import (
	"syscall"

	"github.com/hanwen/go-fuse/v2/fuse"
)

type killprivRaw struct {
	fuse.RawFileSystem
}

// killedMode: mode with suid dropped, and sgid when group-exec is set.
func killedMode(mode uint32) (uint32, bool) {
	m := mode
	if m&syscall.S_ISUID != 0 {
		m &^= syscall.S_ISUID
	}
	if m&(syscall.S_ISGID|syscall.S_IXGRP) == syscall.S_ISGID|syscall.S_IXGRP {
		m &^= syscall.S_ISGID
	}
	return m, m != mode
}

func (r *killprivRaw) kill(cancel <-chan struct{}, h *fuse.InHeader) {
	var a fuse.AttrOut
	if st := r.RawFileSystem.GetAttr(cancel, &fuse.GetAttrIn{InHeader: *h}, &a); !st.Ok() {
		return
	}
	if a.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return
	}
	m, ok := killedMode(a.Mode & 0o7777)
	if !ok {
		return
	}
	in := &fuse.SetAttrIn{}
	in.InHeader = *h
	// Kernel-mandated SUID/SGID strip after an authorized non-owner write:
	// run as root so nodefperm's setattrCheck does not reject it with EPERM.
	in.InHeader.Uid = 0
	in.InHeader.Gid = 0
	in.Valid = fuse.FATTR_MODE
	in.Mode = m
	var out fuse.AttrOut
	r.RawFileSystem.SetAttr(cancel, in, &out)
}

func (r *killprivRaw) Write(cancel <-chan struct{}, in *fuse.WriteIn, data []byte) (uint32, fuse.Status) {
	if in.WriteFlags&fuse.WRITE_KILL_SUIDGID != 0 {
		r.kill(cancel, &in.InHeader)
	}
	return r.RawFileSystem.Write(cancel, in, data)
}

func (r *killprivRaw) Open(cancel <-chan struct{}, in *fuse.OpenIn, out *fuse.OpenOut) fuse.Status {
	if in.Mode&fuse.OPEN_KILL_SUIDGID != 0 {
		r.kill(cancel, &in.InHeader)
	}
	return r.RawFileSystem.Open(cancel, in, out)
}

func (r *killprivRaw) SetAttr(cancel <-chan struct{}, in *fuse.SetAttrIn, out *fuse.AttrOut) fuse.Status {
	chown := in.Valid&(fuse.FATTR_UID|fuse.FATTR_GID) != 0
	killOnly := !chown && in.Valid&fuse.FATTR_KILL_SUIDGID != 0 && in.Valid&fuse.FATTR_MODE == 0
	if killOnly {
		// Authorize the caller's setattr (e.g., truncate) first, then strip
		// SUID/SGID as root so non-owner truncates do not EPERM in nodefperm.
		st := r.RawFileSystem.SetAttr(cancel, in, out)
		if st.Ok() && out.Attr.Mode&syscall.S_IFMT == syscall.S_IFREG {
			if m, ok := killedMode(out.Attr.Mode & 0o7777); ok {
				r.kill(cancel, &in.InHeader)
				out.Attr.Mode = (out.Attr.Mode &^ 0o7777) | m
			}
		}
		return st
	}
	if chown && in.Valid&fuse.FATTR_MODE == 0 {
		var a fuse.AttrOut
		if st := r.RawFileSystem.GetAttr(cancel, &fuse.GetAttrIn{InHeader: in.InHeader}, &a); st.Ok() &&
			a.Mode&syscall.S_IFMT == syscall.S_IFREG {
			if m, ok := killedMode(a.Mode & 0o7777); ok {
				in.Valid |= fuse.FATTR_MODE
				in.Mode = m
			}
		}
	}
	return r.RawFileSystem.SetAttr(cancel, in, out)
}
