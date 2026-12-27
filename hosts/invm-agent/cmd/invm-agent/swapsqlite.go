package main

// swap_sqlite (cap vol1.sqlite): the last step of bringing a SQLite database
// to the version another mount of the volume made. The host decides which
// files go and which of its staged copies go in, in an order in which every
// prefix leaves one whole database (its vol_sync_sqlite.go), and this does it
// while no program can be in the middle of using one of them. A shell script
// that looks for programs with the database open and then starts mv loses a
// commit made between the two, or leaves the -wal of one version beside the
// database of another: SQLite finds that malformed, and the volume's next
// version has it for every other mount.
//
// Every file is held first (hold): a write lease, which the kernel gives only
// while nobody else has the file open, and which makes a program that then
// opens it wait. SQLite opens the database before it looks at a -wal or a
// -journal, so with the database held no connection exists, and none comes to
// be until the call lets go. The versions are compared under the leases.
//
// A program can have looked a path up before a file is put there, and open
// what was there before only now. It then waits for that file's lease, which
// is seen within openWait. The file goes back to its path, the program gets
// it, and the host tries again later (HELD). No version is ever put in place
// against a program that has the database open, however long it has it open.
//
// Left: such a program that is stopped for more than openWait between the two.
// It would write to a file without a name, and to the -wal of the database
// that has one. So a file that is off its path stays locked the way SQLite
// locks a database, until no program has it open (lockOut): that program finds
// its database locked. The kernel takes a lease away after lease-break-time
// (45 s), which a call ends long before; if it is stopped that long, the
// locks hold still. Only if the agent is killed in these milliseconds does
// nothing stop such a program.
//
// An agent that ends half way leaves staged copies and files it took from
// their path, all under names the host removes (disposable): each is a version
// that a commit has.

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const sqliteCap = "vol1.sqlite"

// sqliteSet is one database and what is to become of it.
type sqliteSet struct {
	Files []sqliteFile `json:"files"` // the database first, then its sidecars
	Acts  []sqliteAct  `json:"acts"`
}

// sqliteFile is a file of the set as the host saw it. Was nil: there is none.
type sqliteFile struct {
	Path string     `json:"path"`
	Was  *fileStamp `json:"was,omitempty"`
}

// sqliteAct puts the staged copy Tmp at Path, or, with none, removes Path.
type sqliteAct struct {
	Path   string     `json:"path"`
	Tmp    string     `json:"tmp,omitempty"`
	Staged *fileStamp `json:"staged,omitempty"`
}

const sqliteSetsMax = 256

func swapSQLiteCheck(r req) error {
	if r.Root == "" || len(r.Sets) == 0 || len(r.Sets) > sqliteSetsMax {
		return fmt.Errorf("root and 1 to %d databases", sqliteSetsMax)
	}
	for _, s := range r.Sets {
		if len(s.Files) == 0 || len(s.Files) > 4 || len(s.Acts) == 0 || len(s.Acts) > 8 {
			return errors.New("1 to 4 files and 1 to 8 acts per database")
		}
		has := func(p string) bool {
			return slices.ContainsFunc(s.Files, func(f sqliteFile) bool { return f.Path == p })
		}
		for _, f := range s.Files {
			if filepath.Clean(f.Path) != f.Path || filepathDir(f.Path) != filepathDir(s.Files[0].Path) || disposable(f.Path) {
				return fmt.Errorf("bad file %q", f.Path)
			}
		}
		for _, a := range s.Acts {
			if !has(a.Path) || a.Tmp != "" && (a.Staged == nil || !disposable(a.Tmp) || filepathDir(a.Tmp) != filepathDir(a.Path)) {
				return fmt.Errorf("bad act on %q and %q", a.Path, a.Tmp)
			}
		}
	}
	return nil
}

// doSwapSQLite answers one line per act, in order: "DEL" or "OK" for one that
// is done; for the first that is not and all after it in the set, "HELD" (a
// program has the database open, or was about to open it), "KEPT" (the guest
// changed it), "AGAIN" (not come to) or "ERR <why>". No staged copy outlives
// the call.
func doSwapSQLite(r req) resp {
	if err := swapSQLiteCheck(r); err != nil {
		return resp{Error: err.Error()}
	}
	var fs unix.Statfs_t
	if err := unix.Statfs(r.Root, &fs); err != nil {
		return resp{Error: err.Error()}
	} else if !slices.Contains(swapOn, int64(fs.Type)) {
		return resp{Error: "swap_sqlite: unsupported filesystem"}
	}
	until := time.Now().Add(swapFor)
	if !swapLock(swapFor) {
		return resp{Error: "swap_sqlite: an earlier call still runs"}
	}
	defer swapMu.Unlock()
	var out []string
	for _, s := range r.Sets {
		done, why := 0, "AGAIN"
		if d, err := beneathDir(r.Root, s.Files[0].Path, false); err == nil {
			x := &database{sqliteSet: s, d: d, db: s.Files[0].Path, at: map[string]*heldFile{}}
			if time.Now().Before(until) {
				done, why = x.swap()
			}
			x.letGo()
			d.close()
		} else if why = "KEPT"; !errors.Is(err, unix.ENOENT) && !errors.Is(err, unix.ENOTDIR) {
			why = "ERR " + err.Error()
		}
		for i, a := range s.Acts {
			switch {
			case i >= done:
				out = append(out, why)
			case a.Tmp == "":
				out = append(out, "DEL")
			default:
				out = append(out, "OK")
			}
		}
	}
	return resp{OK: true, Results: out}
}

// database is one set of a call.
type database struct {
	sqliteSet
	d     leafDir
	db    string               // the database's path
	at    map[string]*heldFile // by path: the files of the set and the staged copies
	off   []*heldFile          // files of the set that are off their path
	since time.Time            // of the first lease
}

type heldFile struct {
	f    *os.File
	ino  uint64
	path string // where it was when it was held
	name string // off its path: its name now
}

var (
	errHeld  = errors.New("HELD")
	errKept  = errors.New("KEPT")
	errAgain = errors.New("AGAIN")
)

// swap does the acts, and says how many are done and why not the next one.
func (x *database) swap() (done int, why string) {
	x.since = time.Now()
	files := slices.Clone(x.Files)
	for _, a := range x.Acts {
		if a.Tmp != "" {
			files = append(files, sqliteFile{Path: a.Tmp, Was: a.Staged})
		}
	}
	for _, f := range files {
		if err := x.hold(f); err != nil {
			return 0, saidOf(err)
		}
	}
	for i := range x.Acts {
		between("act", "")
		if err := x.act(i); err != nil {
			if x.at[x.db] == nil {
				x.undo()
				i = 0
			}
			return i, saidOf(err)
		}
	}
	between("acted", "")
	return len(x.Acts), ""
}

func saidOf(err error) string {
	switch {
	case err == errHeld || err == errKept || err == errAgain:
		return err.Error()
	case errors.Is(err, unix.ENOENT) || errors.Is(err, unix.EEXIST):
		return errKept.Error() // the guest removed it, or made another
	}
	return "ERR " + err.Error()
}

// SQLite's locks on a database file are on these bytes, whatever its size
// (PENDING_BYTE, RESERVED_BYTE and the SHARED range).
var sqliteLock = unix.Flock_t{Type: unix.F_WRLCK, Start: 0x40000000, Len: 512}

// hold takes f as the host saw it, for this call alone.
func (x *database) hold(f sqliteFile) error {
	st, err := x.d.lstat(f.Path)
	if errors.Is(err, unix.ENOENT) && f.Was == nil {
		return nil
	} else if err != nil {
		return err
	} else if f.Was == nil || !f.Was.is(st) || st.Mode&unix.S_IFMT != unix.S_IFREG {
		return errKept
	}
	// To lock it takes a file open for writing. Closing one tells whoever
	// watches it that it was written, so a file in use is only read.
	var h *os.File
	for _, mode := range []int{unix.O_RDONLY, unix.O_RDWR} {
		if h != nil {
			h.Close()
		}
		if h, err = x.d.open(f.Path, mode|unix.O_NONBLOCK|unix.O_NOATIME, 0); errors.Is(err, unix.EWOULDBLOCK) {
			return errHeld // another has a lease on it
		} else if err != nil {
			return err
		}
		if _, err = setLease(h.Fd(), unix.F_SETLEASE, unix.F_WRLCK); err != nil {
			h.Close()
			if errors.Is(err, unix.EAGAIN) {
				return errHeld
			}
			return fmt.Errorf("no lease: %w", err)
		}
	}
	lk := sqliteLock
	if err = unix.FcntlFlock(h.Fd(), unix.F_OFD_SETLK, &lk); err == nil {
		err = unix.Fstat(int(h.Fd()), &st)
	}
	if err == nil && !f.Was.is(st) {
		err = errKept
	}
	if err != nil {
		h.Close()
		return err
	}
	x.at[f.Path] = &heldFile{f: h, ino: st.Ino, path: f.Path}
	return nil
}

// awaited: a program waits to open the file, or the kernel has let one.
func (h *heldFile) awaited() bool {
	l, err := unix.FcntlInt(h.f.Fd(), unix.F_GETLEASE, 0)
	return err != nil || l != unix.F_WRLCK
}

// act does one step, or puts back what it did of it.
func (x *database) act(i int) error {
	a := x.Acts[i]
	db, cur, staged := x.at[x.db], x.at[a.Path], x.at[a.Tmp]
	if db != nil && db.awaited() {
		return errHeld
	} else if db != nil && time.Since(x.since) > swapFor {
		return errAgain // stopped in between: what waits, waited enough
	}
	if cur == nil && staged == nil {
		return nil
	} else if cur == nil {
		// Without a database meanwhile (undo): it can still go back.
		if a.Path == x.db && slices.ContainsFunc(x.off, func(h *heldFile) bool { return h.path == x.db && h.awaited() }) {
			return errHeld
		}
		if err := x.d.renameFlags(a.Tmp, a.Path, unix.RENAME_NOREPLACE); err != nil {
			return err
		}
		x.at[a.Path] = staged
		delete(x.at, a.Tmp)
		between("put", "")
		return nil
	}
	to, flags := a.Tmp, uint(unix.RENAME_EXCHANGE)
	if to == "" {
		to, flags = newOffName(a.Path), unix.RENAME_NOREPLACE
	}
	if err := x.d.renameFlags(a.Path, to, flags); err != nil {
		return err
	}
	between("off", to)
	// Files that do not read as SQLite: there is no order of the steps that
	// keeps them whole but the one with no database meanwhile. That is over at
	// once, not after a wait, for a program would make a new one.
	apart := staged == nil && slices.ContainsFunc(x.Acts[i:], func(b sqliteAct) bool { return b.Tmp != "" && b.Path == a.Path })
	err := errKept // a program has put another file there by a rename
	if st, e := x.d.lstat(to); e == nil && st.Ino == cur.ino {
		if err = nil; a.Path == x.db && !apart && cur.opened() {
			err = errHeld
		}
	}
	if err != nil && x.d.renameFlags(to, a.Path, flags) == nil {
		return err
	}
	// Not put back, if it was to be: a program made or removed the file at
	// the path meanwhile, and that stands.
	cur.name = to
	x.off = append(x.off, cur)
	if delete(x.at, a.Path); staged != nil {
		x.at[a.Path] = staged
		delete(x.at, a.Tmp)
	}
	return nil
}

// opened reports whether a program that had looked the file up before it was
// taken from its path opens it, as soon as one does.
func (h *heldFile) opened() bool {
	for end := time.Now().Add(openWait); ; time.Sleep(openWait / 50) {
		last := time.Now().After(end)
		if h.awaited() {
			return true
		} else if last {
			return false
		}
	}
}

// undo takes away what was put beside a database that is off its path, and
// puts back what was there, the database last. If a program has made one
// meanwhile, that one stays, by itself.
func (x *database) undo() {
	for p, h := range x.at {
		if h.path != p && x.d.renameFlags(p, h.path, unix.RENAME_NOREPLACE) == nil {
			delete(x.at, p)
			x.at[h.path] = h
		}
	}
	slices.SortFunc(x.off, func(a, b *heldFile) int { return strings.Compare(b.path, a.path) }) // the database last
	n := len(x.off)
	if n == 0 || x.off[n-1].path != x.db {
		return // sidecars alone belong to nothing
	}
	for i, h := range x.off {
		if x.d.renameFlags(h.name, h.path, unix.RENAME_NOREPLACE) != nil {
			for _, h := range x.off[:i] {
				_ = x.d.renameFlags(h.path, h.name, unix.RENAME_NOREPLACE)
			}
			return
		}
	}
	for _, h := range x.off {
		x.at[h.path] = h
	}
	x.off = nil
}

// newOffName is a name for a file taken from path, one the host removes.
func newOffName(path string) string {
	id := make([]byte, 8)
	_, _ = rand.Read(id)
	return filepath.Join(filepathDir(path), ".pt-repl.sync"+hex.EncodeToString(id)+".tmp")
}

// letGo ends the call: who waits for a file at its path has it from here on.
func (x *database) letGo() {
	for p, h := range x.at {
		if !disposable(p) {
			h.f.Close() // its lock goes before its lease
			delete(x.at, p)
		}
	}
	for _, a := range x.Acts {
		between("let go", a.Path)
		if a.Tmp != "" {
			_ = x.d.remove(a.Tmp)
		}
	}
	for _, h := range x.at { // staged copies, which may have been at the path
		lockOut(h.f)
	}
	for _, h := range x.off {
		_ = x.d.remove(h.name)
		lockOut(h.f)
	}
}

// lockedOut are files without a name that are kept locked.
var lockedOut = struct {
	sync.Mutex
	files map[*os.File]bool
}{files: map[*os.File]bool{}}

const lockOutFor = time.Second

// lockOut keeps f locked for lockOutFor, and then for as long as a program has
// it open. It lets go of the lease, so none waits. A file that has another
// name (a hard link) is in use there.
func lockOut(f *os.File) {
	var st unix.Stat_t
	if unix.Fstat(int(f.Fd()), &st) != nil || st.Nlink > 0 {
		f.Close()
		return
	}
	_, _ = setLease(f.Fd(), unix.F_SETLEASE, unix.F_UNLCK)
	lockedOut.Lock()
	defer lockedOut.Unlock()
	lockedOut.files[f] = true
	time.AfterFunc(lockOutFor, func() { lockOutLook(f) })
}

func lockOutLook(f *os.File) {
	lockedOut.Lock()
	defer lockedOut.Unlock()
	if !lockedOut.files[f] {
		return
	}
	if _, err := setLease(f.Fd(), unix.F_SETLEASE, unix.F_WRLCK); errors.Is(err, unix.EAGAIN) {
		time.AfterFunc(lockOutFor, func() { lockOutLook(f) })
		return
	}
	delete(lockedOut.files, f)
	f.Close()
}

// lockOutEnd lets go of all of them: a volume with an open file on it cannot
// be unmounted.
func lockOutEnd() {
	lockedOut.Lock()
	defer lockedOut.Unlock()
	for f := range lockedOut.files {
		f.Close()
	}
	clear(lockedOut.files)
}
