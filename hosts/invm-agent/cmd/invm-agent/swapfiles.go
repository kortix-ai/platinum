package main

// swap_files (cap vol1.swap): the last step of a change another mount of the
// volume made, for files that programs in this guest write as well. Per file:
// put the staged copy in place, or remove the file, only while the path still
// holds the version the host decided on. A shell script that compares and
// then starts mv or rm loses a write made between the two, after the program
// that made it was told it is there.
//
// Here such a write is kept. A path expected free is taken by a rename that
// refuses to replace. Any other file goes, by a rename or an exchange, to a
// name of its own first (keptPrefix) and is looked at there, twice. It is
// deleted only when it is still the version compared and no program has it
// open for writing. Otherwise it goes back, or stays beside the path as a
// conflict copy. No cleanup deletes a kept name and the next commit saves it,
// so an agent that ends at any point leaves the program's file in the volume;
// the host's next search for temp files gives it its conflict copy name.
//
// A file a program has open for writing is not touched: the answer is BUSY,
// and the host asks again. When it has asked for long enough it sets Force:
// the copy goes in place, and the open file stays as a conflict copy, so what
// the program still writes is kept too.
//
// Left: a program that looked the path up before the exchange and is stopped
// until after the last look, openWait later, before it opens the file. It
// writes to a file that has no name any more.

import (
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

const swapCap = "vol1.swap"

// keptPrefix and the name of a conflict copy: the name a file of the guest's
// has while it is looked at. The host knows it too (volKeptScript).
const keptPrefix = ".pt-keep."

// swapUnsupported is the error of a call that changed nothing because a
// filesystem lacks what it needs (canSwap): the host uses its script there.
const swapUnsupported = "swap_files: unsupported filesystem"

// fileStamp is a version of a file as the host saw it. CtimeNs 0: not known.
type fileStamp struct {
	Size    int64  `json:"size"`
	Ino     uint64 `json:"ino"`
	MtimeNs int64  `json:"mtime_ns"`
	CtimeNs int64  `json:"ctime_ns,omitempty"`
}

func (w *fileStamp) is(st unix.Stat_t) bool {
	return st.Size == w.Size && st.Ino == w.Ino && st.Mtim.Nano() == w.MtimeNs &&
		(w.CtimeNs == 0 || st.Ctim.Nano() == w.CtimeNs) && st.Mode&unix.S_IFMT != unix.S_IFDIR
}

// fileSwap is one path. Tmp is the staged copy beside it and Staged what the
// host staged there, without its ctime, which the renames here move; a
// removal (Del) has neither. Expect nil: no file is at Path.
type fileSwap struct {
	Path   string     `json:"path"`
	Tmp    string     `json:"tmp,omitempty"`
	Staged *fileStamp `json:"staged,omitempty"`
	Del    bool       `json:"del,omitempty"`
	Expect *fileStamp `json:"expect,omitempty"`
	Force  bool       `json:"force,omitempty"`
}

const swapFilesMax = 1024

// swapWait is how long one call waits, once every other file is done, for
// programs that have a file open for writing to be done with it.
const swapWait = 50 * time.Millisecond

// openWait is how long before its last look at the files it displaced a call
// gives a program that had looked a path up just before to open the file. A
// single look, right after the exchange, missed 1 write in 10,000 made
// within 60 microseconds of it.
const openWait = 5 * time.Millisecond

func swapFilesCheck(r req) error {
	if len(r.Swaps) == 0 || len(r.Swaps) > swapFilesMax {
		return fmt.Errorf("1 to %d files", swapFilesMax)
	}
	if r.Root == "" || r.Label == "" || len(r.Label) > 64 || strings.ContainsAny(r.Label, "/()\x00") {
		return errors.New("root and label are required")
	}
	for _, s := range r.Swaps {
		base := filepath.Base(s.Tmp)
		staged := s.Staged != nil && filepathDir(s.Path) == filepathDir(s.Tmp) && s.Path != s.Tmp &&
			strings.HasPrefix(base, ".pt-repl.") && strings.HasSuffix(base, ".tmp")
		if filepath.Clean(s.Path) != s.Path || s.Del && s.Expect == nil || !s.Del && !staged {
			return fmt.Errorf("bad swap of %q and %q", s.Path, s.Tmp)
		}
	}
	return nil
}

// doSwapFiles answers one line per file, in order: "OK <ctime>" (in place),
// "DEL", "KEPT" (the guest changed it: its version stays), "BUSY" (a program
// has it open for writing; not touched) or "ERR <why>". " COPY <path>" after
// one names a conflict copy it left. No staged copy outlives the call.
func doSwapFiles(r req) resp {
	if err := swapFilesCheck(r); err != nil {
		return resp{Error: err.Error()}
	}
	todo := make([]int, len(r.Swaps))
	for i, s := range r.Swaps {
		todo[i] = i
		if d, err := beneathDir(r.Root, s.Path, false); err == nil {
			ok := d.canSwap()
			d.close()
			if !ok {
				return resp{Error: swapUnsupported}
			}
		}
	}
	out := make([]string, len(r.Swaps))
	under := map[int]*swap{} // those with a file at its kept name
	var until time.Time
	for ; ; time.Sleep(time.Millisecond) {
		var busy []int
		for _, i := range todo {
			x := startSwap(r, r.Swaps[i])
			if out[i] = x.said; x.kept != "" {
				under[i] = x
			} else if x.said == "BUSY" {
				busy = append(busy, i)
			}
		}
		if until.IsZero() {
			until = time.Now().Add(swapWait)
		}
		if todo = busy; len(todo) == 0 || !time.Now().Before(until) {
			break
		}
	}
	for len(under) > 0 { // twice at most: a file goes back once
		time.Sleep(openWait)
		for i, x := range under {
			between("last", x.kept)
			if x.look(true) {
				out[i] = x.said
				delete(under, i)
			}
		}
	}
	for i, s := range r.Swaps {
		if s.Del || strings.HasPrefix(out[i], "OK ") {
			continue
		}
		if d, err := beneathDir(r.Root, s.Path, false); err == nil {
			_ = d.remove(s.Tmp)
			d.close()
		}
	}
	return resp{OK: true, Results: out}
}

// between runs at the points where a program, or the end of this process,
// could come in (tests). kept is where the file the guest had is then.
var between = func(step, kept string) {}

// swap is one file of a call. said is its answer. kept, once a file is there,
// is its kept name, and v what is there until look settles it: old, the
// version the guest had, or head, the staged copy.
type swap struct {
	fileSwap
	d            leafDir
	label        string
	said, kept   string
	v, old, head unix.Stat_t
}

// startSwap does everything but the last look. The caller has that to do,
// after openWait, for a swap with a kept name.
func startSwap(r req, s fileSwap) *swap {
	x := &swap{fileSwap: s, label: r.Label}
	var err error
	if x.d, err = beneathDir(r.Root, s.Path, false); err != nil {
		x.said = "ERR " + err.Error()
		return x
	}
	if s.Del {
		x.said, err = x.takeOut()
	} else {
		x.said, err = x.swapIn()
	}
	if err != nil {
		x.said = "ERR " + err.Error()
	}
	if x.kept == "" {
		x.d.close()
		return x
	}
	between("exchanged", x.kept)
	if x.look(false) {
		x.kept = ""
	}
	return x
}

// swapIn puts the staged copy in place.
func (x *swap) swapIn() (string, error) {
	var err error
	if x.head, err = x.d.lstat(x.Tmp); err != nil {
		return "", fmt.Errorf("staged copy: %w", err)
	}
	if x.head.Mode&unix.S_IFMT != unix.S_IFREG || !x.Staged.is(x.head) {
		return "", errors.New("staged copy: another file is there")
	}
	if x.Expect == nil {
		between("compared", "")
		if err = x.d.renameFlags(x.Tmp, x.Path, unix.RENAME_NOREPLACE); errors.Is(err, unix.EEXIST) {
			return "KEPT", nil
		} else if err != nil {
			return "", err
		}
		return x.placed(), nil
	}
	if said, err := x.compare(); said != "" || err != nil {
		return said, err
	}
	if x.kept, err = x.d.moveToFree(x.Tmp, x.Path, x.label, keptPrefix); err != nil {
		return "", err
	}
	x.v = x.head
	between("compared", x.kept)
	// The path is named first: a program that watches the directory then
	// sees the path go and come, in that order.
	if err = x.d.renameFlags(x.Path, x.kept, unix.RENAME_EXCHANGE); errors.Is(err, unix.ENOENT) {
		return "KEPT", nil // the guest removed the file
	} else if err != nil {
		return "", err
	}
	x.v = x.old
	return x.placed(), nil
}

// takeOut removes the file from its path.
func (x *swap) takeOut() (string, error) {
	if said, err := x.compare(); said != "" || err != nil {
		return said, err
	}
	between("compared", "")
	var err error
	if x.kept, err = x.d.moveToFree(x.Path, x.Path, x.label, keptPrefix); errors.Is(err, unix.ENOENT) {
		return "KEPT", nil
	}
	x.v = x.old
	return "DEL", err
}

// compare is "" while the path holds the version expected and no program has
// it open for writing (or Force).
func (x *swap) compare() (string, error) {
	var err error
	if x.old, err = x.d.lstat(x.Path); errors.Is(err, unix.ENOENT) || err == nil && !x.Expect.is(x.old) {
		return "KEPT", nil
	} else if err != nil || x.Force {
		return "", err
	}
	busy, err := x.d.openForWriting(x.Path, x.old)
	if busy {
		return "BUSY", nil
	}
	return "", err
}

// look reports whether the file at the kept name is settled. One that is as
// expected is deleted by the last look. The guest's, when a program has come
// to it, goes back to the path, unless one came to the copy in place as well,
// or made a file where one was removed: then both stay. So does a file that
// goes on being written to (Force). The staged copy that comes back for it is
// looked at in turn. What stays gets the name of a conflict copy, or without
// a free one keeps the name it has.
func (x *swap) look(last bool) bool {
	ok := x.d.unchanged(x.kept, x.v)
	if ok && !last {
		return false
	}
	if !ok && x.v == x.old && !x.Force {
		if x.Del {
			if x.d.renameFlags(x.kept, x.Path, unix.RENAME_NOREPLACE) == nil {
				x.said = "KEPT"
				x.d.close()
				return true
			}
		} else if st, err := x.d.lstat(x.Path); err == nil && x.Staged.is(st) && x.d.renameFlags(x.Path, x.kept, unix.RENAME_EXCHANGE) == nil {
			x.said, x.v = "KEPT", x.head
			between("back", x.kept)
			return false
		}
	}
	if !ok || x.d.remove(x.kept) != nil {
		if to, err := x.d.moveToFree(x.kept, x.Path, x.label, ""); err != nil {
			x.said += " COPY " + x.kept + ": " + err.Error()
		} else {
			x.said += " COPY " + to
		}
	}
	x.d.close()
	return true
}

// placed answers for the copy just put at the path, with the ctime it is
// known by from now on. 0: the guest has replaced or removed it already.
func (x *swap) placed() string {
	st, err := x.d.lstat(x.Path)
	if err != nil || !x.Staged.is(st) {
		return "OK 0"
	}
	return fmt.Sprintf("OK %d", st.Ctim.Nano())
}

var conflictLabels = regexp.MustCompile(`( \(conflict [^()]*\))+$`)

// moveToFree renames from to prefix and the first free name the merge would
// give a conflict copy of path: "notes (conflict 2026-09-27 1412).md", then
// "… 1412 2).md". A copy of a copy is not named after both.
func (d leafDir) moveToFree(from, path, label, prefix string) (string, error) {
	stem, ext := filepath.Base(path), ""
	if i := strings.LastIndexByte(stem, '.'); i > 0 && len(stem)-i <= 10 {
		stem, ext = stem[:i], stem[i:]
	}
	stem = conflictLabels.ReplaceAllString(stem, "")
	for n := 1; n <= 1000; n++ {
		suffix := " (" + label
		if n > 1 {
			suffix += fmt.Sprintf(" %d", n)
		}
		suffix += ")" + ext
		name := stem[:min(len(stem), 255-len(keptPrefix)-len(suffix))] + suffix
		if _, err := d.lstat(name); err == nil {
			continue
		}
		err := d.renameFlags(from, prefix+name, unix.RENAME_NOREPLACE)
		if err == nil {
			return filepath.Join(filepathDir(path), prefix+name), nil
		} else if !errors.Is(err, unix.EEXIST) {
			return "", err
		}
	}
	return "", errors.New("no free name for a conflict copy")
}

func (d leafDir) lstat(path string) (st unix.Stat_t, err error) {
	return st, unix.Fstatat(d.fd, filepath.Base(path), &st, unix.AT_SYMLINK_NOFOLLOW)
}

func (d leafDir) renameFlags(from, to string, flags uint) error {
	return unix.Renameat2(d.fd, filepath.Base(from), d.fd, filepath.Base(to), flags)
}

// canSwap: d is on a filesystem whose renames take both flags. A volume is
// ext4; the others are where this has been run as well.
func (d leafDir) canSwap() bool {
	var st unix.Statfs_t
	if unix.Fstatfs(d.fd, &st) != nil {
		return false
	}
	switch int64(st.Type) {
	case unix.EXT4_SUPER_MAGIC, unix.TMPFS_MAGIC, unix.OVERLAYFS_SUPER_MAGIC:
		return true
	}
	return false
}

// openForWriting reports whether a program has the file at name open for
// writing, st being its stat: the kernel then refuses a read lease. One it
// grants is given back at once; a program that opens the file in that
// microsecond waits it out, or with O_NONBLOCK gets EWOULDBLOCK. With leases
// switched off (fs.leases-enable) it is never known, and only a change shows,
// as with the script.
func (d leafDir) openForWriting(name string, st unix.Stat_t) (bool, error) {
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return false, nil
	}
	f, err := d.open(name, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOATIME, 0)
	if err != nil {
		return false, err
	}
	defer f.Close()
	if _, err = unix.FcntlInt(f.Fd(), unix.F_SETLEASE, unix.F_RDLCK); err == nil {
		_, _ = unix.FcntlInt(f.Fd(), unix.F_SETLEASE, unix.F_UNLCK)
	}
	return errors.Is(err, unix.EAGAIN), nil
}

// unchanged reports whether the file at name is v, as it was, and no program
// has it open for writing. Not its ctime: the renames move it.
func (d leafDir) unchanged(name string, v unix.Stat_t) bool {
	if busy, err := d.openForWriting(name, v); busy || err != nil {
		return false
	}
	st, err := d.lstat(name)
	return err == nil && st.Ino == v.Ino && st.Size == v.Size && st.Mtim == v.Mtim &&
		st.Mode == v.Mode && st.Uid == v.Uid && st.Gid == v.Gid
}
