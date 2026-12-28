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
// No lease keeps a program from renaming a file of its own to a path. So what
// a rename here takes from one is compared with what is held (swapAt), and one
// of a program's goes back (giveBack). Until then it has a name that no search
// removes, as in swapfiles.go. Nothing is deleted, or taken from a path to go
// back, that is not a file this call holds. A file that a program puts over
// one of ours came later, and stands.
//
// When it cannot go on, the steps are taken back in the opposite order (undo):
// so it only passes through what the steps passed through.
//
// Left:
//   - A program that looked the path up and is stopped for more than openWait
//     before it opens the file. It would write to a file without a name, and to
//     the -wal of the database that has one. So a file that is off its path
//     stays locked the way SQLite locks a database, for lockOutFor and then
//     until no program has it open (lockOut): that program finds its database
//     locked. One that is stopped for longer than lockOutFor, inside its open,
//     is not locked out. The kernel takes a lease away after lease-break-time
//     (45 s), which a call ends long before; if it is stopped that long, the
//     locks hold still. They end with the agent.
//   - Files that do not read as SQLite, an encrypted database, can only change
//     with no database at the path in between (apart). One that a program puts
//     there then has sidecars of another beside it until the next step sees
//     it, or for good if the agent is killed before. SQLite deletes those when
//     it makes a new database.
//   - A disk that does not write the folder in swapFor (sync).
//
// An agent that ends half way leaves staged copies and files it took from
// their path, under names the host removes (disposable): each is a version
// that a commit has. Between a rename and its check one can have a kept name:
// the host gives that its conflict copy name.

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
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
	if len(r.Sets) == 0 || len(r.Sets) > sqliteSetsMax {
		return fmt.Errorf("1 to %d databases", sqliteSetsMax)
	} else if err := swapRootCheck(r); err != nil {
		return err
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
	until := time.Now().Add(swapFor)
	if !swapLock(swapFor) {
		return resp{Error: "swap_sqlite: an earlier call still runs"}
	}
	defer swapMu.Unlock()
	var out []string
	for _, s := range r.Sets {
		done, why := 0, "AGAIN"
		if d, err := beneathDir(r.Root, s.Files[0].Path, false); err == nil {
			x := &database{sqliteSet: s, d: d, db: s.Files[0].Path, label: r.Label, at: map[string]*heldFile{}}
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
	db    string // the database's path
	label string // of a conflict copy
	held  []*heldFile
	at    map[string]*heldFile // where each of held is, as far as this call knows
	since time.Time            // of the first lease
	did   []sqliteName         // the acts done so far
	apart bool                 // the database goes before its sidecars change
	moved bool                 // a file has another name than before the call
}

// sqliteName is where an act took a file from, or put it, and the name that
// has what is not at the path.
type sqliteName struct{ path, off string }

type heldFile struct {
	f    *os.File
	ino  uint64
	path string // where it was when it was held
}

// saidErr is an answer of doSwapSQLite.
type saidErr string

func (e saidErr) Error() string { return string(e) }

const (
	errHeld  = saidErr("HELD")
	errKept  = saidErr("KEPT")
	errAgain = saidErr("AGAIN")
)

// swap does the acts, and says how many are done and why not the next one.
func (x *database) swap() (done int, why string) {
	var fs unix.Statfs_t
	if err := unix.Fstatfs(x.d.fd, &fs); err != nil {
		return 0, saidOf(err)
	} else if !slices.Contains(swapOn, int64(fs.Type)) {
		return 0, "ERR unsupported filesystem"
	}
	folder, err := openFolder(x.d) // for sync: when it fails, nothing is done
	if err != nil {
		return 0, saidOf(err)
	}
	defer folder.Close()
	x.since = time.Now()
	files := slices.Clone(x.Files)
	for i, a := range x.Acts {
		if a.Tmp != "" {
			files = append(files, sqliteFile{Path: a.Tmp, Was: a.Staged})
		} else if a.Path == x.db {
			x.apart = i < len(x.Acts)-1
		}
	}
	for _, f := range files {
		if err := x.hold(f); err != nil {
			return 0, saidOf(err)
		}
	}
	for i := 0; i < len(x.Acts) && err == nil; i++ {
		between("act", "")
		if err = x.act(x.Acts[i]); err == nil {
			done++
		}
	}
	if err == nil && x.missed() {
		err = errHeld
	}
	if err != nil && x.at[x.db] == nil {
		done, err = 0, x.undo(err)
	}
	if e := x.sync(folder); e != nil { // the disk has the old names
		if done = 0; err == nil {
			err = e
		}
		err = x.undo(err)
	}
	between("acted", "")
	if err != nil {
		return done, saidOf(err)
	}
	return done, ""
}

// missed: a program waits for the database that was at the path, and none is
// there. That one can still go back.
func (x *database) missed() bool {
	return x.at[x.db] == nil && slices.ContainsFunc(x.held, func(h *heldFile) bool { return h.path == x.db && h.awaited() })
}

func saidOf(err error) string {
	var said saidErr
	switch {
	case errors.As(err, &said):
		return string(said)
	case errors.Is(err, unix.ENOENT) || errors.Is(err, unix.EEXIST):
		return string(errKept) // the guest removed it, or made another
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
	x.held = append(x.held, x.at[f.Path])
	return nil
}

// awaited: a program waits to open the file, or the kernel has let one.
func (h *heldFile) awaited() bool {
	l, err := unix.FcntlInt(h.f.Fd(), unix.F_GETLEASE, 0)
	return err != nil || l != unix.F_WRLCK
}

// is reports whether the file at name is h. nil: whether there is none.
func (x *database) is(name string, h *heldFile) bool {
	st, err := x.d.lstat(name)
	if h == nil {
		return errors.Is(err, unix.ENOENT)
	}
	return err == nil && st.Ino == h.ino // h is open: no other gets its number
}

// act does one step, or takes it back.
func (x *database) act(a sqliteAct) error {
	db := x.at[x.db]
	switch {
	case db != nil && db.awaited() || x.missed():
		return errHeld
	case db != nil && time.Since(x.since) > swapFor:
		return errAgain // stopped in between: what waits, waited enough
	case x.overtaken():
		return errKept
	}
	cur, off := x.at[a.Path], a.Tmp
	if cur == nil && x.at[off] == nil {
		return nil
	} else if off == "" {
		off = newOffName(a.Path)
	}
	off, err := x.swapAt(a.Path, off)
	if err != nil {
		return err
	}
	x.did = append(x.did, sqliteName{a.Path, off})
	between("off", off)
	// Files that do not read as SQLite: there is no order of the steps that
	// keeps them whole but the one with no database meanwhile. That is over at
	// once, not after a wait, for a program would make a new one.
	if cur == nil || a.Path != x.db || x.apart || !cur.opened() {
		return nil
	}
	between("opened", off)
	if x.overtaken() {
		return errKept // the program that waits finds its database locked
	} else if err := x.back(); err != nil {
		return err
	}
	return errHeld
}

// overtaken: a program has removed the database this call has at the path, or
// put another there. That stands (undo).
func (x *database) overtaken() bool {
	if x.is(x.db, x.at[x.db]) {
		return false
	}
	if !x.is(x.db, nil) {
		delete(x.at, x.db)
	}
	return true
}

// swapAt exchanges the files at path and at off, a name of this call's own, or
// moves the one that there is to the other name. Done twice it changes nothing.
// It returns the name that what was at the path has now.
func (x *database) swapAt(path, off string) (string, error) {
	cur, in := x.at[path], x.at[off]
	if cur == nil {
		between("rename", path)
		err := x.rename(off, path)
		x.moved = x.moved || err == nil
		between("renamed", path)
		return off, err // a program that puts another there from now on stands
	}
	kept, how := newKeptName(path, x.label), uint(unix.RENAME_NOREPLACE)
	if in != nil {
		if err := x.rename(off, kept); err != nil {
			return off, err
		}
		how = unix.RENAME_EXCHANGE
	}
	between("rename", kept)
	if err := x.d.renameFlags(path, kept, how); err != nil {
		if in != nil {
			_ = x.rename(kept, off)
		}
		return off, err
	}
	x.moved = true
	between("renamed", kept)
	delete(x.at, kept)
	delete(x.at, path)
	if in != nil {
		x.at[path] = in
	}
	if !x.is(kept, cur) {
		return off, x.giveBack(kept, path)
	}
	x.at[kept] = cur
	if x.rename(kept, off) != nil {
		return kept, nil
	}
	return off, nil
}

// rename gives a held file a name that is free.
func (x *database) rename(from, to string) error {
	err := x.d.renameFlags(from, to, unix.RENAME_NOREPLACE)
	if err == nil {
		x.at[to] = x.at[from]
		delete(x.at, from)
	}
	return err
}

// giveBack returns a program's file to its path. It had put it there right
// before a rename here took what was at the path to kept. If it has put yet
// another there by now, one of the two gets the name of a conflict copy, or
// stays at the one it has, for the host to try again.
func (x *database) giveBack(kept, path string) error {
	ours := x.at[path]
	delete(x.at, path)
	if ours != nil && x.is(path, ours) {
		if x.d.renameFlags(kept, path, unix.RENAME_EXCHANGE) == nil && x.is(kept, ours) {
			x.at[kept] = ours
			_ = x.rename(kept, newOffName(path))
			return errKept
		}
	} else if x.d.renameFlags(kept, path, unix.RENAME_NOREPLACE) == nil {
		return errKept
	}
	to, err := x.d.conflictCopy(kept, path, x.label)
	if err != nil {
		return saidErr("ERR a program's file is at " + kept + ": " + err.Error())
	}
	return saidErr("KEPT COPY " + to)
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

// back takes the last act back.
func (x *database) back() error {
	last := len(x.did) - 1
	_, err := x.swapAt(x.did[last].path, x.did[last].off)
	if err == nil {
		x.did = x.did[:last]
	}
	return err
}

// undo takes the acts back, the last one first, and returns why: or what went
// wrong. It stops there, so no database comes back beside a sidecar that could
// not go. If a program has made one meanwhile, that one stays, by itself.
func (x *database) undo(why error) error {
	for !x.overtaken() && len(x.did) > 0 {
		if err := x.back(); err != nil {
			why = err
			break
		}
	}
	if x.at[x.db] != nil || x.is(x.db, nil) {
		return why
	}
	for _, f := range x.Files[1:] {
		if x.at[f.Path] != nil {
			if _, err := x.swapAt(f.Path, newOffName(f.Path)); err != nil {
				why = err
			}
		}
	}
	return why
}

// newOffName is a name for a file taken from path, one the host removes.
func newOffName(path string) string {
	id := make([]byte, 8)
	_, _ = rand.Read(id)
	return filepath.Join(filepathDir(path), ".pt-repl.sync"+hex.EncodeToString(id)+".tmp")
}

var ( // tests
	openFolder = func(d leafDir) (*os.File, error) { return d.open(".", unix.O_RDONLY|unix.O_DIRECTORY, 0) }
	syncFolder = (*os.File).Sync
)

// sync has the names outlast a power cut before a program can have the
// database. What it then commits, and is told is safe, can be in the database
// file alone (journal_mode MEMORY and OFF, fdatasync): that does not write the
// folder, and the cut would bring back the file that was there before. A disk
// that takes longer than swapFor is not waited for: then only such a commit
// made before it is done can go that way.
func (x *database) sync(folder *os.File) error {
	if !x.moved {
		return nil
	}
	done := make(chan error, 1)
	go func() { done <- syncFolder(folder) }()
	select {
	case err := <-done:
		if err != nil {
			return saidErr("ERR the folder is not written: " + err.Error())
		}
	case <-time.After(swapFor):
	}
	return nil
}

// letGo ends the call: who waits for a file at its path has it from here on.
func (x *database) letGo() {
	live := func(p string) bool {
		return slices.ContainsFunc(x.Files, func(f sqliteFile) bool { return f.Path == p })
	}
	for p, h := range x.at {
		if live(p) {
			h.release()
			delete(x.at, p)
		}
	}
	for _, a := range x.Acts {
		between("let go", a.Path)
		if st, err := x.d.lstat(a.Tmp); a.Tmp != "" && x.at[a.Tmp] == nil && err == nil && a.Staged.is(st) {
			_ = x.d.remove(a.Tmp) // not come to be held
		}
	}
	for p, h := range x.at {
		if x.is(p, h) {
			_ = x.d.remove(p)
		}
	}
	for _, h := range x.held {
		h.release()
	}
}

func (h *heldFile) release() {
	if h.f != nil {
		lockOut(h.f)
	}
	h.f = nil
}

// lockedOut are files without a name that are kept locked, and the filesystem
// each is on.
var lockedOut = struct {
	sync.Mutex
	files map[*os.File]uint64
}{files: map[*os.File]uint64{}}

var lockOutFor = time.Second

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
	lockedOut.files[f] = st.Dev
	time.AfterFunc(lockOutFor, func() { lockOutLook(f) })
}

func lockOutLook(f *os.File) {
	lockedOut.Lock()
	defer lockedOut.Unlock()
	if _, ok := lockedOut.files[f]; !ok {
		return
	}
	if _, err := setLease(f.Fd(), unix.F_SETLEASE, unix.F_WRLCK); errors.Is(err, unix.EAGAIN) {
		time.AfterFunc(lockOutFor, func() { lockOutLook(f) })
		return
	}
	delete(lockedOut.files, f)
	f.Close()
}

// lockOutEnd lets go of those on the filesystem dev: a volume with an open
// file on it cannot be unmounted.
func lockOutEnd(dev uint64) {
	lockedOut.Lock()
	defer lockedOut.Unlock()
	for f, on := range lockedOut.files {
		if on == dev {
			f.Close()
			delete(lockedOut.files, f)
		}
	}
}
