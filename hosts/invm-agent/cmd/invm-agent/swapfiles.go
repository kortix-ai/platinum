package main

// swap_files (cap vol1.swap): the last step of a change another mount of the
// volume made, for files that programs in this guest write as well. Per file:
// put the staged copy in place, or remove the file, only while the path still
// holds the version the host decided on. A shell script that compares and
// then starts mv or rm loses a write made between the two, after the program
// that made it was told it is there.
//
// Here such a write is kept. A path expected free is taken by a rename that
// refuses to replace. A file is exchanged with its copy, looked at, and put
// back if a program changed it. It is held under a read lease meanwhile: a
// program that opens it to write waits until the lease is let go, and the look
// shows that one is waiting.
//
// Left as it was with the script: a program that has the file open for
// writing for longer than swapWait, or that looked the path up before the
// exchange and opens the file only after the look, writes to a file that has
// no name any more.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

const swapCap = "vol1.swap"

// fileStamp is a version of a file as the host saw it. CtimeNs 0: not known.
// A nil stamp is any version.
type fileStamp struct {
	Size    int64  `json:"size"`
	Ino     uint64 `json:"ino"`
	MtimeNs int64  `json:"mtime_ns"`
	CtimeNs int64  `json:"ctime_ns,omitempty"`
}

func (w *fileStamp) is(st unix.Stat_t) bool {
	return w == nil || st.Size == w.Size && st.Ino == w.Ino && st.Mtim.Nano() == w.MtimeNs &&
		(w.CtimeNs == 0 || st.Ctim.Nano() == w.CtimeNs) && st.Mode&unix.S_IFMT != unix.S_IFDIR
}

// fileSwap is one path. Tmp is the staged copy beside it, or for a removal
// (Del) a free name of the same kind. Expect nil: no file is there.
type fileSwap struct {
	Path   string     `json:"path"`
	Tmp    string     `json:"tmp"`
	Del    bool       `json:"del,omitempty"`
	Expect *fileStamp `json:"expect,omitempty"`
}

const swapFilesMax = 1024

// swapWait is how long one call waits, for all its files together, for
// programs that have a file open for writing to be done with it.
const swapWait = 50 * time.Millisecond

func swapFilesCheck(r req) error {
	if len(r.Swaps) == 0 || len(r.Swaps) > swapFilesMax {
		return fmt.Errorf("1 to %d files", swapFilesMax)
	}
	if r.Root == "" || r.Label == "" || strings.ContainsAny(r.Label, "/()\x00") {
		return errors.New("root and label are required")
	}
	for _, s := range r.Swaps {
		base := filepath.Base(s.Tmp)
		if filepath.Clean(s.Path) != s.Path || filepathDir(s.Path) != filepathDir(s.Tmp) || s.Path == s.Tmp ||
			!strings.HasPrefix(base, ".pt-repl.") || !strings.HasSuffix(base, ".tmp") || (s.Del && s.Expect == nil) {
			return fmt.Errorf("bad swap of %q and %q", s.Path, s.Tmp)
		}
	}
	return nil
}

// doSwapFiles answers one line per file, in order: "OK <ctime>" (in place),
// "DEL", "KEPT" (the guest's version stays), "COPY <path>" (it stays, and an
// earlier one of the guest's is kept there) or "ERR <why>".
func doSwapFiles(r req) resp {
	if err := swapFilesCheck(r); err != nil {
		return resp{Error: err.Error()}
	}
	out := make([]string, len(r.Swaps))
	until := time.Now().Add(swapWait)
	for i, s := range r.Swaps {
		d, err := beneathDir(r.Root, s.Path, false)
		if err != nil {
			out[i] = "ERR " + err.Error()
			continue
		}
		if s.Del {
			out[i] = d.takeOut(s, r.Label, until)
		} else {
			out[i] = d.swapIn(s, r.Label, until)
		}
		d.close()
	}
	return resp{OK: true, Results: out}
}

// between runs at the points where a program's write would fall (tests).
var between = func(step string) {}

func (d leafDir) swapIn(s fileSwap, label string, until time.Time) string {
	if s.Expect == nil {
		between("compared")
		if err := d.renameFlags(s.Tmp, s.Path, unix.RENAME_NOREPLACE); err != nil {
			return d.leave(s, err)
		}
		return d.placed(s.Path)
	}
	old, ok := d.hold(s.Path, s.Expect, until)
	if !ok {
		return d.drop(s.Tmp, "KEPT")
	}
	defer old.release()
	staged, ok := d.hold(s.Tmp, nil, time.Time{})
	if !ok {
		return "KEPT" // no staged copy
	}
	defer staged.release()
	between("compared")
	if err := d.exchange(s); err != nil {
		return d.leave(s, err)
	}
	between("exchanged")
	if old.untouched(d, s.Tmp) {
		return d.drop(s.Tmp, d.placed(s.Path))
	}
	if err := d.exchange(s); errors.Is(err, unix.ENOENT) {
		return d.drop(s.Tmp, "KEPT") // removed since: that is its last word
	} else if err != nil {
		return d.setAside(s, label)
	}
	if staged.untouched(d, s.Tmp) {
		return d.drop(s.Tmp, "KEPT")
	}
	// A program came to the copy while it was in place. What it writes is
	// the newest: that file is the path's, and the one before is kept too.
	_ = d.exchange(s)
	return d.setAside(s, label)
}

func (d leafDir) takeOut(s fileSwap, label string, until time.Time) string {
	old, ok := d.hold(s.Path, s.Expect, until)
	if !ok {
		return "KEPT"
	}
	defer old.release()
	between("compared")
	if err := d.renameFlags(s.Path, s.Tmp, unix.RENAME_NOREPLACE); errors.Is(err, unix.ENOENT) {
		return "KEPT"
	} else if err != nil {
		return "ERR " + err.Error()
	}
	between("exchanged")
	if old.untouched(d, s.Tmp) {
		return d.drop(s.Tmp, "DEL")
	}
	if d.renameFlags(s.Tmp, s.Path, unix.RENAME_NOREPLACE) != nil {
		return d.setAside(s, label) // a newer file is there already
	}
	return "KEPT"
}

// exchange swaps the two names. The path is named first: a program that
// watches the directory then sees the path go and come, in that order.
func (d leafDir) exchange(s fileSwap) error {
	return d.renameFlags(s.Path, s.Tmp, unix.RENAME_EXCHANGE)
}

// leave drops the staged copy that could not be put in place: the guest
// made or removed the file meanwhile, or err.
func (d leafDir) leave(s fileSwap, err error) string {
	if errors.Is(err, unix.EEXIST) || errors.Is(err, unix.ENOENT) {
		return d.drop(s.Tmp, "KEPT")
	}
	return d.drop(s.Tmp, "ERR "+err.Error())
}

// setAside gives a version of the guest's that has no path left the name the
// merge gives a conflict copy: "notes (conflict 2026-09-27 1412).md".
func (d leafDir) setAside(s fileSwap, label string) string {
	name := filepath.Base(s.Path)
	stem, ext := name, ""
	if i := strings.LastIndexByte(name, '.'); i > 0 && len(name)-i <= 10 {
		stem, ext = name[:i], name[i:]
	}
	for n := 1; n <= 1000; n++ {
		suffix := " (" + label
		if n > 1 {
			suffix += fmt.Sprintf(" %d", n)
		}
		suffix += ")" + ext
		to := filepath.Join(filepathDir(s.Path), stem[:min(len(stem), 255-len(suffix))]+suffix)
		if err := d.renameFlags(s.Tmp, to, unix.RENAME_NOREPLACE); err == nil {
			return "COPY " + to
		} else if !errors.Is(err, unix.EEXIST) {
			return "ERR " + err.Error()
		}
	}
	return "ERR no free name for a conflict copy"
}

// drop removes a temp name and answers said.
func (d leafDir) drop(tmp, said string) string {
	if err := d.remove(tmp); err != nil && !errors.Is(err, os.ErrNotExist) {
		return "ERR " + err.Error()
	}
	return said
}

func (d leafDir) placed(path string) string {
	st, err := d.lstat(path)
	if err != nil {
		return "OK 0" // the guest has removed it already
	}
	return fmt.Sprintf("OK %d", st.Ctim.Nano())
}

func (d leafDir) lstat(path string) (st unix.Stat_t, err error) {
	return st, unix.Fstatat(d.fd, filepath.Base(path), &st, unix.AT_SYMLINK_NOFOLLOW)
}

func (d leafDir) renameFlags(from, to string, flags uint) error {
	return unix.Renameat2(d.fd, filepath.Base(from), d.fd, filepath.Base(to), flags)
}

// heldFile is a version of a file, under a read lease when leased.
type heldFile struct {
	f      *os.File
	st     unix.Stat_t
	leased bool
}

// hold takes the lease on path while it holds want; false: it holds another
// version. A file open for writing gets no lease: its program is given until
// then to finish, after which only stats tell a change.
func (d leafDir) hold(path string, want *fileStamp, until time.Time) (*heldFile, bool) {
	h := &heldFile{}
	var err error
	if h.st, err = d.lstat(path); err != nil || !want.is(h.st) {
		return nil, false
	}
	if h.st.Mode&unix.S_IFMT != unix.S_IFREG {
		return h, true
	}
	if h.f, err = d.open(path, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOATIME, 0); err != nil {
		h.f = nil
		return h, true
	}
	for {
		_, err = unix.FcntlInt(h.f.Fd(), unix.F_SETLEASE, unix.F_RDLCK)
		if unix.Fstat(int(h.f.Fd()), &h.st) != nil || !want.is(h.st) {
			h.release()
			return nil, false
		}
		if h.leased = err == nil; h.leased || !errors.Is(err, unix.EAGAIN) || !time.Now().Before(until) {
			return h, true
		}
		time.Sleep(time.Millisecond)
	}
}

// untouched reports whether the file now at path is the held one, no program
// waits to write to it, and its owner and mode are as they were.
func (h *heldFile) untouched(d leafDir, path string) bool {
	st, err := d.lstat(path)
	if err != nil || st.Ino != h.st.Ino || st.Size != h.st.Size || st.Mtim != h.st.Mtim ||
		st.Mode != h.st.Mode || st.Uid != h.st.Uid || st.Gid != h.st.Gid {
		return false
	}
	if !h.leased {
		return true
	}
	l, err := unix.FcntlInt(h.f.Fd(), unix.F_GETLEASE, 0)
	return err == nil && l == unix.F_RDLCK
}

func (h *heldFile) release() {
	if h.f != nil {
		h.f.Close()
	}
}
