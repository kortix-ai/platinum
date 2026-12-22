package main

// stage_files (cap vol1.stage): many staged temp copies in one call, for a
// drive-mode sync or change-log apply that would otherwise pay one connection
// per file. The host names each temp file (".pt-repl.*.tmp" beside the path
// it will replace); this verb only creates them, never renames anything into
// place: the host records each copy with its volume daemon first and then
// renames with its guarded batch, so the per-file guard and the atomic
// per-file rename stay exactly where they were.
//
// Wire: the JSON header carries files[]; then, for each file in order,
// exactly its size in raw bytes. The answer is one JSON reply with results[]
// in the same order: "" for a file staged (written, owner, mode, mtime,
// fsynced), else why it was not. A file that fails still has its bytes read
// off the connection, so the rest of the batch stays framed; its temp file is
// removed. Only a broken connection fails the whole call, and a call whose
// answer cannot be delivered removes every temp file it staged.

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// stagedCopy is one temp copy stage_files writes.
type stagedCopy struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
	// Mode: permission and setuid/setgid/sticky bits; 0 takes 0644.
	Mode uint32 `json:"mode,omitempty"`
	// Own: chown to UID:GID (else the file keeps this agent's root).
	Own     bool  `json:"own,omitempty"`
	UID     int   `json:"uid,omitempty"`
	GID     int   `json:"gid,omitempty"`
	MtimeNs int64 `json:"mtime_ns,omitempty"`
	// Sparse: leave every all-zero 4 KiB block a hole.
	Sparse bool `json:"sparse,omitempty"`
}

// stageFilesMax bounds one request.
const stageFilesMax = 1024

func stageFilesCheck(files []stagedCopy) error {
	if len(files) == 0 || len(files) > stageFilesMax {
		return fmt.Errorf("1 to %d files", stageFilesMax)
	}
	for _, f := range files {
		base := filepath.Base(f.Path)
		if !strings.HasPrefix(f.Path, "/") || filepath.Clean(f.Path) != f.Path || !strings.HasPrefix(base, ".pt-repl.") || !strings.HasSuffix(base, ".tmp") {
			return fmt.Errorf("bad temp path %q", f.Path)
		}
		if f.Size < 0 {
			return fmt.Errorf("negative size for %q", f.Path)
		}
	}
	return nil
}

func handleStageFiles(c net.Conn, r req) {
	defer c.Close()
	if err := stageFilesCheck(r.Files); err != nil {
		_ = writeJSON(c, resp{OK: false, Error: err.Error()})
		return
	}
	results := make([]string, len(r.Files))
	var written []*os.File
	var writtenIdx []int
	fail := func(i int, err error) { results[i] = err.Error() }
	for i, sf := range r.Files {
		f, err := stageOpen(sf, r.Root)
		if err != nil {
			fail(i, err)
			if _, err := io.CopyN(io.Discard, c, sf.Size); err != nil {
				stageAbort(r.Root, written)
				_ = writeJSON(c, resp{OK: false, Error: err.Error()})
				return
			}
			continue
		}
		werr, connErr := stageCopy(f, c, sf)
		if connErr != nil {
			f.Close()
			stageRemove(r.Root, sf.Path)
			stageAbort(r.Root, written)
			_ = writeJSON(c, resp{OK: false, Error: connErr.Error()})
			return
		}
		if werr != nil {
			f.Close()
			stageRemove(r.Root, sf.Path)
			fail(i, werr)
			continue
		}
		written = append(written, f)
		writtenIdx = append(writtenIdx, i)
	}
	// fsync before the reply: the host renames these into place next, and
	// a renamed copy must never turn out empty after a guest crash. In
	// parallel, so the filesystem folds them into few journal commits.
	errs := make([]error, len(written))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)
	for k, f := range written {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer func() { <-sem; wg.Done() }()
			errs[k] = stageFinish(f, r.Files[writtenIdx[k]])
		}()
	}
	wg.Wait()
	for k, err := range errs {
		if err != nil {
			stageRemove(r.Root, r.Files[writtenIdx[k]].Path)
			fail(writtenIdx[k], err)
		}
	}
	if stagePeerGone(c) || writeJSON(c, resp{OK: true, Results: results}) != nil {
		// The host gave up on this call (its timeout, or it went away) and
		// has removed the temp files it knew of, or will. The bytes it had
		// sent were still buffered here, so this call may have created some
		// only after that removal: nothing would ever rename or remove those.
		for k, i := range writtenIdx {
			if errs[k] == nil {
				stageRemove(r.Root, r.Files[i].Path)
			}
		}
	}
}

// stagePeerGone reports a host that hung up: it sends nothing after the
// files' bytes, so a read that ends the stream at once means it is gone. A
// write to such a connection can still succeed (the hang-up not seen yet).
func stagePeerGone(c net.Conn) bool {
	if c.SetReadDeadline(time.Now().Add(time.Millisecond)) != nil {
		return false
	}
	defer c.SetReadDeadline(time.Time{})
	var b [1]byte
	_, err := c.Read(b[:])
	return errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) || errors.Is(err, unix.ECONNRESET) || errors.Is(err, unix.EPIPE)
}

// stageOpen creates a temp file that must not exist yet; it never follows a
// symlink at the name, nor, given the mount (root), at any directory below it.
func stageOpen(sf stagedCopy, root string) (*os.File, error) {
	if root == "" {
		return os.OpenFile(sf.Path, os.O_CREATE|os.O_EXCL|os.O_WRONLY|unix.O_NOFOLLOW, 0o600)
	}
	d, err := beneathDir(root, sf.Path, false)
	if err != nil {
		return nil, err
	}
	defer d.close()
	return d.open(sf.Path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
}

// stageCopy reads sf.Size bytes off the connection into f. werr: the file
// could not take them (the rest were drained); connErr: the connection broke.
func stageCopy(f *os.File, c io.Reader, sf stagedCopy) (werr, connErr error) {
	const blk = 4096
	buf := make([]byte, 64<<10)
	zero := make([]byte, blk)
	left := sf.Size
	var off int64
	for left > 0 {
		n := int64(len(buf))
		if left < n {
			n = left
		}
		if _, err := io.ReadFull(c, buf[:n]); err != nil {
			return nil, err
		}
		left -= n
		if werr == nil {
			werr = stageWrite(f, buf[:n], off, sf.Sparse, zero)
		}
		off += n
	}
	if werr == nil && sf.Sparse {
		werr = f.Truncate(sf.Size) // a trailing hole
	}
	return werr, nil
}

// stageWrite writes p at off; sparse skips each whole all-zero block.
func stageWrite(f *os.File, p []byte, off int64, sparse bool, zero []byte) error {
	if !sparse {
		_, err := f.WriteAt(p, off)
		return err
	}
	blk := len(zero)
	for i := 0; i < len(p); i += blk {
		end := min(i+blk, len(p))
		if end-i == blk && bytes.Equal(p[i:end], zero) {
			continue
		}
		if _, err := f.WriteAt(p[i:end], off+int64(i)); err != nil {
			return err
		}
	}
	return nil
}

// stageFinish gives a written temp file its owner, then its mode (a chown
// clears setuid and setgid), fsyncs it, closes it, and sets its mtime last.
func stageFinish(f *os.File, sf stagedCopy) error {
	fd := int(f.Fd())
	mode := sf.Mode & 0o7777
	if mode == 0 {
		mode = 0o644
	}
	err := func() error {
		if sf.Own {
			if err := unix.Fchown(fd, sf.UID, sf.GID); err != nil {
				return err
			}
		}
		if err := unix.Fchmod(fd, mode); err != nil {
			return err
		}
		if sf.MtimeNs != 0 {
			ts := [2]unix.Timespec{{Sec: 0, Nsec: unix.UTIME_OMIT}, unix.NsecToTimespec(sf.MtimeNs)}
			if _, _, errno := unix.Syscall6(unix.SYS_UTIMENSAT, uintptr(fd), 0, uintptr(unsafe.Pointer(&ts[0])), 0, 0, 0); errno != 0 {
				return errno
			}
		}
		return f.Sync()
	}()
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}

// stageRemove unlinks path while preserving r.Root symlink containment.
func stageRemove(root, path string) {
	if root == "" {
		_ = os.Remove(path)
		return
	}
	if d, err := beneathDir(root, path, false); err == nil {
		_ = d.remove(path)
		d.close()
	}
}

// stageAbort drops what a broken call already wrote.
func stageAbort(root string, files []*os.File) {
	for _, f := range files {
		name := f.Name()
		f.Close()
		stageRemove(root, name)
	}
}
