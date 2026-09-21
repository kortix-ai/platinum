//go:build linux

package main

// Multipart uploads through the JuiceFS file gateway.
//
// The control plane owns the session (parts received, expiry, pinning); the
// host owns only the bytes. A session stages into ONE sparse file,
// `.pt-mpu-<upload-id>`, in the target's own directory: parts are written in
// place at their offsets (no concatenation step), the directory quota charges
// the staging bytes exactly as it will charge the finished file, and the
// commit is a same-directory rename, which is atomic for readers.
//
// Every operation is idempotent on retry: create reopens an existing staging
// file, a part overwrites its own byte range, complete succeeds again when the
// staging file is gone and the target already has the declared size, and
// abort of a missing staging file is success.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

var juicefsGatewayUploadIDPattern = regexp.MustCompile(`^vup_[0-9A-HJKMNP-TV-Z]{26}$`)
var juicefsGatewaySHA256Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// juicefsGatewayUploadTarget validates path + upload id and returns the
// target's parent components, its name, and the staging file's name.
func juicefsGatewayUploadTarget(q map[string][]string) ([]string, string, string, error) {
	get := func(k string) string {
		if v := q[k]; len(v) > 0 {
			return v[0]
		}
		return ""
	}
	parts, err := juicefsGatewayPathParts(get("path"), false)
	if err != nil {
		return nil, "", "", err
	}
	id := get("upload")
	if !juicefsGatewayUploadIDPattern.MatchString(id) {
		return nil, "", "", gatewayErr(http.StatusBadRequest, "bad_identity", "invalid upload id")
	}
	dir, name := splitParent(parts)
	return dir, name, juicefsGatewayMultipartPrefix + id, nil
}

func juicefsGatewayQueryInt(q map[string][]string, key string) (int64, error) {
	var raw string
	if v := q[key]; len(v) > 0 {
		raw = v[0]
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return 0, gatewayErr(http.StatusBadRequest, "bad_request", "invalid "+key)
	}
	return n, nil
}

// juicefsGatewayCheckTarget refuses a target that is a directory or a
// symbolic link; a missing or regular target is fine.
func juicefsGatewayCheckTarget(parentFD int, name string) error {
	var st unix.Stat_t
	err := unix.Fstatat(parentFD, name, &st, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil {
		return juicefsGatewayFsErr(err, "target")
	}
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFDIR:
		return gatewayErr(http.StatusConflict, "is_directory", "target path is a directory")
	case unix.S_IFLNK:
		return gatewayErr(http.StatusBadRequest, "path_unsafe", "target path is a symbolic link")
	}
	return nil
}

// juicefsGatewayOpenStaging opens an existing staging file for flags and
// proves it is a regular file. A missing one is upload_staging_missing.
func juicefsGatewayOpenStaging(parentFD int, staging string, flags int) (*os.File, *unix.Stat_t, error) {
	fd, err := unix.Openat2(parentFD, staging, &unix.OpenHow{Flags: uint64(flags | unix.O_NOFOLLOW | unix.O_CLOEXEC), Resolve: juicefsGatewayResolve})
	if errors.Is(err, unix.ENOENT) {
		return nil, nil, gatewayErr(http.StatusNotFound, "upload_staging_missing", "the upload's staged data is gone")
	}
	if err != nil {
		return nil, nil, juicefsGatewayFsErr(err, "upload")
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
		_ = unix.Close(fd)
		return nil, nil, gatewayErr(http.StatusConflict, "upload_staging_invalid", "the upload's staged data is not a regular file")
	}
	return os.NewFile(uintptr(fd), "juicefs-gateway-multipart"), &st, nil
}

func juicefsGatewayUnwrapFsErr(err error, what string) error {
	var pe *os.PathError
	if errors.As(err, &pe) {
		return juicefsGatewayFsErr(pe.Err, what)
	}
	if inner := errors.Unwrap(err); inner != nil {
		return juicefsGatewayFsErr(inner, what)
	}
	return juicefsGatewayFsErr(err, what)
}

// juicefsGatewayMultipartServe handles the four mpu-* operations.
func juicefsGatewayMultipartServe(w http.ResponseWriter, r *http.Request, liveFD int, op string, owner *unix.Stat_t) {
	q := r.URL.Query()
	dir, name, staging, err := juicefsGatewayUploadTarget(q)
	if err != nil {
		writeGatewayError(w, err)
		return
	}
	switch op {
	case "mpu-create":
		size, err := juicefsGatewayQueryInt(q, "size")
		if err != nil {
			writeGatewayError(w, err)
			return
		}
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
		// No O_EXCL: a retried create reopens the same staging file.
		fd, err := unix.Openat2(parentFD, staging, &unix.OpenHow{
			Flags:   unix.O_WRONLY | unix.O_CREAT | unix.O_NOFOLLOW | unix.O_CLOEXEC,
			Mode:    0o644,
			Resolve: juicefsGatewayResolve,
		})
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "upload"))
			return
		}
		f := os.NewFile(uintptr(fd), "juicefs-gateway-multipart-create")
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
			_ = f.Close()
			writeGatewayError(w, gatewayErr(http.StatusConflict, "upload_staging_invalid", "the upload's staged data is not a regular file"))
			return
		}
		juicefsGatewayInheritOwner(fd, owner)
		// Sizing the file up front lets the filesystem refuse a session that
		// can never fit before any byte is sent.
		if err := unix.Ftruncate(fd, size); err != nil {
			_ = f.Close()
			_ = unix.Unlinkat(parentFD, staging, 0)
			writeGatewayError(w, juicefsGatewayFsErr(err, "upload"))
			return
		}
		if err := f.Sync(); err != nil {
			_ = f.Close()
			_ = unix.Unlinkat(parentFD, staging, 0)
			writeGatewayError(w, juicefsGatewayUnwrapFsErr(err, "upload"))
			return
		}
		if err := f.Close(); err != nil {
			_ = unix.Unlinkat(parentFD, staging, 0)
			writeGatewayError(w, juicefsGatewayUnwrapFsErr(err, "upload"))
			return
		}
		_ = unix.Fsync(parentFD)
		writeGatewayJSON(w, http.StatusCreated, map[string]any{"size": size})

	case "mpu-part":
		offset, err := juicefsGatewayQueryInt(q, "offset")
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		size, err := juicefsGatewayDeclaredLength(r)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		want := strings.ToLower(r.Header.Get("X-Pt-Sha256"))
		if want != "" && !juicefsGatewaySHA256Pattern.MatchString(want) {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_request", "invalid part checksum"))
			return
		}
		parentFD, err := openDirBeneath(liveFD, dir)
		if err != nil {
			if errors.Is(err, unix.ENOENT) {
				writeGatewayError(w, gatewayErr(http.StatusNotFound, "upload_staging_missing", "the upload's staged data is gone"))
				return
			}
			writeGatewayError(w, juicefsGatewayFsErr(err, "parent directory"))
			return
		}
		defer unix.Close(parentFD)
		f, st, err := juicefsGatewayOpenStaging(parentFD, staging, unix.O_WRONLY)
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		defer f.Close()
		if offset+size > st.Size {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "part_out_of_range", "part extends past the declared upload size"))
			return
		}
		h := sha256.New()
		n, copyErr := io.CopyN(io.NewOffsetWriter(f, offset), io.TeeReader(r.Body, h), size)
		if copyErr != nil {
			if errors.Is(copyErr, unix.EDQUOT) || errors.Is(copyErr, unix.ENOSPC) {
				writeGatewayError(w, juicefsGatewayFsErr(copyErr, "upload"))
				return
			}
			var pe *os.PathError
			if errors.As(copyErr, &pe) {
				writeGatewayError(w, juicefsGatewayFsErr(pe.Err, "upload"))
				return
			}
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "payload_mismatch", "request body ended after "+strconv.FormatInt(n, 10)+" of "+strconv.FormatInt(size, 10)+" declared bytes"))
			return
		}
		var probe [1]byte
		if extra, _ := io.ReadFull(r.Body, probe[:]); extra > 0 {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "payload_mismatch", "request body is longer than its declared length"))
			return
		}
		if err := unix.Fdatasync(int(f.Fd())); err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "upload"))
			return
		}
		sum := hex.EncodeToString(h.Sum(nil))
		// The bytes are in place either way; a part whose checksum does not
		// match is simply not reported as received, and its range is
		// overwritten by the retry.
		if want != "" && want != sum {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "part_checksum_mismatch", "part checksum does not match its bytes"))
			return
		}
		writeGatewayJSON(w, http.StatusOK, map[string]any{"size": size, "sha256": sum})

	case "mpu-complete":
		size, err := juicefsGatewayQueryInt(q, "size")
		if err != nil {
			writeGatewayError(w, err)
			return
		}
		want := strings.ToLower(q.Get("sha256"))
		if want != "" && !juicefsGatewaySHA256Pattern.MatchString(want) {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_request", "invalid checksum"))
			return
		}
		parentFD, err := openDirBeneath(liveFD, dir)
		if err != nil {
			if errors.Is(err, unix.ENOENT) {
				writeGatewayError(w, gatewayErr(http.StatusNotFound, "upload_staging_missing", "the upload's staged data is gone"))
				return
			}
			writeGatewayError(w, juicefsGatewayFsErr(err, "parent directory"))
			return
		}
		defer unix.Close(parentFD)
		f, st, err := juicefsGatewayOpenStaging(parentFD, staging, unix.O_RDONLY)
		if err != nil {
			// A replayed complete: the rename already happened.
			var ge *juicefsGatewayError
			var tst unix.Stat_t
			if errors.As(err, &ge) && ge.code == "upload_staging_missing" &&
				unix.Fstatat(parentFD, name, &tst, unix.AT_SYMLINK_NOFOLLOW) == nil &&
				tst.Mode&unix.S_IFMT == unix.S_IFREG && tst.Size == size {
				writeGatewayJSON(w, http.StatusCreated, map[string]any{"size": size, "replayed": true})
				return
			}
			writeGatewayError(w, err)
			return
		}
		defer f.Close()
		if st.Size != size {
			writeGatewayError(w, gatewayErr(http.StatusConflict, "upload_size_mismatch", "staged data does not have the declared size"))
			return
		}
		sum := ""
		if want != "" {
			h := sha256.New()
			if _, err := io.CopyN(h, f, size); err != nil {
				writeGatewayError(w, juicefsGatewayUnwrapFsErr(err, "upload"))
				return
			}
			sum = hex.EncodeToString(h.Sum(nil))
			if sum != want {
				writeGatewayError(w, gatewayErr(http.StatusBadRequest, "upload_checksum_mismatch", "assembled file checksum does not match"))
				return
			}
		}
		if err := unix.Fsync(int(f.Fd())); err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "upload"))
			return
		}
		if err := juicefsGatewayCheckTarget(parentFD, name); err != nil {
			writeGatewayError(w, err)
			return
		}
		if err := unix.Renameat(parentFD, staging, parentFD, name); err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "target"))
			return
		}
		_ = unix.Fsync(parentFD)
		out := map[string]any{"size": size}
		if sum != "" {
			out["sha256"] = sum
		}
		writeGatewayJSON(w, http.StatusCreated, out)

	case "mpu-abort":
		parentFD, err := openDirBeneath(liveFD, dir)
		if errors.Is(err, unix.ENOENT) {
			writeGatewayJSON(w, http.StatusOK, map[string]any{"deleted": false})
			return
		}
		if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "parent directory"))
			return
		}
		defer unix.Close(parentFD)
		var st unix.Stat_t
		if err := unix.Fstatat(parentFD, staging, &st, unix.AT_SYMLINK_NOFOLLOW); errors.Is(err, unix.ENOENT) {
			writeGatewayJSON(w, http.StatusOK, map[string]any{"deleted": false})
			return
		} else if err != nil {
			writeGatewayError(w, juicefsGatewayFsErr(err, "upload"))
			return
		}
		if st.Mode&unix.S_IFMT == unix.S_IFDIR {
			writeGatewayError(w, gatewayErr(http.StatusConflict, "upload_staging_invalid", "the upload's staged data is not a regular file"))
			return
		}
		if err := unix.Unlinkat(parentFD, staging, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			writeGatewayError(w, juicefsGatewayFsErr(err, "upload"))
			return
		}
		writeGatewayJSON(w, http.StatusOK, map[string]any{"deleted": true})
	}
}
