//go:build linux

package main

import (
	"archive/tar"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const juicefsFileGatewaySupported = true

// Every lookup below a pinned descriptor. NO_XDEV additionally refuses a
// mount point planted inside the volume by anything with that power.
const juicefsGatewayResolve = unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV

// juicefsGatewayOpenLive pins orgs/<org>/volumes/<vol>/live below the
// root-configured mount. The caller owns the returned descriptor.
func juicefsGatewayOpenLive(c juicefsConfig, orgID, volumeID string) (int, error) {
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return -1, gatewayErr(http.StatusServiceUnavailable, "host_unavailable", "JuiceFS mount root is unavailable")
	}
	defer unix.Close(rootFD)
	fd, err := unix.Openat2(rootFD, strings.Join([]string{"orgs", orgID, "volumes", volumeID, "live"}, "/"), &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: juicefsGatewayResolve,
	})
	if errors.Is(err, unix.ENOENT) {
		return -1, gatewayErr(http.StatusNotFound, "volume_not_found", "volume directory does not exist on the filesystem")
	}
	if err != nil {
		return -1, gatewayErr(http.StatusServiceUnavailable, "host_unavailable", "volume directory is unavailable or unsafe")
	}
	return fd, nil
}

// juicefsGatewayFsErr turns a syscall failure into the gateway's error shape.
// Only stable codes leave; the errno itself is never reflected.
func juicefsGatewayFsErr(err error, what string) error {
	var ge *juicefsGatewayError
	if errors.As(err, &ge) {
		return err
	}
	switch {
	case errors.Is(err, unix.ENOENT):
		return gatewayErr(http.StatusNotFound, "not_found", what+" not found")
	case errors.Is(err, unix.ELOOP), errors.Is(err, unix.EXDEV):
		return gatewayErr(http.StatusBadRequest, "path_unsafe", what+" resolves through a symbolic link or leaves the volume")
	case errors.Is(err, unix.ENOTDIR):
		return gatewayErr(http.StatusConflict, "not_a_directory", "a path component is not a directory")
	case errors.Is(err, unix.EISDIR):
		return gatewayErr(http.StatusConflict, "is_directory", what+" is a directory")
	case errors.Is(err, unix.ENOTEMPTY), errors.Is(err, unix.EEXIST):
		return gatewayErr(http.StatusConflict, "not_empty", what+" is not empty")
	case errors.Is(err, unix.EDQUOT), errors.Is(err, unix.ENOSPC):
		return gatewayErr(http.StatusInsufficientStorage, "quota_exceeded", "the volume's byte or inode quota is exhausted")
	case errors.Is(err, unix.ENAMETOOLONG):
		return gatewayErr(http.StatusBadRequest, "path_invalid", "path component is too long")
	case errors.Is(err, unix.EACCES), errors.Is(err, unix.EPERM), errors.Is(err, unix.EROFS):
		return gatewayErr(http.StatusConflict, "not_permitted", what+" cannot be modified")
	}
	return gatewayErr(http.StatusInternalServerError, "io_error", "file operation failed")
}

// openDirBeneath opens an existing directory at parts below dirFD. An empty
// parts list duplicates dirFD so every caller closes what it receives.
func openDirBeneath(dirFD int, parts []string) (int, error) {
	if len(parts) == 0 {
		fd, err := unix.Openat2(dirFD, ".", &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: juicefsGatewayResolve})
		return fd, err
	}
	return unix.Openat2(dirFD, strings.Join(parts, "/"), &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: juicefsGatewayResolve,
	})
}

// mkdirAllBeneathFD creates each missing component one descriptor at a time
// and returns the innermost directory. A component that exists as anything
// other than a directory is exists_not_directory; a symlink is path_unsafe.
func mkdirAllBeneathFD(dirFD int, parts []string, owner *unix.Stat_t) (int, error) {
	cur, err := openDirBeneath(dirFD, nil)
	if err != nil {
		return -1, err
	}
	for _, part := range parts {
		mkErr := unix.Mkdirat(cur, part, 0o755)
		if mkErr != nil && !errors.Is(mkErr, unix.EEXIST) {
			_ = unix.Close(cur)
			return -1, mkErr
		}
		next, err := unix.Openat2(cur, part, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: juicefsGatewayResolve})
		if err != nil {
			_ = unix.Close(cur)
			if errors.Is(err, unix.ENOTDIR) {
				return -1, gatewayErr(http.StatusConflict, "exists_not_directory", "a path component exists and is not a directory")
			}
			return -1, err
		}
		if mkErr == nil {
			juicefsGatewayInheritOwner(next, owner)
		}
		_ = unix.Close(cur)
		cur = next
	}
	return cur, nil
}

// juicefsGatewayInheritOwner gives a newly created entry the owner of the
// volume's live directory, so a gateway upload is writable by whatever
// identity the sandboxes already use there. Root-owned roots need nothing.
func juicefsGatewayInheritOwner(fd int, owner *unix.Stat_t) {
	if owner == nil || (owner.Uid == 0 && owner.Gid == 0) {
		return
	}
	_ = unix.Fchown(fd, int(owner.Uid), int(owner.Gid))
}

func juicefsGatewayTempName() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return juicefsGatewayTempPrefix + hex.EncodeToString(b[:])
}

// juicefsGatewayWriteAt atomically replaces parentFD/name with exactly size
// bytes from body: temp file O_EXCL|O_NOFOLLOW, exact copy, optional fsync,
// renameat, then a best-effort fsync of the parent. On any failure the temp
// file is unlinked, so an interrupted upload leaves nothing behind.
func juicefsGatewayWriteAt(parentFD int, name string, body io.Reader, size int64, durable, requireEOF bool, owner *unix.Stat_t) error {
	var st unix.Stat_t
	if err := unix.Fstatat(parentFD, name, &st, unix.AT_SYMLINK_NOFOLLOW); err == nil {
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFDIR:
			return gatewayErr(http.StatusConflict, "is_directory", "target path is a directory")
		case unix.S_IFLNK:
			return gatewayErr(http.StatusBadRequest, "path_unsafe", "target path is a symbolic link")
		}
	} else if !errors.Is(err, unix.ENOENT) {
		return juicefsGatewayFsErr(err, "target")
	}
	tmp := juicefsGatewayTempName()
	fd, err := unix.Openat2(parentFD, tmp, &unix.OpenHow{
		Flags:   unix.O_WRONLY | unix.O_CREAT | unix.O_EXCL | unix.O_NOFOLLOW | unix.O_CLOEXEC,
		Mode:    0o644,
		Resolve: juicefsGatewayResolve,
	})
	if err != nil {
		return juicefsGatewayFsErr(err, "upload")
	}
	f := os.NewFile(uintptr(fd), "juicefs-gateway-upload")
	juicefsGatewayInheritOwner(fd, owner)
	fail := func(e error) error {
		_ = f.Close()
		_ = unix.Unlinkat(parentFD, tmp, 0)
		return e
	}
	n, copyErr := io.CopyN(f, body, size)
	if copyErr != nil {
		if errors.Is(copyErr, unix.EDQUOT) || errors.Is(copyErr, unix.ENOSPC) {
			return fail(juicefsGatewayFsErr(copyErr, "upload"))
		}
		var pe *os.PathError
		if errors.As(copyErr, &pe) {
			return fail(juicefsGatewayFsErr(pe.Err, "upload"))
		}
		return fail(gatewayErr(http.StatusBadRequest, "payload_mismatch", "request body ended after "+strconv.FormatInt(n, 10)+" of "+strconv.FormatInt(size, 10)+" declared bytes"))
	}
	if requireEOF {
		var probe [1]byte
		if extra, _ := io.ReadFull(body, probe[:]); extra > 0 {
			return fail(gatewayErr(http.StatusBadRequest, "payload_mismatch", "request body is longer than its declared length"))
		}
	}
	if durable {
		if err := f.Sync(); err != nil {
			return fail(juicefsGatewayFsErr(errors.Unwrap(err), "upload"))
		}
	}
	if err := f.Close(); err != nil {
		_ = unix.Unlinkat(parentFD, tmp, 0)
		inner := errors.Unwrap(err)
		if inner == nil {
			inner = err
		}
		return juicefsGatewayFsErr(inner, "upload")
	}
	if err := unix.Renameat(parentFD, tmp, parentFD, name); err != nil {
		_ = unix.Unlinkat(parentFD, tmp, 0)
		return juicefsGatewayFsErr(err, "target")
	}
	if durable {
		_ = unix.Fsync(parentFD)
	}
	return nil
}

type juicefsGatewayEntry struct {
	Name    string `json:"name"`
	Type    string `json:"type"`
	Size    int64  `json:"size"`
	MtimeMs int64  `json:"mtime_ms"`
	Mode    uint32 `json:"mode"`
}

func juicefsGatewayType(mode uint32) string {
	switch mode & unix.S_IFMT {
	case unix.S_IFREG:
		return "file"
	case unix.S_IFDIR:
		return "directory"
	case unix.S_IFLNK:
		return "symlink"
	}
	return "other"
}

func juicefsGatewayEntryFromStat(name string, st *unix.Stat_t) juicefsGatewayEntry {
	return juicefsGatewayEntry{
		Name: name, Type: juicefsGatewayType(st.Mode), Size: st.Size,
		MtimeMs: st.Mtim.Sec*1000 + st.Mtim.Nsec/1_000_000, Mode: st.Mode & 0o7777,
	}
}

// juicefsGatewayReadDir returns the sorted names in dirFD, skipping temp
// uploads and multipart staging files, sweeping any abandoned long enough.
func juicefsGatewayReadDir(dirFD int) ([]string, error) {
	dup, err := unix.Openat2(dirFD, ".", &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: juicefsGatewayResolve})
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(dup), "juicefs-gateway-dir")
	names, err := f.Readdirnames(-1)
	_ = f.Close()
	if err != nil {
		return nil, err
	}
	out := names[:0]
	for _, name := range names {
		maxAge := time.Duration(0)
		switch {
		case strings.HasPrefix(name, juicefsGatewayTempPrefix):
			maxAge = juicefsGatewayTempMaxAge
		case strings.HasPrefix(name, juicefsGatewayMultipartPrefix):
			maxAge = juicefsGatewayMultipartMaxAge
		}
		if maxAge > 0 {
			var st unix.Stat_t
			if unix.Fstatat(dirFD, name, &st, unix.AT_SYMLINK_NOFOLLOW) == nil && st.Mode&unix.S_IFMT == unix.S_IFREG &&
				time.Since(time.Unix(st.Mtim.Sec, st.Mtim.Nsec)) > maxAge {
				_ = unix.Unlinkat(dirFD, name, 0)
			}
			continue
		}
		out = append(out, name)
	}
	sort.Strings(out)
	return out, nil
}

// juicefsGatewayRemoveTree removes parentFD/name recursively by descriptor and
// counts the non-directory entries it unlinked. A symlink is removed as a
// leaf; no directory is ever entered through one.
func juicefsGatewayRemoveTree(parentFD int, name string) (int64, error) {
	fd, err := unix.Openat2(parentFD, name, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: juicefsGatewayResolve})
	if err != nil {
		return 0, err
	}
	f := os.NewFile(uintptr(fd), "juicefs-gateway-rmtree")
	names, err := f.Readdirnames(-1)
	if err != nil {
		_ = f.Close()
		return 0, err
	}
	var removed int64
	for _, child := range names {
		var st unix.Stat_t
		if err := unix.Fstatat(fd, child, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			if errors.Is(err, unix.ENOENT) {
				continue
			}
			_ = f.Close()
			return removed, err
		}
		if st.Mode&unix.S_IFMT == unix.S_IFDIR {
			n, err := juicefsGatewayRemoveTree(fd, child)
			removed += n
			if err != nil {
				_ = f.Close()
				return removed, err
			}
			continue
		}
		if err := unix.Unlinkat(fd, child, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			_ = f.Close()
			return removed, err
		}
		removed++
	}
	_ = f.Close()
	if err := unix.Unlinkat(parentFD, name, unix.AT_REMOVEDIR); err != nil {
		return removed, err
	}
	return removed, nil
}

func splitParent(parts []string) ([]string, string) {
	return parts[:len(parts)-1], parts[len(parts)-1]
}

func juicefsGatewayDeclaredLength(r *http.Request) (int64, error) {
	raw := r.Header.Get("X-Pt-Content-Length")
	if raw == "" {
		if r.ContentLength < 0 {
			return 0, gatewayErr(http.StatusLengthRequired, "length_required", "a declared content length is required")
		}
		return r.ContentLength, nil
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return 0, gatewayErr(http.StatusBadRequest, "length_invalid", "invalid declared content length")
	}
	return n, nil
}

func juicefsFileGatewayServe(w http.ResponseWriter, r *http.Request, c juicefsConfig, orgID, volumeID, op string) {
	if juicefsGatewayLifecycleOps[op] {
		juicefsGatewayLifecycleServe(w, r, c, orgID, volumeID, op)
		return
	}
	liveFD, err := juicefsGatewayOpenLive(c, orgID, volumeID)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	defer unix.Close(liveFD)
	juicefsGatewayServeAt(w, r, liveFD, op)
}

// juicefsGatewayServeAt performs one operation below an already pinned live
// directory. Split from the handler so the confinement tests can drive it
// against a temporary directory.
func juicefsGatewayServeAt(w http.ResponseWriter, r *http.Request, liveFD int, op string) {
	q := r.URL.Query()
	var owner unix.Stat_t
	if err := unix.Fstat(liveFD, &owner); err != nil {
		writeGatewayError(w, gatewayErr(http.StatusServiceUnavailable, "host_unavailable", "volume directory is unavailable"))
		return
	}
	switch op {
	case "put":
		parts, err := juicefsGatewayPathParts(q.Get("path"), false)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		size, err := juicefsGatewayDeclaredLength(r)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		dir, name := splitParent(parts)
		parentFD, err := mkdirAllBeneathFD(liveFD, dir, &owner)
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "parent directory"))
			return
		}
		defer unix.Close(parentFD)
		if err := juicefsGatewayWriteAt(parentFD, name, r.Body, size, true, true, &owner); err != nil {
			writeGatewayError(w, err)
			return
		}
		writeGatewayJSON(w, http.StatusCreated, map[string]any{"size": size})

	case "get":
		parts, err := juicefsGatewayPathParts(q.Get("path"), false)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		fd, err := unix.Openat2(liveFD, strings.Join(parts, "/"), &unix.OpenHow{
			Flags:   unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC,
			Resolve: juicefsGatewayResolve,
		})
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "file"))
			return
		}
		f := os.NewFile(uintptr(fd), "juicefs-gateway-download")
		defer f.Close()
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "file"))
			return
		}
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFREG:
		case unix.S_IFDIR:
			writeGatewayError(w, gatewayErr(http.StatusConflict, "is_directory", "path is a directory"))
			return
		default:
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "not_regular_file", "path is not a regular file"))
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.FormatInt(st.Size, 10))
		w.Header().Set("X-Pt-Mtime-Ms", strconv.FormatInt(st.Mtim.Sec*1000+st.Mtim.Nsec/1_000_000, 10))
		w.WriteHeader(http.StatusOK)
		if _, err := io.CopyN(w, f, st.Size); err != nil {
			log.Printf("[volume-files] download interrupted: %v", err)
		}

	case "stat":
		parts, err := juicefsGatewayPathParts(q.Get("path"), true)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		var st unix.Stat_t
		name := ""
		if len(parts) == 0 {
			err = unix.Fstat(liveFD, &st)
		} else {
			dir, base := splitParent(parts)
			name = base
			var parentFD int
			parentFD, err = openDirBeneath(liveFD, dir)
			if err == nil {
				err = unix.Fstatat(parentFD, base, &st, unix.AT_SYMLINK_NOFOLLOW)
				_ = unix.Close(parentFD)
			}
		}
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "path"))
			return
		}
		writeGatewayJSON(w, http.StatusOK, juicefsGatewayEntryFromStat(name, &st))

	case "list":
		parts, err := juicefsGatewayPathParts(q.Get("path"), true)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		limit := 100
		if raw := q.Get("limit"); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n >= 1 && n <= 1000 {
				limit = n
			}
		}
		cursor := q.Get("cursor")
		dirFD, err := openDirBeneath(liveFD, parts)
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "directory"))
			return
		}
		defer unix.Close(dirFD)
		names, err := juicefsGatewayReadDir(dirFD)
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "directory"))
			return
		}
		start := 0
		if cursor != "" {
			start = sort.SearchStrings(names, cursor)
			if start < len(names) && names[start] == cursor {
				start++
			}
		}
		entries := make([]juicefsGatewayEntry, 0, limit)
		next := ""
		for i := start; i < len(names); i++ {
			if len(entries) == limit {
				next = entries[len(entries)-1].Name
				break
			}
			var st unix.Stat_t
			if err := unix.Fstatat(dirFD, names[i], &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
				continue // removed while listing
			}
			entries = append(entries, juicefsGatewayEntryFromStat(names[i], &st))
		}
		writeGatewayJSON(w, http.StatusOK, map[string]any{"entries": entries, "next_cursor": next})

	case "mkdir":
		parts, err := juicefsGatewayPathParts(q.Get("path"), false)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		fd, err := mkdirAllBeneathFD(liveFD, parts, &owner)
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "directory"))
			return
		}
		_ = unix.Close(fd)
		writeGatewayJSON(w, http.StatusCreated, map[string]any{"type": "directory"})

	case "delete":
		parts, err := juicefsGatewayPathParts(q.Get("path"), true)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		if len(parts) == 0 {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "root_refused", "the volume root cannot be deleted"))
			return
		}
		recursive := q.Get("recursive") == "1"
		dir, name := splitParent(parts)
		parentFD, err := openDirBeneath(liveFD, dir)
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "path"))
			return
		}
		defer unix.Close(parentFD)
		var st unix.Stat_t
		if err := unix.Fstatat(parentFD, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "path"))
			return
		}
		var deleted int64
		if st.Mode&unix.S_IFMT == unix.S_IFDIR {
			if recursive {
				deleted, err = juicefsGatewayRemoveTree(parentFD, name)
			} else {
				err = unix.Unlinkat(parentFD, name, unix.AT_REMOVEDIR)
				deleted = 1
			}
		} else {
			err = unix.Unlinkat(parentFD, name, 0)
			deleted = 1
		}
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "directory"))
			return
		}
		writeGatewayJSON(w, http.StatusOK, map[string]any{"deleted": deleted})

	case "copy", "move":
		src, err := juicefsGatewayPathParts(q.Get("source"), false)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		dst, err := juicefsGatewayPathParts(q.Get("destination"), false)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		if op == "copy" {
			juicefsGatewayCopy(w, liveFD, src, dst, &owner)
		} else {
			juicefsGatewayMove(w, liveFD, src, dst, &owner)
		}

	case "archive-put":
		juicefsGatewayArchivePut(w, r, liveFD, &owner)

	case "archive-get":
		juicefsGatewayArchiveGet(w, r, liveFD)

	case "mpu-create", "mpu-part", "mpu-complete", "mpu-abort":
		juicefsGatewayMultipartServe(w, r, liveFD, op, &owner)

	default:
		juicefsGatewayV3Serve(w, r, liveFD, op, &owner)
	}
}

func juicefsGatewayCopy(w http.ResponseWriter, liveFD int, src, dst []string, owner *unix.Stat_t) {
	fd, err := unix.Openat2(liveFD, strings.Join(src, "/"), &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC,
		Resolve: juicefsGatewayResolve,
	})
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "source"))
		return
	}
	f := os.NewFile(uintptr(fd), "juicefs-gateway-copy-source")
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "source"))
		return
	}
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFREG:
	case unix.S_IFDIR:
		writeGatewayError(w, gatewayErr(http.StatusConflict, "is_directory", "source is a directory; only files can be copied"))
		return
	default:
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "not_regular_file", "source is not a regular file"))
		return
	}
	dir, name := splitParent(dst)
	parentFD, err := mkdirAllBeneathFD(liveFD, dir, owner)
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "destination parent"))
		return
	}
	defer unix.Close(parentFD)
	if err := juicefsGatewayWriteAt(parentFD, name, f, st.Size, true, false, owner); err != nil {
		var ge *juicefsGatewayError
		if errors.As(err, &ge) && ge.code == "payload_mismatch" {
			err = gatewayErr(http.StatusConflict, "source_changed", "source changed size while it was copied")
		}
		writeGatewayError(w, err)
		return
	}
	writeGatewayJSON(w, http.StatusCreated, map[string]any{"size": st.Size})
}

func juicefsGatewayMove(w http.ResponseWriter, liveFD int, src, dst []string, owner *unix.Stat_t) {
	if len(dst) >= len(src) {
		inside := true
		for i := range src {
			if src[i] != dst[i] {
				inside = false
				break
			}
		}
		if inside {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "invalid_move", "destination is the source or inside it"))
			return
		}
	}
	sdir, sname := splitParent(src)
	srcParent, err := openDirBeneath(liveFD, sdir)
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "source"))
		return
	}
	defer unix.Close(srcParent)
	var st unix.Stat_t
	if err := unix.Fstatat(srcParent, sname, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "source"))
		return
	}
	if st.Mode&unix.S_IFMT == unix.S_IFLNK {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "path_unsafe", "source is a symbolic link"))
		return
	}
	ddir, dname := splitParent(dst)
	dstParent, err := mkdirAllBeneathFD(liveFD, ddir, owner)
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "destination parent"))
		return
	}
	defer unix.Close(dstParent)
	if err := unix.Renameat2(srcParent, sname, dstParent, dname, 0); err != nil {
		if errors.Is(err, unix.EINVAL) {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "invalid_move", "destination is inside the source"))
			return
		}
		writeGatewayError(w, juicefsGatewayFsErr(err, "destination"))
		return
	}
	_ = unix.Fsync(dstParent)
	writeGatewayJSON(w, http.StatusOK, map[string]any{"type": juicefsGatewayType(st.Mode)})
}

// juicefsGatewayArchiveDirs caches the directory descriptors an archive
// upload creates, so a batch of thousands of files under a handful of
// directories does not re-walk every parent per entry.
type juicefsGatewayArchiveDirs struct {
	base  int
	owner *unix.Stat_t
	fds   map[string]int
}

func (d *juicefsGatewayArchiveDirs) open(parts []string) (int, error) {
	if len(parts) == 0 {
		return d.base, nil
	}
	key := strings.Join(parts, "/")
	if fd, ok := d.fds[key]; ok {
		return fd, nil
	}
	parent, err := d.open(parts[:len(parts)-1])
	if err != nil {
		return -1, err
	}
	fd, err := mkdirAllBeneathFD(parent, parts[len(parts)-1:], d.owner)
	if err != nil {
		return -1, err
	}
	d.fds[key] = fd
	return fd, nil
}

func (d *juicefsGatewayArchiveDirs) close() {
	for _, fd := range d.fds {
		_ = unix.Close(fd)
	}
}

// Archive transfers overlap per-file work. On JuiceFS every close(2) uploads
// the file's data to the object store and every create/rename is a metadata
// round trip, so a tree of small files is latency-bound, not bandwidth-bound:
// extracting (or reading) one file at a time measured ~0.2 s per file on the
// Development fleet. Small entries are buffered and written by a pool;
// larger ones stream inline.
//
// The pool is directory-aware because the kernel serializes creates and
// renames within one directory (the directory inode lock). Buffering entries
// from several directories lets the pool spread across them (measured 25 vs
// 89 ms/file for a 20-directory tree); within one directory the extra workers
// still overlap the object-store uploads, which happen outside that lock.
const (
	juicefsGatewayArchiveWorkers        = 16
	juicefsGatewayArchiveBufferMax      = 1 << 20  // entries at most this large are buffered
	juicefsGatewayArchivePendingBytes   = 64 << 20 // buffered-but-unwritten bytes
	juicefsGatewayArchivePendingEntries = 8192
	juicefsGatewayArchiveReadAhead      = 32
)

type juicefsGatewayArchiveJob struct {
	parentFD int
	name     string
	rel      string // volume-relative path, for a refusal that names it
	data     []byte
}

type juicefsGatewayArchivePool struct {
	mu       sync.Mutex
	cond     *sync.Cond
	queues   map[int][]juicefsGatewayArchiveJob
	busy     map[int]int
	pending  int
	bytes    int64
	inflight int
	closed   bool
	err      error
	files    int64
	written  int64
	wg       sync.WaitGroup
}

func newJuicefsGatewayArchivePool(write func(juicefsGatewayArchiveJob) error) *juicefsGatewayArchivePool {
	p := &juicefsGatewayArchivePool{queues: map[int][]juicefsGatewayArchiveJob{}, busy: map[int]int{}}
	p.cond = sync.NewCond(&p.mu)
	for i := 0; i < juicefsGatewayArchiveWorkers; i++ {
		p.wg.Add(1)
		go func() {
			defer p.wg.Done()
			for {
				job, ok := p.next()
				if !ok {
					return
				}
				err := write(job)
				p.mu.Lock()
				p.busy[job.parentFD]--
				p.inflight--
				if err != nil && p.err == nil {
					p.err = err
				} else if err == nil {
					p.files++
					p.written += int64(len(job.data))
				}
				p.cond.Broadcast()
				p.mu.Unlock()
			}
		}()
	}
	return p
}

// next hands a worker the next job from a directory under its limit.
func (p *juicefsGatewayArchivePool) next() (juicefsGatewayArchiveJob, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for {
		if p.err != nil {
			return juicefsGatewayArchiveJob{}, false
		}
		// The least busy directory with queued work, so the pool spreads
		// across directories before it stacks up inside one.
		best := -1
		for fd, q := range p.queues {
			if len(q) > 0 && (best < 0 || p.busy[fd] < p.busy[best]) {
				best = fd
			}
		}
		if best >= 0 {
			fd, q := best, p.queues[best]
			job := q[0]
			if len(q) == 1 {
				delete(p.queues, fd)
			} else {
				p.queues[fd] = q[1:]
			}
			p.busy[fd]++
			p.inflight++
			p.pending--
			p.bytes -= int64(len(job.data))
			p.cond.Broadcast()
			return job, true
		}
		if p.closed && p.pending == 0 {
			return juicefsGatewayArchiveJob{}, false
		}
		p.cond.Wait()
	}
}

// submit queues a job, waiting while the buffer is full. It returns the
// first write error instead once one has happened.
func (p *juicefsGatewayArchivePool) submit(job juicefsGatewayArchiveJob) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	for p.err == nil && p.pending > 0 && (p.pending >= juicefsGatewayArchivePendingEntries || p.bytes+int64(len(job.data)) > juicefsGatewayArchivePendingBytes) {
		p.cond.Wait()
	}
	if p.err != nil {
		return p.err
	}
	p.queues[job.parentFD] = append(p.queues[job.parentFD], job)
	p.pending++
	p.bytes += int64(len(job.data))
	p.cond.Broadcast()
	return nil
}

// quiesce waits until every queued and running job has finished.
func (p *juicefsGatewayArchivePool) quiesce() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	for p.err == nil && (p.pending > 0 || p.inflight > 0) {
		p.cond.Wait()
	}
	return p.err
}

// close stops the workers after the queue drains (or at the first error)
// and returns that error.
func (p *juicefsGatewayArchivePool) close() error {
	p.mu.Lock()
	p.closed = true
	p.cond.Broadcast()
	p.mu.Unlock()
	p.wg.Wait()
	return p.err
}

func (p *juicefsGatewayArchivePool) counts() (int64, int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.files, p.written
}

func juicefsGatewayArchivePut(w http.ResponseWriter, r *http.Request, liveFD int, owner *unix.Stat_t) {
	q := r.URL.Query()
	parts, err := juicefsGatewayPathParts(q.Get("path"), true)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	size, err := juicefsGatewayDeclaredLength(r)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	baseFD, err := mkdirAllBeneathFD(liveFD, parts, owner)
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "archive destination"))
		return
	}
	defer unix.Close(baseFD)
	dirs := &juicefsGatewayArchiveDirs{base: baseFD, owner: owner, fds: map[string]int{}}
	defer dirs.close()
	body := io.LimitReader(r.Body, size)
	tr := tar.NewReader(body)

	pool := newJuicefsGatewayArchivePool(func(job juicefsGatewayArchiveJob) error {
		return juicefsGatewayWriteAt(job.parentFD, job.name, bytes.NewReader(job.data), int64(len(job.data)), false, false, owner)
	})
	// Inline (large) entries are counted here; the pool counts its own.
	var inlineFiles, inlineBytes, directories int64
	dispatched := map[string]struct{}{}
	report := func(e error) {
		var ge *juicefsGatewayError
		if !errors.As(e, &ge) {
			ge = &juicefsGatewayError{status: http.StatusInternalServerError, code: "io_error", msg: "archive extraction failed"}
		}
		files, written := pool.counts()
		writeGatewayJSON(w, ge.status, map[string]any{
			"error": ge.msg, "code": ge.code,
			"files_written": files + inlineFiles, "directories_written": directories, "bytes_written": written + inlineBytes,
		})
	}
	// fail drains the pool before the directory descriptors close; a write
	// error from the pool happened first and wins.
	fail := func(e error) {
		if perr := pool.close(); perr != nil {
			e = perr
		}
		report(e)
	}
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			fail(gatewayErr(http.StatusBadRequest, "archive_invalid", "request body is not a valid tar archive"))
			return
		}
		name := strings.TrimPrefix(hdr.Name, "./")
		name = strings.TrimSuffix(name, "/")
		if name == "" || name == "." {
			if hdr.Typeflag == tar.TypeDir {
				continue
			}
			fail(gatewayErr(http.StatusBadRequest, "archive_entry_invalid", "archive entry has an empty name"))
			return
		}
		comps, err := juicefsGatewayPathParts(name, false)
		if err != nil {
			fail(gatewayErr(http.StatusBadRequest, "archive_entry_unsafe", "archive entry name is not a normalized relative path"))
			return
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if _, err := dirs.open(comps); err != nil {
				fail(juicefsGatewayFsErr(err, "archive directory"))
				return
			}
			directories++
		case tar.TypeReg, tar.TypeRegA:
			dir, base := splitParent(comps)
			parentFD, err := dirs.open(dir)
			if err != nil {
				fail(juicefsGatewayFsErr(err, "archive directory"))
				return
			}
			key := strings.Join(comps, "/")
			if _, again := dispatched[key]; again {
				// A repeated name must land after its predecessor, as tar
				// extraction orders it: let everything queued finish first.
				if err := pool.quiesce(); err != nil {
					fail(err)
					return
				}
			}
			dispatched[key] = struct{}{}
			if hdr.Size <= juicefsGatewayArchiveBufferMax {
				data := make([]byte, hdr.Size)
				if _, err := io.ReadFull(tr, data); err != nil {
					fail(gatewayErr(http.StatusBadRequest, "archive_invalid", "archive ended inside an entry"))
					return
				}
				if err := pool.submit(juicefsGatewayArchiveJob{parentFD: parentFD, name: base, data: data}); err != nil {
					fail(err)
					return
				}
				continue
			}
			// Per-entry atomic, but not per-entry fsync: one fsync per file
			// would dominate a batch. A JuiceFS close already flushes the
			// file's data to the object store.
			if err := juicefsGatewayWriteAt(parentFD, base, tr, hdr.Size, false, false, owner); err != nil {
				var ge *juicefsGatewayError
				if errors.As(err, &ge) && ge.code == "payload_mismatch" {
					err = gatewayErr(http.StatusBadRequest, "archive_invalid", "archive ended inside an entry")
				}
				fail(err)
				return
			}
			inlineFiles++
			inlineBytes += hdr.Size
		case tar.TypeXGlobalHeader:
			continue
		default:
			fail(gatewayErr(http.StatusBadRequest, "archive_entry_unsupported", "archive entries must be regular files or directories; links and devices are refused"))
			return
		}
	}
	// A tar stream ends in zero blocks and record padding; consume the rest of
	// the declared length and refuse anything beyond it.
	if _, err := io.Copy(io.Discard, body); err != nil {
		fail(gatewayErr(http.StatusBadRequest, "payload_mismatch", "request body ended before its declared length"))
		return
	}
	var probe [1]byte
	if n, _ := io.ReadFull(r.Body, probe[:]); n > 0 {
		fail(gatewayErr(http.StatusBadRequest, "payload_mismatch", "request body is longer than its declared length"))
		return
	}
	if err := pool.close(); err != nil {
		report(err)
		return
	}
	_ = unix.Fsync(baseFD)
	files, written := pool.counts()
	writeGatewayJSON(w, http.StatusCreated, map[string]any{"files": files + inlineFiles, "directories": directories, "bytes": written + inlineBytes})
}

type juicefsGatewayArchiveItem struct {
	rel   string
	dir   bool
	parts []string
}

// juicefsGatewayArchiveWalk enumerates directories and regular files below
// dirFD in sorted order, counting everything else as skipped.
func juicefsGatewayArchiveWalk(dirFD int, prefix []string, items *[]juicefsGatewayArchiveItem, skipped *int64) error {
	names, err := juicefsGatewayReadDir(dirFD)
	if err != nil {
		return err
	}
	for _, name := range names {
		if len(*items) >= juicefsGatewayArchiveMaxEntries {
			return gatewayErr(http.StatusRequestEntityTooLarge, "archive_too_large", "directory has more entries than one archive may carry")
		}
		var st unix.Stat_t
		if err := unix.Fstatat(dirFD, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			continue
		}
		parts := append(append([]string{}, prefix...), name)
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFDIR:
			*items = append(*items, juicefsGatewayArchiveItem{rel: strings.Join(parts, "/"), dir: true, parts: parts})
			child, err := unix.Openat2(dirFD, name, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: juicefsGatewayResolve})
			if err != nil {
				*skipped++
				continue
			}
			err = juicefsGatewayArchiveWalk(child, parts, items, skipped)
			_ = unix.Close(child)
			if err != nil {
				return err
			}
		case unix.S_IFREG:
			*items = append(*items, juicefsGatewayArchiveItem{rel: strings.Join(parts, "/"), parts: parts})
		default:
			*skipped++
		}
	}
	return nil
}

func juicefsGatewayArchiveGet(w http.ResponseWriter, r *http.Request, liveFD int) {
	parts, err := juicefsGatewayPathParts(r.URL.Query().Get("path"), true)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	baseFD, err := openDirBeneath(liveFD, parts)
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "directory"))
		return
	}
	defer unix.Close(baseFD)
	var items []juicefsGatewayArchiveItem
	var skipped int64
	if err := juicefsGatewayArchiveWalk(baseFD, nil, &items, &skipped); err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "directory"))
		return
	}
	w.Header().Set("Content-Type", "application/x-tar")
	w.Header().Set("X-Pt-Entries", strconv.Itoa(len(items)))
	w.Header().Set("X-Pt-Skipped-Entries", strconv.FormatInt(skipped, 10))
	w.WriteHeader(http.StatusOK)
	tw := tar.NewWriter(w)
	// Read ahead: open, stat and (for small files) read the next entries in a
	// bounded pool while earlier ones are written, in walk order.
	type fetched struct {
		done chan struct{}
		ok   bool
		st   unix.Stat_t
		data []byte   // small regular file, fully read
		file *os.File // larger regular file, streamed by the writer
	}
	slots := make([]*fetched, len(items))
	sem := make(chan struct{}, juicefsGatewayArchiveWorkers)
	dispatch := func(i int) {
		f := &fetched{done: make(chan struct{})}
		slots[i] = f
		sem <- struct{}{}
		go func(item juicefsGatewayArchiveItem) {
			defer func() { <-sem; close(f.done) }()
			fd, err := unix.Openat2(baseFD, item.rel, &unix.OpenHow{
				Flags:   unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC,
				Resolve: juicefsGatewayResolve,
			})
			if err != nil {
				return // removed or replaced since the walk
			}
			if err := unix.Fstat(fd, &f.st); err != nil {
				_ = unix.Close(fd)
				return
			}
			kind := f.st.Mode & unix.S_IFMT
			if (item.dir && kind != unix.S_IFDIR) || (!item.dir && kind != unix.S_IFREG) {
				_ = unix.Close(fd)
				return
			}
			file := os.NewFile(uintptr(fd), "juicefs-gateway-archive-entry")
			if item.dir || f.st.Size > juicefsGatewayArchiveBufferMax {
				if item.dir {
					_ = file.Close()
				} else {
					f.file = file
				}
				f.ok = true
				return
			}
			data := make([]byte, f.st.Size)
			_, err = io.ReadFull(file, data)
			_ = file.Close()
			if err != nil {
				return
			}
			f.data, f.ok = data, true
		}(items[i])
	}
	cleanup := func(from int) {
		for j := from; j < len(slots); j++ {
			if slots[j] != nil {
				<-slots[j].done
				if slots[j].file != nil {
					_ = slots[j].file.Close()
				}
			}
		}
	}
	next := 0
	for i, item := range items {
		for next < len(items) && next < i+juicefsGatewayArchiveReadAhead {
			dispatch(next)
			next++
		}
		f := slots[i]
		<-f.done
		slots[i] = nil
		if !f.ok {
			continue
		}
		mtime := time.Unix(f.st.Mtim.Sec, f.st.Mtim.Nsec)
		if item.dir {
			if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeDir, Name: item.rel + "/", Mode: int64(f.st.Mode & 0o7777), ModTime: mtime, Format: tar.FormatPAX}); err != nil {
				cleanup(i + 1)
				return
			}
			continue
		}
		if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: item.rel, Size: f.st.Size, Mode: int64(f.st.Mode & 0o7777), ModTime: mtime, Format: tar.FormatPAX}); err != nil {
			if f.file != nil {
				_ = f.file.Close()
			}
			cleanup(i + 1)
			return
		}
		if f.file == nil {
			if _, err := tw.Write(f.data); err != nil {
				cleanup(i + 1)
				return
			}
			continue
		}
		// A file that shrank since fstat cannot complete its declared entry;
		// abort the stream rather than emit a corrupt archive.
		_, err := io.CopyN(tw, f.file, f.st.Size)
		_ = f.file.Close()
		if err != nil {
			log.Printf("[volume-files] archive entry changed during download; stream aborted")
			cleanup(i + 1)
			return
		}
	}
	_ = tw.Close()
}
