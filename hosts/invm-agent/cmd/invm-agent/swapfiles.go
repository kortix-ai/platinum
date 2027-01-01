package main

// swap_files (cap vol1.swap): the last step of a change another mount of the
// volume made, for files that programs in this guest write as well. Per file:
// put the staged copy in place, or remove the file, only while the path still
// holds the version the host decided on. A shell script that compares and
// then starts mv or rm loses a write made between the two, after the program
// that made it was told it is there.
//
//	replace  staged copy -> kept name, exchange with the path, wait, look
//	removal  path -> kept name, wait, look
//	new      staged copy -> path, unless a file is there
//	move     as replace or new, with a file of the guest's own, from any
//	         folder, for the staged copy (cap vol1.move)
//
// What the path held is then at the kept name (keptName). It is deleted only
// when nobody has touched it since it was compared (fileWatch) and no program
// has it open for writing. Otherwise it becomes a conflict copy, or, if it
// was to be removed, goes back to its path when that is still free.
//
// It is one-way: the copy put in place is never moved or deleted again, so
// nothing written to it is lost either. This differs from the rule of the
// merge, which leaves the newer write at the path: a write made in these few
// milliseconds is the conflict copy, and the other mount's version has the
// path. Both are there.
//
// An agent that ends half way leaves a staged copy under its staged name,
// which the host removes, or a file under a kept name. Nothing deletes that
// one. The host lists what it finds and a call gives it its conflict copy
// name (Kept), whatever it is: that cannot be told for certain any more, and
// not at all on another mount that got it with a commit. At worst a version
// that is known elsewhere is left over.
//
// A file that is moved is only ever renamed, never deleted: it has its old
// name, its new one, or for a moment a kept one. What a program wrote to it
// goes with it.
//
// Left: a program that looked the path up before the exchange and is stopped
// until after the look, openWait later, before it opens the file. It writes
// to a file that has no name any more. And one that puts another file at the
// kept name itself, just before the file there is deleted or renamed: that
// one goes. The name is hidden and random, so no program does it by chance.

import (
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// moveCap: a swap can be a Move. An agent with swapCap alone refuses the call.
const (
	swapCap = "vol1.swap"
	moveCap = "vol1.move"
)

// swapUnsupported: nothing was changed, for the volume's filesystem is none
// of swapOn, where the renames, watches and leases below are known to work.
// The host uses its scripts there.
const swapUnsupported = "swap_files: unsupported filesystem"

var swapOn = []int64{unix.EXT4_SUPER_MAGIC, unix.TMPFS_MAGIC, unix.OVERLAYFS_SUPER_MAGIC}

const swapFilesMax = 1024

// A call works on swapGroup files at a time, each group with one openWait,
// and starts none after swapFor: the host holds the mount's commits meanwhile
// (volLogHoldLease). openWait is how long a program that had looked the path
// up just before the exchange has to open the file.
const (
	swapGroup = 32
	swapFor   = time.Second
	openWait  = 5 * time.Millisecond
)

// swapMu is held for a whole call, and by an agent that is about to replace
// itself: no two calls work on the same names, and none is cut short.
var swapMu sync.Mutex

func swapLock(d time.Duration) bool {
	for end := time.Now().Add(d); !swapMu.TryLock(); time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			return false
		}
	}
	return true
}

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
// removal (Del) has neither. Move: Tmp is no copy but a file of the guest's, in
// any folder, and Staged its version. Expect nil: no file is at Path. Force: whoever
// has it open, unless it is a SQLite database: its program could write to it no
// more. Kept: Path is a kept name an earlier call left.
type fileSwap struct {
	Path   string     `json:"path"`
	Tmp    string     `json:"tmp,omitempty"`
	Staged *fileStamp `json:"staged,omitempty"`
	Del    bool       `json:"del,omitempty"`
	Move   bool       `json:"move,omitempty"`
	Expect *fileStamp `json:"expect,omitempty"`
	Force  bool       `json:"force,omitempty"`
	Kept   bool       `json:"kept,omitempty"`
}

func swapRootCheck(r req) error {
	if r.Root == "" || r.Label == "" || len(r.Label) > 64 || strings.ContainsAny(r.Label, "/()\x00") {
		return errors.New("root and label are required")
	}
	return nil
}

func swapFilesCheck(r req) error {
	if len(r.Swaps) == 0 || len(r.Swaps) > swapFilesMax {
		return fmt.Errorf("1 to %d files", swapFilesMax)
	}
	if err := swapRootCheck(r); err != nil {
		return err
	}
	for _, s := range r.Swaps {
		ok := s.Kept || s.Del && s.Expect != nil ||
			s.Staged != nil && filepathDir(s.Path) == filepathDir(s.Tmp) && disposable(s.Tmp)
		if s.Move {
			ok = s.Staged != nil && !s.Kept && !s.Del && filepath.Clean(s.Tmp) == s.Tmp && s.Tmp != s.Path && !disposable(s.Tmp)
		}
		// The conflict copy of a disposable name would be one as well.
		if !ok || filepath.Clean(s.Path) != s.Path || disposable(s.Path) {
			return fmt.Errorf("bad swap of %q and %q", s.Path, s.Tmp)
		}
	}
	return nil
}

// disposable: a name the host's cleanup may delete (volimg.IsTransient).
func disposable(path string) bool {
	b := filepath.Base(path)
	return strings.HasPrefix(b, ".pt-repl.") && strings.HasSuffix(b, ".tmp")
}

// doSwapFiles answers one line per file, in order: "OK <ctime>" (in place; 0
// when a program has touched it since), "DEL", "KEPT" (the guest changed it:
// its version stays), "BUSY" (a program has it open for writing; not
// touched), "AGAIN" (not come to) or "ERR <why>". " COPY <path>" after the
// first two names a conflict copy it left, "COPY <path>" alone what became
// of a Kept one. No staged copy outlives the call.
func doSwapFiles(r req) resp {
	if err := swapFilesCheck(r); err != nil {
		return resp{Error: err.Error()}
	}
	var fs unix.Statfs_t
	if err := unix.Statfs(r.Root, &fs); err != nil {
		return resp{Error: err.Error()}
	} else if !slices.Contains(swapOn, int64(fs.Type)) {
		return resp{Error: swapUnsupported}
	}
	until := time.Now().Add(swapFor)
	if !swapLock(swapFor) {
		return resp{Error: "swap_files: an earlier call still runs"}
	}
	defer swapMu.Unlock()
	w := &fileWatch{fd: newWatch(), hit: map[int]bool{}}
	defer func() { go unix.Close(w.fd) }() // it waits for the kernel's own clean up
	out := make([]string, len(r.Swaps))
	for i := range out {
		out[i] = "AGAIN"
	}
	for i := 0; i < len(out) && time.Now().Before(until); i += swapGroup {
		n := min(i+swapGroup, len(out))
		swapSome(r, w, r.Swaps[i:n], out[i:n])
	}
	for i, s := range r.Swaps {
		if s.Tmp == "" || s.Move || strings.HasPrefix(out[i], "OK ") {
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
// could come in (tests). kept is the kept name in use then.
var between = func(step, kept string) {}

// swap is one file of a call.
type swap struct {
	fileSwap
	d        leafDir
	from     leafDir // where Tmp is
	label    string
	old, new int         // what fileWatch has of it and of the staged copy
	was      unix.Stat_t // the file compared
	kept     string      // where the file displaced is; "" once it is deleted
	busy     bool        // it is open for writing
	placed   unix.Stat_t // the file at the path
}

// swapSome does one group of files.
func swapSome(r req, w *fileWatch, files []fileSwap, out []string) {
	defer w.end()
	var wait []*swap
	at := map[*swap]int{}
	for i, s := range files {
		x := &swap{fileSwap: s, label: r.Label, d: plainDir(), from: plainDir()}
		if out[i] = x.start(r.Root, w); out[i] == "" {
			wait, at[x] = append(wait, x), i
		} else {
			x.close()
		}
	}
	if len(wait) == 0 {
		return
	}
	time.Sleep(openWait)
	for _, x := range wait {
		between("last", x.kept)
		x.placed, _ = x.d.lstat(x.Path)
		// A file that is moved can have been open before. What a program writes
		// through a mapping it has may show in no time of the file.
		if !x.Del && (x.Move || x.new == leased) && x.d.openForWriting(x.Path, x.placed) {
			x.new = unknown
		}
		if x.kept != "" {
			st, err := x.d.lstat(x.kept)
			x.busy = err != nil || st.Ino != x.was.Ino || x.d.openForWriting(x.kept, st)
		}
	}
	// Read last: what a program did before the looks above is reported by
	// now. What it does later shows in the ctime, as the clock has ticked.
	w.read()
	for _, x := range wait { // at once: the search for a free name takes longer
		if x.kept != "" && !x.busy && !w.touched(x.old) && x.d.remove(x.kept) == nil {
			x.kept = ""
		}
	}
	for _, x := range wait {
		out[at[x]] = x.finish(w)
	}
	writeFolders(wait)
	for _, x := range wait {
		x.close()
	}
}

// writeFolders has the new names outlast a power cut. A program that writes
// into a file just put in place and calls fdatasync is told that this is safe,
// but fdatasync does not write the folder: the cut would bring back the file
// that was there before. A disk that takes longer than swapFor is not waited
// for, and an error is left to that program's own fsync.
func writeFolders(files []*swap) {
	var folders []*os.File
	seen := map[string]bool{}
	for _, x := range files {
		if dir := filepathDir(x.Path); !seen[dir] {
			seen[dir] = true
			if f, err := openFolder(x.d); err == nil {
				folders = append(folders, f)
			}
		}
	}
	done, write := make(chan struct{}), syncFolder
	go func() {
		defer close(done)
		for _, f := range folders {
			_ = write(f)
			f.Close()
		}
	}()
	select {
	case <-done:
	case <-time.After(swapFor):
	}
}

func (x *swap) close() {
	if x.from != x.d {
		x.from.close()
	}
	x.d.close()
}

// start does the renames. It answers "" for a file that is to be looked at.
func (x *swap) start(root string, w *fileWatch) (said string) {
	err := x.open(root)
	if err != nil {
		if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTDIR) {
			return "KEPT" // the guest removed the folder
		}
	} else if x.Kept {
		said, err = x.settle()
	} else {
		said, err = x.displace(w)
	}
	if err != nil {
		return "ERR " + err.Error()
	}
	return said
}

// open finds the folders of the path and of what goes there.
func (x *swap) open(root string) (err error) {
	d, err := beneathDir(root, x.Path, false)
	if err != nil {
		return err
	}
	x.d, x.from = d, d
	if x.Move {
		x.from = plainDir()
		if d, err = beneathDir(root, x.Tmp, false); err == nil {
			x.from = d
		}
	}
	return err
}

func (x *swap) displace(w *fileWatch) (said string, err error) {
	if !x.Del {
		var st unix.Stat_t
		st, x.new, err = w.add(x.from, x.Tmp)
		same := err == nil && st.Mode&unix.S_IFMT == unix.S_IFREG && x.Staged.is(st)
		if x.Move && (errors.Is(err, unix.ENOENT) || err == nil && !same) {
			return "KEPT", nil
		} else if err != nil {
			return "", fmt.Errorf("staged copy: %w", err)
		} else if !same {
			return "", errors.New("staged copy: another file is there")
		}
		x.Staged = &fileStamp{Size: st.Size, Ino: st.Ino, MtimeNs: st.Mtim.Nano()} // the renames move its ctime
	}
	if x.Expect == nil {
		between("compared", "")
		if err = x.take(x.Path); errors.Is(err, unix.EEXIST) || x.Move && errors.Is(err, unix.ENOENT) {
			return "KEPT", nil
		}
		return "", err
	}
	if x.was, x.old, err = w.add(x.d, x.Path); errors.Is(err, unix.ENOENT) || err == nil && !x.Expect.is(x.was) {
		return "KEPT", nil
	} else if err != nil {
		return "", err
	}
	if db := x.d.isSQLite(x.Path, x.was); (db || !x.Force) && x.d.openForWriting(x.Path, x.was) || db && x.d.hasSidecar(x.Path) {
		return "BUSY", nil
	}
	between("compared", "")
	kept := newKeptName(x.Path, x.label)
	if x.Del {
		err = x.d.renameFlags(x.Path, kept, unix.RENAME_NOREPLACE)
	} else {
		if err = x.take(kept); x.Move && errors.Is(err, unix.ENOENT) {
			return "KEPT", nil
		} else if err != nil {
			return "", fmt.Errorf("staged copy: %w", err)
		}
		between("named", kept)
		// The path is named first: a program that watches the directory then
		// sees the path go and come, in that order.
		if err = x.d.renameFlags(x.Path, kept, unix.RENAME_EXCHANGE); err != nil {
			if x.Move {
				if said = x.goBack(kept); said != "KEPT" || errors.Is(err, unix.ENOENT) {
					return said, nil
				}
			} else if st, e := x.d.lstat(kept); e == nil && x.Staged.is(st) {
				_ = x.d.remove(kept) // the staged copy, still
			}
		}
	}
	if errors.Is(err, unix.ENOENT) {
		return "KEPT", nil // the guest removed the file
	} else if err != nil {
		return "", err
	}
	x.kept = kept
	between("displaced", kept)
	return "", nil
}

// take renames Tmp to a free name in the folder of the path.
func (x *swap) take(to string) error {
	return renameat2(x.from.fd, filepath.Base(x.Tmp), x.d.fd, filepath.Base(to), unix.RENAME_NOREPLACE)
}

// goBack returns a file that cannot be moved to where it was, or, if a program
// has put another there meanwhile, gives it the name of a conflict copy.
func (x *swap) goBack(kept string) string {
	if renameat2(x.d.fd, filepath.Base(kept), x.from.fd, filepath.Base(x.Tmp), unix.RENAME_NOREPLACE) == nil {
		return "KEPT"
	}
	return "KEPT COPY " + x.copied(kept)
}

// copied gives a file its conflict copy name, and says which.
func (x *swap) copied(kept string) string {
	to, err := x.d.conflictCopy(kept, x.Path, x.label)
	if err != nil {
		to = kept + ": " + err.Error()
	}
	return to
}

// finish says what became of the file, once what it displaced has a name.
func (x *swap) finish(w *fileWatch) string {
	said := "DEL"
	if !x.Del {
		said = "OK 0"
		if x.Staged.is(x.placed) && !w.touched(x.new) {
			said = fmt.Sprintf("OK %d", x.placed.Ctim.Nano())
		}
	}
	if x.kept == "" {
		return said
	}
	between("copy", x.kept)
	if x.Del && x.d.renameFlags(x.kept, x.Path, unix.RENAME_NOREPLACE) == nil {
		return "KEPT"
	}
	return said + " COPY " + x.copied(x.kept)
}

// keptName is the name of a file taken from its path, or of the staged copy
// just before: an id of its own and, after keptPrefix bytes, the conflict copy
// name it may get (conflictName, with the host's label). Any other is a
// program's own.
var keptName = regexp.MustCompile(`(?s)^\.pt-keep\.[0-9a-f]{16}\..* \(conflict \d{4}-\d\d-\d\d \d{4}\)(\.[^.]{0,9})?$`)

const keptPrefix = len(".pt-keep.") + 16 + len(".")

func newKeptName(path, label string) string {
	id := make([]byte, 8)
	_, _ = rand.Read(id)
	return filepath.Join(filepathDir(path), ".pt-keep."+hex.EncodeToString(id)+"."+conflictName(path, label, 1))
}

// settle gives a file an agent left at a kept name its conflict copy name, or
// one with this call's label if that is taken by now.
func (x *swap) settle() (string, error) {
	st, err := x.d.lstat(x.Path)
	name := filepath.Base(x.Path)
	if err != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || !keptName.MatchString(name) || disposable(name[keptPrefix:]) {
		return "KEPT", nil // gone, or not one of ours
	}
	to := filepath.Join(filepathDir(x.Path), name[keptPrefix:])
	if err = x.d.renameFlags(x.Path, to, unix.RENAME_NOREPLACE); errors.Is(err, unix.EEXIST) {
		to, err = x.d.conflictCopy(x.Path, to, x.label)
	}
	return "COPY " + to, err
}

var conflictLabels = regexp.MustCompile(`( \(conflict [^()]*\))+$`)

// conflictName is the n-th name the merge would give a conflict copy of path:
// "notes (conflict 2026-09-27 1412).md", then "… 1412 2).md". A copy of a
// copy is not named after both. It fits a kept name as well.
func conflictName(path, label string, n int) string {
	stem, ext := filepath.Base(path), ""
	if i := strings.LastIndexByte(stem, '.'); i > 0 && len(stem)-i <= 10 {
		stem, ext = stem[:i], stem[i:]
	}
	stem = conflictLabels.ReplaceAllString(stem, "")
	suffix := " (" + label
	if n > 1 {
		suffix += fmt.Sprintf(" %d", n)
	}
	suffix += ")" + ext
	// Cut between characters: a name that is not UTF-8 reaches the host changed.
	return strings.ToValidUTF8(stem[:min(len(stem), 255-keptPrefix-len(suffix))], "") + suffix
}

// conflictCopy renames from to the first free name of a conflict copy of path.
func (d leafDir) conflictCopy(from, path, label string) (string, error) {
	for n := 1; n <= 1000; n++ {
		to := filepath.Join(filepathDir(path), conflictName(path, label, n))
		if err := d.renameFlags(from, to, unix.RENAME_NOREPLACE); err == nil {
			return to, nil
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
	return renameat2(d.fd, filepath.Base(from), d.fd, filepath.Base(to), flags)
}

var renameat2 = unix.Renameat2 // tests

// openForWriting reports whether a program has the file at path open for
// writing, or waits to (lease), or whether that cannot be told: with leases
// switched off (fs.leases-enable) every file counts as open.
func (d leafDir) openForWriting(path string, st unix.Stat_t) bool {
	f, err := d.lease(path, st)
	f.Close()
	return err != nil
}

// isSQLite: the file at path, st being its stat, is a SQLite database. The host
// has swap_sqlite for those. One comes here when what is to be put in its place
// is none, and its name does not say it is one.
func (d leafDir) isSQLite(path string, st unix.Stat_t) bool {
	const magic = "SQLite format 3\x00"
	if st.Mode&unix.S_IFMT != unix.S_IFREG || st.Size == 0 || st.Size%512 != 0 {
		return false // whole pages, of 512 bytes at least
	}
	f, err := d.open(path, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOATIME, 0)
	if err != nil {
		return false
	}
	defer f.Close()
	b := make([]byte, len(magic))
	_, err = f.ReadAt(b, 0)
	return err == nil && string(b) == magic
}

// hasSidecar: there is a -wal or a -journal of the database at path.
func (d leafDir) hasSidecar(path string) bool {
	for _, s := range []string{"-wal", "-journal"} {
		if _, err := d.lstat(path + s); err == nil {
			return true
		}
	}
	return false
}

// lease takes a read lease on the file at path, st being its stat, until the
// file returned is closed. The kernel refuses one (EAGAIN) while a program
// has the file open for writing, and makes a program that then opens it to
// write wait, or with O_NONBLOCK fail with EWOULDBLOCK. nil for one that
// nobody can write to, a symlink.
func (d leafDir) lease(path string, st unix.Stat_t) (*os.File, error) {
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil, nil
	}
	f, err := d.open(path, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOATIME, 0)
	if err != nil {
		return nil, unix.EAGAIN
	}
	if _, err = setLease(f.Fd(), unix.F_SETLEASE, unix.F_RDLCK); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

var setLease = unix.FcntlInt // tests

// fileWatch says which files of a group were touched since they were added:
// written, closed by a program that could write, or given other metadata.
// The ctime does not tell: it moves with the kernel's clock, so a write up to
// a few milliseconds after a rename leaves the one the rename gave. Renames
// are not reported.
//
// The kernel lets a user have so many watches, and other programs may have
// them all. Then the file is leased until the group is done: whoever opens
// it to write waits, and openForWriting says so.
type fileWatch struct {
	fd    int          // inotify, -1 none to be had
	hit   map[int]bool // by watch: touched
	lost  bool         // some of it is not known: every file counts as touched
	lease []*os.File
}

// What add returns for a file it has no watch of (the kernel's start at 1).
const (
	leased  = 0
	unknown = -1 // counts as touched
)

var newWatch = func() int { // tests
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		return -1
	}
	return fd
}

// eventsMax is how much read takes, twice what the kernel keeps for a reader
// (fs.inotify.max_queued_events).
const eventsMax = 512 << 10

// end gives the group's watches and leases back. What is still to be read is
// about them, and no watch gets the number of an earlier one.
func (w *fileWatch) end() {
	for wd := range w.hit {
		_, _ = unix.InotifyRmWatch(w.fd, uint32(wd))
	}
	for _, f := range w.lease {
		f.Close()
	}
	w.hit, w.lost, w.lease = map[int]bool{}, false, nil
}

// add watches the file at path and returns its stat, taken after.
func (w *fileWatch) add(d leafDir, path string) (st unix.Stat_t, wd int, err error) {
	fd, err := unix.Openat(d.fd, filepath.Base(path), unix.O_PATH|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return st, 0, err
	}
	defer unix.Close(fd)
	if wd, err = unix.InotifyAddWatch(w.fd, fmt.Sprintf("/proc/self/fd/%d", fd), unix.IN_MODIFY|unix.IN_ATTRIB|unix.IN_CLOSE_WRITE); err != nil {
		_ = unix.Fstat(fd, &st)
		if f, err := d.lease(path, st); err == nil {
			w.lease, wd = append(w.lease, f), leased
		} else {
			wd = unknown
		}
	} else if !w.hit[wd] {
		w.hit[wd] = false // for end
	}
	return st, wd, unix.Fstat(fd, &st)
}

func (w *fileWatch) touched(wd int) bool { return w.lost || wd == unknown || w.hit[wd] }

// read takes what had happened when it was called. A program that goes on
// writing does not keep it.
func (w *fileWatch) read() {
	if w.fd < 0 {
		return
	}
	left, err := unix.IoctlGetInt(w.fd, unix.TIOCINQ)
	w.lost = w.lost || err != nil || left > eventsMax
	buf := make([]byte, 64<<10)
	for left > 0 && !w.lost {
		n, err := unix.Read(w.fd, buf)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		w.lost = n <= 0
		left -= n
		for b := buf[:max(n, 0)]; len(b) >= unix.SizeofInotifyEvent; {
			if binary.NativeEndian.Uint32(b[4:])&unix.IN_Q_OVERFLOW != 0 {
				w.lost = true
			} else {
				w.hit[int(int32(binary.NativeEndian.Uint32(b)))] = true
			}
			b = b[min(len(b), unix.SizeofInotifyEvent+int(binary.NativeEndian.Uint32(b[12:]))):]
		}
	}
}
