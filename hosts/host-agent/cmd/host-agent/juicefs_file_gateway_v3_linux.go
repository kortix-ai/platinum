//go:build linux

package main

// JuiceFS file gateway, wire version 3: the operations behind the /v2
// volumes API.
//
// Lifecycle (no live directory needed yet):
//
//	volume-create  POST    ?quota_bytes&inodes&generation&op_id
//	volume-resize  POST    ?quota_bytes&inodes&current_quota_bytes&current_inodes&generation&op_id
//	volume-delete  DELETE  ?quota_bytes&inodes&generation&op_id
//
// Files, every one confined to the volume's pinned `live` descriptor exactly
// like the v1/v2 operations:
//
//	ls       GET     ?path&recursive=1     one entry for a file, the tree for a directory
//	read     GET     ?path                 Range, strong ETag, If-Match
//	rm       DELETE  ?path&recursive=1
//	cp       POST    {sources, destination, recursive}
//	entries  PUT     ?upload&force=1       tar of files <= 64 MiB and directories
//	part     PUT     ?upload&path&offset&size
//	close    POST    ?upload&force=1       {files: [{path, size, sha256?}]}
//	abort    POST    ?upload               {paths: [...]}
//
// Create-only is the default for everything an upload writes: a file lands
// with renameat2(RENAME_NOREPLACE), so an existing path is never replaced
// unless the session asked for force, and two writers racing for one name
// cannot both win.

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	// Entries of an upload batch are buffered and written whole; anything
	// larger travels as parts.
	juicefsGatewayEntryMaxBytes = 64 << 20
	// A recursive listing is built in memory before it is sent.
	juicefsGatewayListMaxEntries = 100_000
	juicefsGatewayCopyMaxEntries = 100_000
	juicefsGatewayBatchMaxFiles  = 10_000
)

var juicefsGatewayBatchIDPattern = regexp.MustCompile(`^vbu_[0-9A-HJKMNP-TV-Z]{26}$`)

var juicefsGatewayLifecycleOps = map[string]bool{"volume-create": true, "volume-resize": true, "volume-delete": true}

// juicefsGatewayPathConflict is an upload refusal that names the path.
type juicefsGatewayPathConflict struct {
	path string
}

func (e *juicefsGatewayPathConflict) Error() string { return "path already exists" }

func writeGatewayPathError(w http.ResponseWriter, err error, extra map[string]any) {
	var conflict *juicefsGatewayPathConflict
	if errors.As(err, &conflict) {
		out := map[string]any{"error": "path already exists", "code": "already_exists", "path": conflict.path}
		for k, v := range extra {
			out[k] = v
		}
		writeGatewayJSON(w, http.StatusConflict, out)
		return
	}
	var ge *juicefsGatewayError
	if !errors.As(err, &ge) {
		ge = &juicefsGatewayError{status: http.StatusInternalServerError, code: "io_error", msg: "file operation failed"}
	}
	out := map[string]any{"error": ge.msg, "code": ge.code}
	for k, v := range extra {
		out[k] = v
	}
	writeGatewayJSON(w, ge.status, out)
}

func juicefsGatewayQueryInt64(r *http.Request, key string, min int64) (int64, error) {
	n, err := strconv.ParseInt(r.URL.Query().Get(key), 10, 64)
	if err != nil || n < min {
		return 0, gatewayErr(http.StatusBadRequest, "bad_request", "invalid "+key)
	}
	return n, nil
}

// ---------------------------------------------------------------- lifecycle

// juicefsGatewayLifecycleServe creates, resizes or deletes a volume's
// directory and quota. Each is idempotent for the same arguments, which is
// what lets the control plane retry one whose answer it never saw.
func juicefsGatewayLifecycleServe(w http.ResponseWriter, r *http.Request, c juicefsConfig, orgID, volumeID, op string) {
	namespace := r.Header.Get("X-Pt-Namespace")
	opID := r.URL.Query().Get("op_id")
	if validateSharedID("op_id", opID) != nil {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_request", "invalid op_id"))
		return
	}
	quota, err := juicefsGatewayQueryInt64(r, "quota_bytes", 1<<30)
	if err != nil || quota%(1<<30) != 0 {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_request", "quota_bytes must be whole GiB"))
		return
	}
	inodes, err := juicefsGatewayQueryInt64(r, "inodes", 1)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	generation, err := juicefsGatewayQueryInt64(r, "generation", 1)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	unlock := juicefsAttachmentLock("gateway-lifecycle/" + volumeID)
	defer unlock()
	req := juicefsVolumeRequest{
		VolumeID: volumeID, OrganizationID: orgID, NamespaceFingerprint: namespace, OperationID: opID,
		QuotaBytes: quota, InodeQuota: inodes, VolumeGeneration: strconv.FormatInt(generation, 10),
	}
	switch op {
	case "volume-create":
		if _, err := juicefsCreateVolume(volumeID, orgID, quota, inodes, namespace, opID); err != nil {
			writeGatewayError(w, juicefsGatewayLifecycleErr("create", err))
			return
		}
		writeGatewayJSON(w, http.StatusCreated, map[string]any{"quota_bytes": quota, "inodes": inodes})

	case "volume-resize":
		currentQuota, err := juicefsGatewayQueryInt64(r, "current_quota_bytes", 1<<30)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		currentInodes, err := juicefsGatewayQueryInt64(r, "current_inodes", 1)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		// A retry after a resize whose answer was lost finds the target
		// already applied; that is success, not a stale precondition.
		if _, err := verifyJuiceFSQuota(c, orgID, volumeID, quota, inodes); err == nil {
			if _, err := hydrateJuiceFSVolumeForRequest(c, req, true); err != nil {
				writeGatewayError(w, juicefsGatewayLifecycleErr("resize", err))
				return
			}
			writeGatewayJSON(w, http.StatusOK, map[string]any{"quota_bytes": quota, "inodes": inodes, "replayed": true})
			return
		}
		if _, err := juicefsResizeVolume(juicefsResizeRequest{juicefsVolumeRequest: req, CurrentQuotaBytes: currentQuota, CurrentInodeQuota: currentInodes}); err != nil {
			writeGatewayError(w, juicefsGatewayLifecycleErr("resize", err))
			return
		}
		writeGatewayJSON(w, http.StatusOK, map[string]any{"quota_bytes": quota, "inodes": inodes})

	case "volume-delete":
		req.DeleteLeaseID = opID
		if err := juicefsDeleteVolume(req); err != nil {
			writeGatewayError(w, juicefsGatewayLifecycleErr("delete", err))
			return
		}
		writeGatewayJSON(w, http.StatusOK, map[string]any{"deleted": true})
	}
}

// juicefsGatewayLifecycleErr classifies a lifecycle failure. Only a refusal
// that changed nothing is retryable elsewhere; a failure after the first
// side effect is reported as uncertain so the caller retries the SAME
// operation (every one of them is idempotent) instead of giving up.
func juicefsGatewayLifecycleErr(op string, err error) error {
	msg := err.Error()
	log.Printf("[volume-files] %s refused: %s", op, msg)
	switch {
	case errors.Is(err, errJuiceFSHostMountUnhealthy):
		return gatewayErr(http.StatusServiceUnavailable, "host_unavailable", "JuiceFS storage on this host is not ready")
	case juicefsIsPostEffectUncertain(err):
		return gatewayErr(http.StatusServiceUnavailable, "lifecycle_uncertain", "the change did not complete; retry it")
	case strings.Contains(msg, "conflicts with durable host state"):
		return gatewayErr(http.StatusConflict, "volume_exists", "volume storage already exists with different limits")
	case strings.Contains(msg, "active attachment"), strings.Contains(msg, "writer fence"), strings.Contains(msg, "workspace fence"):
		return gatewayErr(http.StatusConflict, "volume_busy", "volume is still attached")
	case strings.Contains(msg, "namespace"), strings.Contains(msg, "fenced"), strings.Contains(msg, "root"):
		return gatewayErr(http.StatusServiceUnavailable, "host_unavailable", "JuiceFS storage on this host is not ready")
	case strings.Contains(msg, "must be whole GiB"), strings.Contains(msg, "must be 1-128"), strings.Contains(msg, "invalid hard quota"):
		return gatewayErr(http.StatusBadRequest, "bad_request", "invalid lifecycle request")
	}
	return gatewayErr(http.StatusServiceUnavailable, "lifecycle_uncertain", "the change did not complete; retry it")
}

// --------------------------------------------------------------- dispatch

func juicefsGatewayV3Serve(w http.ResponseWriter, r *http.Request, liveFD int, op string, owner *unix.Stat_t) {
	switch op {
	case "ls":
		juicefsGatewayList(w, r, liveFD)
	case "read":
		juicefsGatewayRead(w, r, liveFD)
	case "rm":
		juicefsGatewayRemove(w, r, liveFD)
	case "cp":
		juicefsGatewayCopyMany(w, r, liveFD, owner)
	case "entries":
		juicefsGatewayEntries(w, r, liveFD, owner)
	case "part":
		juicefsGatewayBatchPart(w, r, liveFD, owner)
	case "close":
		juicefsGatewayBatchClose(w, r, liveFD)
	case "abort":
		juicefsGatewayBatchAbort(w, r, liveFD)
	}
}

// -------------------------------------------------------------------- ls

type juicefsGatewayListEntry struct {
	Path    string `json:"path"`
	Type    string `json:"type"`
	Size    int64  `json:"size"`
	MtimeMs int64  `json:"mtime_ms"`
}

func juicefsGatewayListEntryOf(path string, st *unix.Stat_t) juicefsGatewayListEntry {
	size := int64(0)
	if st.Mode&unix.S_IFMT == unix.S_IFREG {
		size = st.Size
	}
	return juicefsGatewayListEntry{Path: path, Type: juicefsGatewayType(st.Mode), Size: size, MtimeMs: st.Mtim.Sec*1000 + st.Mtim.Nsec/1_000_000}
}

func juicefsGatewayJoin(prefix, name string) string {
	if prefix == "" {
		return name
	}
	return prefix + "/" + name
}

// juicefsGatewayListWalk appends dirFD's entries (and, when recursive, their
// subtrees) in sorted order. No directory is ever entered through a link.
func juicefsGatewayListWalk(dirFD int, prefix string, recursive bool, out *[]juicefsGatewayListEntry) error {
	names, err := juicefsGatewayReadDir(dirFD)
	if err != nil {
		return err
	}
	for _, name := range names {
		var st unix.Stat_t
		if err := unix.Fstatat(dirFD, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			continue // removed while listing
		}
		if len(*out) >= juicefsGatewayListMaxEntries {
			return gatewayErr(http.StatusRequestEntityTooLarge, "archive_too_large", "directory has more entries than one listing may carry")
		}
		rel := juicefsGatewayJoin(prefix, name)
		*out = append(*out, juicefsGatewayListEntryOf(rel, &st))
		if recursive && st.Mode&unix.S_IFMT == unix.S_IFDIR {
			child, err := unix.Openat2(dirFD, name, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: juicefsGatewayResolve})
			if err != nil {
				continue
			}
			err = juicefsGatewayListWalk(child, rel, true, out)
			_ = unix.Close(child)
			if err != nil {
				return err
			}
		}
	}
	return nil
}

func juicefsGatewayList(w http.ResponseWriter, r *http.Request, liveFD int) {
	q := r.URL.Query()
	parts, err := juicefsGatewayPathParts(q.Get("path"), true)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	recursive := q.Get("recursive") == "1"
	var st unix.Stat_t
	if len(parts) == 0 {
		err = unix.Fstat(liveFD, &st)
	} else {
		dir, base := splitParent(parts)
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
	entries := []juicefsGatewayListEntry{}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		// A file (or link) answers as itself: the listing doubles as stat.
		entries = append(entries, juicefsGatewayListEntryOf(strings.Join(parts, "/"), &st))
		writeGatewayJSON(w, http.StatusOK, map[string]any{"entries": entries})
		return
	}
	dirFD, err := openDirBeneath(liveFD, parts)
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "directory"))
		return
	}
	defer unix.Close(dirFD)
	if err := juicefsGatewayListWalk(dirFD, strings.Join(parts, "/"), recursive, &entries); err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "directory"))
		return
	}
	writeGatewayJSON(w, http.StatusOK, map[string]any{"entries": entries})
}

// ------------------------------------------------------------------ read

// juicefsGatewayETag is strong: inode, modification time and size change on
// every rename-over and every write, so a reader can pin a version with
// If-Match across parallel ranged reads.
func juicefsGatewayETag(st *unix.Stat_t) string {
	return fmt.Sprintf(`"%x:%x.%x:%x"`, st.Ino, st.Mtim.Sec, st.Mtim.Nsec, st.Size)
}

// juicefsGatewayRange parses one "bytes=" range against size. ok=false with
// err=nil means "ignore the header and send everything".
func juicefsGatewayRange(header string, size int64) (start, end int64, ok bool, err error) {
	if header == "" {
		return 0, 0, false, nil
	}
	spec, found := strings.CutPrefix(header, "bytes=")
	if !found || strings.Contains(spec, ",") {
		return 0, 0, false, nil // other units and multi-range: full body
	}
	first, last, found := strings.Cut(spec, "-")
	if !found {
		return 0, 0, false, errors.New("bad range")
	}
	switch {
	case first == "":
		n, perr := strconv.ParseInt(last, 10, 64)
		if perr != nil || n <= 0 {
			return 0, 0, false, errors.New("bad range")
		}
		if size == 0 {
			return 0, 0, false, errors.New("unsatisfiable")
		}
		if n > size {
			n = size
		}
		return size - n, size - 1, true, nil
	default:
		s, perr := strconv.ParseInt(first, 10, 64)
		if perr != nil || s < 0 || s >= size {
			return 0, 0, false, errors.New("unsatisfiable")
		}
		e := size - 1
		if last != "" {
			v, perr := strconv.ParseInt(last, 10, 64)
			if perr != nil || v < s {
				return 0, 0, false, errors.New("bad range")
			}
			if v < e {
				e = v
			}
		}
		return s, e, true, nil
	}
}

func juicefsGatewayRead(w http.ResponseWriter, r *http.Request, liveFD int) {
	parts, err := juicefsGatewayPathParts(r.URL.Query().Get("path"), false)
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
	f := os.NewFile(uintptr(fd), "juicefs-gateway-read")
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
	etag := juicefsGatewayETag(&st)
	if im := r.Header.Get("If-Match"); im != "" && im != "*" {
		match := false
		for _, candidate := range strings.Split(im, ",") {
			if strings.TrimSpace(candidate) == etag {
				match = true
			}
		}
		if !match {
			w.Header().Set("ETag", etag)
			writeGatewayError(w, gatewayErr(http.StatusPreconditionFailed, "precondition_failed", "the file changed since its ETag was read"))
			return
		}
	}
	start, end, ranged, rerr := juicefsGatewayRange(r.Header.Get("Range"), st.Size)
	if rerr != nil {
		w.Header().Set("Content-Range", "bytes */"+strconv.FormatInt(st.Size, 10))
		writeGatewayError(w, gatewayErr(http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable", "requested range is not satisfiable"))
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("ETag", etag)
	h.Set("Accept-Ranges", "bytes")
	h.Set("X-Pt-Size", strconv.FormatInt(st.Size, 10))
	h.Set("X-Pt-Mtime-Ms", strconv.FormatInt(st.Mtim.Sec*1000+st.Mtim.Nsec/1_000_000, 10))
	length := st.Size
	status := http.StatusOK
	if ranged {
		length = end - start + 1
		status = http.StatusPartialContent
		h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, st.Size))
		if _, err := f.Seek(start, io.SeekStart); err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "file"))
			return
		}
	}
	h.Set("Content-Length", strconv.FormatInt(length, 10))
	w.WriteHeader(status)
	if _, err := io.CopyN(w, f, length); err != nil {
		log.Printf("[volume-files] read interrupted: %v", err)
	}
}

// -------------------------------------------------------------------- rm

func juicefsGatewayRemove(w http.ResponseWriter, r *http.Request, liveFD int) {
	q := r.URL.Query()
	parts, err := juicefsGatewayPathParts(q.Get("path"), true)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	if len(parts) == 0 {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "root_refused", "the volume root cannot be removed"))
		return
	}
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
	var removed int64 = 1
	if st.Mode&unix.S_IFMT == unix.S_IFDIR {
		if q.Get("recursive") == "1" {
			removed, err = juicefsGatewayRemoveTree(parentFD, name)
		} else {
			err = unix.Unlinkat(parentFD, name, unix.AT_REMOVEDIR)
		}
	} else {
		err = unix.Unlinkat(parentFD, name, 0)
	}
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "path"))
		return
	}
	writeGatewayJSON(w, http.StatusOK, map[string]any{"removed": removed})
}

// -------------------------------------------------------------------- cp

type juicefsGatewayCopyRequest struct {
	Sources     []string `json:"sources"`
	Destination string   `json:"destination"`
	Recursive   bool     `json:"recursive"`
	// Into says the caller named the destination as a directory (a trailing
	// slash): copy into it under each source's own name even when it does not
	// exist yet, instead of creating a file at that path.
	Into bool `json:"into"`
}

// juicefsGatewayStatBeneath stats parts below liveFD without following a
// final link; the empty path is the live root.
func juicefsGatewayStatBeneath(liveFD int, parts []string) (unix.Stat_t, error) {
	var st unix.Stat_t
	if len(parts) == 0 {
		return st, unix.Fstat(liveFD, &st)
	}
	dir, base := splitParent(parts)
	parentFD, err := openDirBeneath(liveFD, dir)
	if err != nil {
		return st, err
	}
	defer unix.Close(parentFD)
	return st, unix.Fstatat(parentFD, base, &st, unix.AT_SYMLINK_NOFOLLOW)
}

func juicefsGatewayHasPrefix(parts, prefix []string) bool {
	if len(prefix) > len(parts) {
		return false
	}
	for i := range prefix {
		if parts[i] != prefix[i] {
			return false
		}
	}
	return true
}

// juicefsGatewayCopyFile copies one regular file into parentFD/name, replacing
// what is there atomically.
func juicefsGatewayCopyFile(srcDirFD int, srcName string, dstParentFD int, dstName string, owner *unix.Stat_t) (int64, error) {
	fd, err := unix.Openat2(srcDirFD, srcName, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC,
		Resolve: juicefsGatewayResolve,
	})
	if err != nil {
		return 0, juicefsGatewayFsErr(err, "source")
	}
	f := os.NewFile(uintptr(fd), "juicefs-gateway-cp-source")
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return 0, juicefsGatewayFsErr(err, "source")
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return 0, gatewayErr(http.StatusBadRequest, "not_regular_file", "source is not a regular file")
	}
	if err := juicefsGatewayWriteAt(dstParentFD, dstName, f, st.Size, false, false, owner); err != nil {
		var ge *juicefsGatewayError
		if errors.As(err, &ge) && ge.code == "payload_mismatch" {
			return 0, gatewayErr(http.StatusConflict, "source_changed", "source changed size while it was copied")
		}
		return 0, err
	}
	return st.Size, nil
}

type juicefsGatewayCopyStats struct {
	files, bytes, skipped, entries int64
}

// juicefsGatewayCopyTree copies the directory srcDirFD into dstDirFD. Links
// and special files are skipped and counted; nothing is followed.
func juicefsGatewayCopyTree(srcDirFD, dstDirFD int, owner *unix.Stat_t, stats *juicefsGatewayCopyStats) error {
	names, err := juicefsGatewayReadDir(srcDirFD)
	if err != nil {
		return err
	}
	for _, name := range names {
		stats.entries++
		if stats.entries > juicefsGatewayCopyMaxEntries {
			return gatewayErr(http.StatusRequestEntityTooLarge, "archive_too_large", "directory has more entries than one copy may carry")
		}
		var st unix.Stat_t
		if err := unix.Fstatat(srcDirFD, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			continue
		}
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFREG:
			n, err := juicefsGatewayCopyFile(srcDirFD, name, dstDirFD, name, owner)
			if err != nil {
				return err
			}
			stats.files++
			stats.bytes += n
		case unix.S_IFDIR:
			childSrc, err := unix.Openat2(srcDirFD, name, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: juicefsGatewayResolve})
			if err != nil {
				stats.skipped++
				continue
			}
			childDst, err := mkdirAllBeneathFD(dstDirFD, []string{name}, owner)
			if err != nil {
				_ = unix.Close(childSrc)
				return juicefsGatewayFsErr(err, "destination")
			}
			err = juicefsGatewayCopyTree(childSrc, childDst, owner, stats)
			_ = unix.Close(childSrc)
			_ = unix.Close(childDst)
			if err != nil {
				return err
			}
		default:
			stats.skipped++
		}
	}
	return nil
}

func juicefsGatewayCopyMany(w http.ResponseWriter, r *http.Request, liveFD int, owner *unix.Stat_t) {
	var req juicefsGatewayCopyRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&req); err != nil || len(req.Sources) == 0 || len(req.Sources) > 1000 {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_request", "expected {sources: [1..1000 paths], destination}"))
		return
	}
	dst, err := juicefsGatewayPathParts(req.Destination, true)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	srcs := make([][]string, 0, len(req.Sources))
	for _, raw := range req.Sources {
		parts, err := juicefsGatewayPathParts(raw, false)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		if juicefsGatewayHasPrefix(dst, parts) {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "invalid_move", "destination is the source or inside it"))
			return
		}
		srcs = append(srcs, parts)
	}
	// Several sources, or a destination that is an existing directory: copy
	// INTO it under each source's own name. Otherwise the destination is the
	// new path itself.
	dstSt, dstErr := juicefsGatewayStatBeneath(liveFD, dst)
	dstIsDir := dstErr == nil && dstSt.Mode&unix.S_IFMT == unix.S_IFDIR
	if dstErr != nil && !errors.Is(dstErr, unix.ENOENT) {
		writeGatewayError(w, juicefsGatewayFsErr(dstErr, "destination"))
		return
	}
	if len(dst) == 0 {
		dstIsDir = true
	}
	into := len(srcs) > 1 || dstIsDir || req.Into
	if into && dstErr == nil && !dstIsDir {
		writeGatewayError(w, gatewayErr(http.StatusConflict, "not_a_directory", "destination of several sources must be a directory"))
		return
	}
	var stats juicefsGatewayCopyStats
	for _, src := range srcs {
		sdir, sname := splitParent(src)
		srcParent, err := openDirBeneath(liveFD, sdir)
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "source"))
			return
		}
		var st unix.Stat_t
		if err := unix.Fstatat(srcParent, sname, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			_ = unix.Close(srcParent)
			writeGatewayError(w, juicefsGatewayFsErr(err, "source"))
			return
		}
		target := dst
		if into {
			target = append(append([]string{}, dst...), sname)
		}
		tdir, tname := splitParent(target)
		dstParent, err := mkdirAllBeneathFD(liveFD, tdir, owner)
		if err != nil {
			_ = unix.Close(srcParent)
			writeGatewayError(w, juicefsGatewayFsErr(err, "destination parent"))
			return
		}
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFREG:
			var n int64
			n, err = juicefsGatewayCopyFile(srcParent, sname, dstParent, tname, owner)
			stats.files++
			stats.bytes += n
		case unix.S_IFDIR:
			if !req.Recursive {
				err = gatewayErr(http.StatusConflict, "is_directory", "source is a directory; copy it recursively")
				break
			}
			var srcDir, dstDir int
			srcDir, err = unix.Openat2(srcParent, sname, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: juicefsGatewayResolve})
			if err != nil {
				err = juicefsGatewayFsErr(err, "source")
				break
			}
			dstDir, err = mkdirAllBeneathFD(dstParent, []string{tname}, owner)
			if err != nil {
				_ = unix.Close(srcDir)
				err = juicefsGatewayFsErr(err, "destination")
				break
			}
			err = juicefsGatewayCopyTree(srcDir, dstDir, owner, &stats)
			_ = unix.Close(srcDir)
			_ = unix.Close(dstDir)
		default:
			err = gatewayErr(http.StatusBadRequest, "not_regular_file", "source is not a regular file or directory")
		}
		_ = unix.Close(srcParent)
		_ = unix.Fsync(dstParent)
		_ = unix.Close(dstParent)
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "copy"))
			return
		}
	}
	writeGatewayJSON(w, http.StatusOK, map[string]any{"files": stats.files, "bytes": stats.bytes, "skipped": stats.skipped})
}

// ------------------------------------------------------------- uploads

// juicefsGatewayPlace moves parentFD/tmp to parentFD/name. Without force the
// rename refuses an existing name atomically; the temp file is removed on
// any failure so nothing is left behind.
func juicefsGatewayPlace(parentFD int, tmp, name, rel string, force bool) error {
	if force {
		if err := unix.Renameat(parentFD, tmp, parentFD, name); err != nil {
			_ = unix.Unlinkat(parentFD, tmp, 0)
			return juicefsGatewayFsErr(err, "target")
		}
		return nil
	}
	err := unix.Renameat2(parentFD, tmp, parentFD, name, unix.RENAME_NOREPLACE)
	if errors.Is(err, unix.EINVAL) || errors.Is(err, unix.ENOSYS) {
		// A filesystem without RENAME_NOREPLACE: check, then link(2), which
		// also refuses an existing name atomically.
		err = unix.Linkat(parentFD, tmp, parentFD, name, 0)
		if err == nil {
			_ = unix.Unlinkat(parentFD, tmp, 0)
		}
	}
	if err != nil {
		_ = unix.Unlinkat(parentFD, tmp, 0)
		if errors.Is(err, unix.EEXIST) {
			return &juicefsGatewayPathConflict{path: rel}
		}
		return juicefsGatewayFsErr(err, "target")
	}
	return nil
}

// juicefsGatewayWriteNew writes size bytes from body into a new temp file in
// parentFD and places it at name (create-only unless force).
func juicefsGatewayWriteNew(parentFD int, name, rel string, body io.Reader, size int64, force bool, owner *unix.Stat_t) error {
	var st unix.Stat_t
	if err := unix.Fstatat(parentFD, name, &st, unix.AT_SYMLINK_NOFOLLOW); err == nil {
		switch {
		case st.Mode&unix.S_IFMT == unix.S_IFDIR:
			return gatewayErr(http.StatusConflict, "is_directory", "target path is a directory")
		case st.Mode&unix.S_IFMT == unix.S_IFLNK && force:
			return gatewayErr(http.StatusBadRequest, "path_unsafe", "target path is a symbolic link")
		case !force:
			return &juicefsGatewayPathConflict{path: rel}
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
	f := os.NewFile(uintptr(fd), "juicefs-gateway-entry")
	juicefsGatewayInheritOwner(fd, owner)
	if _, err := io.CopyN(f, body, size); err != nil {
		_ = f.Close()
		_ = unix.Unlinkat(parentFD, tmp, 0)
		return juicefsGatewayUnwrapFsErr(err, "upload")
	}
	if err := f.Close(); err != nil {
		_ = unix.Unlinkat(parentFD, tmp, 0)
		return juicefsGatewayUnwrapFsErr(err, "upload")
	}
	return juicefsGatewayPlace(parentFD, tmp, name, rel, force)
}

// juicefsGatewayEntries extracts one tar batch. Files are at most 64 MiB,
// each lands atomically and create-only unless force. The batch is not a
// transaction: on a refusal the answer says how much was written before it.
func juicefsGatewayEntries(w http.ResponseWriter, r *http.Request, liveFD int, owner *unix.Stat_t) {
	q := r.URL.Query()
	if !juicefsGatewayBatchIDPattern.MatchString(q.Get("upload")) {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_identity", "invalid upload id"))
		return
	}
	force := q.Get("force") == "1"
	size, err := juicefsGatewayDeclaredLength(r)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	dirs := &juicefsGatewayArchiveDirs{base: liveFD, owner: owner, fds: map[string]int{}}
	defer dirs.close()
	body := io.LimitReader(r.Body, size)
	tr := tar.NewReader(body)
	pool := newJuicefsGatewayArchivePool(func(job juicefsGatewayArchiveJob) error {
		return juicefsGatewayWriteNew(job.parentFD, job.name, job.rel, bytes.NewReader(job.data), int64(len(job.data)), force, owner)
	})
	var directories int64
	seen := map[string]struct{}{}
	fail := func(e error) {
		if perr := pool.close(); perr != nil {
			e = perr
		}
		files, written := pool.counts()
		writeGatewayPathError(w, e, map[string]any{"written": files, "directories": directories, "bytes": written})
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
		name := strings.TrimSuffix(strings.TrimPrefix(hdr.Name, "./"), "/")
		if name == "" || name == "." {
			if hdr.Typeflag == tar.TypeDir {
				continue
			}
			fail(gatewayErr(http.StatusBadRequest, "archive_entry_invalid", "archive entry has an empty name"))
			return
		}
		comps, err := juicefsGatewayPathParts(name, false)
		if err != nil {
			fail(err)
			return
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if _, err := dirs.open(comps); err != nil {
				fail(juicefsGatewayFsErr(err, "directory"))
				return
			}
			directories++
		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size > juicefsGatewayEntryMaxBytes {
				fail(gatewayErr(http.StatusBadRequest, "archive_entry_too_large", "entries are limited to 64 MiB; send larger files as parts"))
				return
			}
			if _, again := seen[name]; again {
				fail(gatewayErr(http.StatusBadRequest, "archive_entry_invalid", "a path appears twice in one batch"))
				return
			}
			seen[name] = struct{}{}
			dir, base := splitParent(comps)
			parentFD, err := dirs.open(dir)
			if err != nil {
				fail(juicefsGatewayFsErr(err, "directory"))
				return
			}
			data := make([]byte, hdr.Size)
			if _, err := io.ReadFull(tr, data); err != nil {
				fail(gatewayErr(http.StatusBadRequest, "archive_invalid", "archive ended inside an entry"))
				return
			}
			if err := pool.submit(juicefsGatewayArchiveJob{parentFD: parentFD, name: base, rel: name, data: data}); err != nil {
				fail(err)
				return
			}
		case tar.TypeXGlobalHeader:
			continue
		default:
			fail(gatewayErr(http.StatusBadRequest, "archive_entry_unsupported", "archive entries must be regular files or directories"))
			return
		}
	}
	if _, err := io.Copy(io.Discard, body); err != nil {
		fail(gatewayErr(http.StatusBadRequest, "payload_mismatch", "request body ended before its declared length"))
		return
	}
	if err := pool.close(); err != nil {
		files, written := pool.counts()
		writeGatewayPathError(w, err, map[string]any{"written": files, "directories": directories, "bytes": written})
		return
	}
	for _, fd := range dirs.fds {
		_ = unix.Fsync(fd)
	}
	_ = unix.Fsync(liveFD)
	files, written := pool.counts()
	writeGatewayJSON(w, http.StatusOK, map[string]any{"written": files, "directories": directories, "bytes": written})
}

// juicefsGatewayBatchStaging names the staging file of one path of one batch,
// in that path's own directory, so the finished file is a same-directory
// rename. The name hides behind the reserved multipart prefix.
func juicefsGatewayBatchStaging(uploadID, rel string) string {
	sum := sha256.Sum256([]byte(rel))
	return juicefsGatewayMultipartPrefix + uploadID + "." + hex.EncodeToString(sum[:12])
}

func juicefsGatewayBatchPart(w http.ResponseWriter, r *http.Request, liveFD int, owner *unix.Stat_t) {
	q := r.URL.Query()
	uploadID := q.Get("upload")
	if !juicefsGatewayBatchIDPattern.MatchString(uploadID) {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_identity", "invalid upload id"))
		return
	}
	parts, err := juicefsGatewayPathParts(q.Get("path"), false)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	offset, err := juicefsGatewayQueryInt64(r, "offset", 0)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	total, err := juicefsGatewayQueryInt64(r, "size", 1)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	length, err := juicefsGatewayDeclaredLength(r)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	if offset+length > total {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "part_out_of_range", "part extends past the declared file size"))
		return
	}
	want := strings.ToLower(r.Header.Get("X-Pt-Sha256"))
	if want != "" && !juicefsGatewaySHA256Pattern.MatchString(want) {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_request", "invalid part checksum"))
		return
	}
	rel := strings.Join(parts, "/")
	dir, name := splitParent(parts)
	parentFD, err := mkdirAllBeneathFD(liveFD, dir, owner)
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "parent directory"))
		return
	}
	defer unix.Close(parentFD)
	if err := juicefsGatewayCheckTarget(parentFD, name); err != nil {
		writeGatewayError(w, err)
		return
	}
	staging := juicefsGatewayBatchStaging(uploadID, rel)
	// Whichever part arrives first creates the staging file at its full size
	// (sparse), so parts land in any order and in parallel.
	fd, err := unix.Openat2(parentFD, staging, &unix.OpenHow{
		Flags:   unix.O_WRONLY | unix.O_CREAT | unix.O_NOFOLLOW | unix.O_CLOEXEC,
		Mode:    0o644,
		Resolve: juicefsGatewayResolve,
	})
	if err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "upload"))
		return
	}
	f := os.NewFile(uintptr(fd), "juicefs-gateway-batch-part")
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
		writeGatewayError(w, gatewayErr(http.StatusConflict, "upload_staging_invalid", "the staged data is not a regular file"))
		return
	}
	switch {
	case st.Size == 0:
		juicefsGatewayInheritOwner(fd, owner)
		if err := unix.Ftruncate(fd, total); err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "upload"))
			return
		}
	case st.Size != total:
		writeGatewayError(w, gatewayErr(http.StatusConflict, "upload_size_mismatch", "the file was started with a different size"))
		return
	}
	h := sha256.New()
	if _, err := io.CopyN(io.NewOffsetWriter(f, offset), io.TeeReader(r.Body, h), length); err != nil {
		writeGatewayError(w, juicefsGatewayUnwrapPartErr(err))
		return
	}
	var probe [1]byte
	if extra, _ := io.ReadFull(r.Body, probe[:]); extra > 0 {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "payload_mismatch", "request body is longer than its declared length"))
		return
	}
	if err := unix.Fdatasync(fd); err != nil {
		writeGatewayError(w, juicefsGatewayFsErr(err, "upload"))
		return
	}
	sum := hex.EncodeToString(h.Sum(nil))
	if want != "" && want != sum {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "part_checksum_mismatch", "part checksum does not match its bytes"))
		return
	}
	writeGatewayJSON(w, http.StatusOK, map[string]any{"size": length, "sha256": sum})
}

func juicefsGatewayUnwrapPartErr(err error) error {
	if errors.Is(err, unix.EDQUOT) || errors.Is(err, unix.ENOSPC) {
		return juicefsGatewayFsErr(err, "upload")
	}
	var pe *os.PathError
	if errors.As(err, &pe) {
		return juicefsGatewayFsErr(pe.Err, "upload")
	}
	return gatewayErr(http.StatusBadRequest, "payload_mismatch", "request body ended before its declared length")
}

type juicefsGatewayCloseFile struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	Sha256 string `json:"sha256,omitempty"`
}

// juicefsGatewayBatchClose puts every fully received file of a batch in
// place, in order. Each file is one rename: a reader sees the old file or the
// whole new one, never a partial. A file already in place from an earlier
// close whose answer was lost is reported as completed again.
func juicefsGatewayBatchClose(w http.ResponseWriter, r *http.Request, liveFD int) {
	q := r.URL.Query()
	uploadID := q.Get("upload")
	if !juicefsGatewayBatchIDPattern.MatchString(uploadID) {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_identity", "invalid upload id"))
		return
	}
	force := q.Get("force") == "1"
	var req struct {
		Files []juicefsGatewayCloseFile `json:"files"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&req); err != nil || len(req.Files) > juicefsGatewayBatchMaxFiles {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_request", "expected {files: [...]}"))
		return
	}
	completed := make([]string, 0, len(req.Files))
	for _, file := range req.Files {
		if err := juicefsGatewayCloseOne(liveFD, uploadID, file, force); err != nil {
			writeGatewayPathError(w, err, map[string]any{"completed": completed, "failed_path": file.Path})
			return
		}
		completed = append(completed, file.Path)
	}
	_ = unix.Fsync(liveFD)
	writeGatewayJSON(w, http.StatusOK, map[string]any{"completed": completed})
}

func juicefsGatewayCloseOne(liveFD int, uploadID string, file juicefsGatewayCloseFile, force bool) error {
	parts, err := juicefsGatewayPathParts(file.Path, false)
	if err != nil {
		return err
	}
	want := strings.ToLower(file.Sha256)
	if want != "" && !juicefsGatewaySHA256Pattern.MatchString(want) {
		return gatewayErr(http.StatusBadRequest, "bad_request", "invalid checksum")
	}
	rel := strings.Join(parts, "/")
	dir, name := splitParent(parts)
	parentFD, err := openDirBeneath(liveFD, dir)
	if err != nil {
		if errors.Is(err, unix.ENOENT) {
			return gatewayErr(http.StatusNotFound, "upload_staging_missing", "the file's staged data is gone")
		}
		return juicefsGatewayFsErr(err, "parent directory")
	}
	defer unix.Close(parentFD)
	staging := juicefsGatewayBatchStaging(uploadID, rel)
	f, st, err := juicefsGatewayOpenStaging(parentFD, staging, unix.O_RDONLY)
	if err != nil {
		var ge *juicefsGatewayError
		var tst unix.Stat_t
		if errors.As(err, &ge) && ge.code == "upload_staging_missing" &&
			unix.Fstatat(parentFD, name, &tst, unix.AT_SYMLINK_NOFOLLOW) == nil &&
			tst.Mode&unix.S_IFMT == unix.S_IFREG && tst.Size == file.Size {
			return nil // placed by an earlier close
		}
		return err
	}
	defer f.Close()
	if st.Size != file.Size {
		return gatewayErr(http.StatusConflict, "upload_size_mismatch", "staged data does not have the declared size")
	}
	if want != "" {
		h := sha256.New()
		if _, err := io.CopyN(h, f, file.Size); err != nil {
			return juicefsGatewayUnwrapFsErr(err, "upload")
		}
		if hex.EncodeToString(h.Sum(nil)) != want {
			return gatewayErr(http.StatusBadRequest, "upload_checksum_mismatch", "assembled file checksum does not match")
		}
	}
	if err := unix.Fsync(int(f.Fd())); err != nil {
		return juicefsGatewayFsErr(err, "upload")
	}
	if err := juicefsGatewayCheckTarget(parentFD, name); err != nil {
		return err
	}
	if !force {
		err := unix.Renameat2(parentFD, staging, parentFD, name, unix.RENAME_NOREPLACE)
		if errors.Is(err, unix.EINVAL) || errors.Is(err, unix.ENOSYS) {
			if err = unix.Linkat(parentFD, staging, parentFD, name, 0); err == nil {
				_ = unix.Unlinkat(parentFD, staging, 0)
			}
		}
		if errors.Is(err, unix.EEXIST) {
			// The staging file stays: an abort (or the session reaper) removes it.
			return &juicefsGatewayPathConflict{path: rel}
		}
		if err != nil {
			return juicefsGatewayFsErr(err, "target")
		}
	} else if err := unix.Renameat(parentFD, staging, parentFD, name); err != nil {
		return juicefsGatewayFsErr(err, "target")
	}
	_ = unix.Fsync(parentFD)
	return nil
}

// juicefsGatewayBatchAbort removes the staging files of the named paths. A
// missing one is already gone, which is success.
func juicefsGatewayBatchAbort(w http.ResponseWriter, r *http.Request, liveFD int) {
	uploadID := r.URL.Query().Get("upload")
	if !juicefsGatewayBatchIDPattern.MatchString(uploadID) {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_identity", "invalid upload id"))
		return
	}
	var req struct {
		Paths []string `json:"paths"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&req); err != nil || len(req.Paths) > juicefsGatewayBatchMaxFiles {
		writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_request", "expected {paths: [...]}"))
		return
	}
	removed := 0
	for _, raw := range req.Paths {
		parts, err := juicefsGatewayPathParts(raw, false)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		dir, _ := splitParent(parts)
		parentFD, err := openDirBeneath(liveFD, dir)
		if errors.Is(err, unix.ENOENT) {
			continue
		}
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "parent directory"))
			return
		}
		staging := juicefsGatewayBatchStaging(uploadID, strings.Join(parts, "/"))
		var st unix.Stat_t
		if unix.Fstatat(parentFD, staging, &st, unix.AT_SYMLINK_NOFOLLOW) == nil && st.Mode&unix.S_IFMT == unix.S_IFREG {
			if err := unix.Unlinkat(parentFD, staging, 0); err == nil {
				removed++
			}
		}
		_ = unix.Close(parentFD)
	}
	writeGatewayJSON(w, http.StatusOK, map[string]any{"removed": removed})
}
