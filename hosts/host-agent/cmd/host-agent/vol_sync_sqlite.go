package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Drive sync of SQLite databases (see volimg/sqlitefam.go). A database and
// its -wal, -journal and -shm reach the guest as one guarded set, never file
// by file, and no two of its files ever come from different versions: a
// hot journal next to the next version's database would be rolled back into
// it, a WAL's frames laid over it, and a reader would see or keep a corrupt
// database. So head's version reaches the guest as ONE file, its committed
// content (volimg.SQLiteImage: the WAL checkpointed, a hot journal rolled
// back), and never with a sidecar. The steps, each a rename or an unlink
// the guest's filesystem makes atomically, so a reader or a crash between
// any two finds a whole database:
//
//  1. The guest's own version, when its sidecars add to its database file
//     (committed WAL frames, a hot journal), first becomes one file too: its
//     committed content renamed over the database. Beside its old sidecars
//     it is still the same database (a checkpoint or rollback of it writes
//     only what it already holds), and without them as well.
//  2. Its -wal and -journal go. Removing a hot journal before step 1 would
//     have committed the transaction it undoes.
//  3. Head's committed content is renamed over the database, or, when head
//     removed the database, it goes. It goes last: a database that a program
//     finds missing and puts there again would have the old one's -wal.
//
// "-shm" is never written: SQLite rebuilds it when the first connection
// opens the database (none is open: see below). It is removed with the
// -wal, first, as SQLite's own close does: a connection that could not
// clean up (killed, or its database renamed over: SQLite then skips the
// close's checkpoint and delete) leaves both, and an -shm without its -wal
// would stay in that mount's tree alone, which no other mount or head has.
// An -shm beside no -wal or -journal at all (no connection has the database
// open: a WAL connection always has its -wal) goes the same way.
//
// A set runs only while every member is still what the guest committed (a
// guest writing the database keeps its own: its next commit and the merge
// decide), re-checked right before each step, and while no process in the
// guest holds a member open. A connection open across the steps would go on
// using the files it opened: its writes would land in an unlinked file, its
// rollback journal or its checkpoint's WAL delete would reach the new
// database by name. A database in use is left for a sync after it closes:
// the sync does not report the mount at head and syncs it again soon
// (volSyncFollowUp). Renaming over a database only readers hold is no safer
// in WAL mode: they share the -shm index of the old WAL with whoever opens
// the new file. An agent that has swap_sqlite (swapSets) also keeps programs
// from opening a member while the set runs; the script of an older one
// cannot. Only with the first is a database that has no -wal and no -journal
// on either side a set too (volSQLiteAlone).
//
// Head's content is recorded with vold (Adopt) under volimg.SQLiteCanonVid:
// the next commit of the mount does not send it as its own write, and the
// next sync sees the guest already holds it.

// volSQLiteFam is one database among a sync's changes: its database, -wal
// and -journal entries in the guest's commit (m) and in head (h).
type volSQLiteFam struct {
	key  string
	m, h [3]*volimg.Entry
}

type volSQLiteFams map[string]*volSQLiteFam

// has reports whether p is a member of one of the databases (-shm too).
func (f volSQLiteFams) has(p string) bool {
	if f[p] != nil {
		return true
	}
	db, ok := volimg.SQLiteSidecar(p)
	return ok && f[db] != nil
}

// volSQLiteFamilies finds the databases among changes (M to head): a changed
// sidecar, or a changed file with a -wal or -journal beside it in M or head,
// or one of alone (volSQLiteAlone). The database file must exist on one side
// and every member present on either side must be a regular file; anything
// else syncs per file.
func volSQLiteFamilies(ctx context.Context, mIdx, hIdx *volimg.Index, changes []volimg.Change, alone map[string]bool) (volSQLiteFams, error) {
	cand := map[string]bool{}
	for _, ch := range changes {
		if db, ok := volimg.SQLiteSidecar(ch.Path); ok {
			cand[db] = true
			continue
		}
		e := ch.M
		if e == nil {
			e = ch.B
		}
		if e == nil || e.Type != volimg.TypeFile || cand[ch.Path] {
			continue
		}
		if alone[ch.Path] {
			cand[ch.Path] = true
			continue
		}
		for _, s := range []string{"-wal", "-journal"} {
			_, inM, err := mIdx.Lookup(ctx, ch.Path+s)
			if err != nil {
				return nil, err
			}
			_, inH, err := hIdx.Lookup(ctx, ch.Path+s)
			if err != nil {
				return nil, err
			}
			if inM || inH {
				cand[ch.Path] = true
				break
			}
		}
	}
	out := volSQLiteFams{}
next:
	for k := range cand {
		if k == "" || !volimg.ValidIndexPath(k) {
			continue
		}
		f := &volSQLiteFam{key: k}
		mem := volimg.SQLiteMembers(k)
		hasDB := false
		for i, p := range mem {
			me, inM, err := mIdx.Lookup(ctx, p)
			if err != nil {
				return nil, err
			}
			he, inH, err := hIdx.Lookup(ctx, p)
			if err != nil {
				return nil, err
			}
			if (inM && me.Type != volimg.TypeFile) || (inH && he.Type != volimg.TypeFile) {
				continue next
			}
			if i < 3 {
				if inM {
					f.m[i] = me
				}
				if inH {
					f.h[i] = he
				}
			}
			hasDB = hasDB || (i == 0 && (inM || inH))
		}
		if hasDB {
			out[k] = f
		}
	}
	return out, nil
}

// volSQLiteAlone finds the databases among changes that the guest has, by their
// name or first bytes, whether they have a sidecar or not. Most have none while
// no transaction runs. As an ordinary file, one that a program keeps open got
// the new version all the same after volSwapBusyFor, and SQLite then refuses
// that program every write (its file was moved); and a -wal the guest made
// since its commit stayed beside a database it does not belong to. It is one
// when either side is: m and h are the images of the guest's commit and of head.
//
// One that is new to the guest is an ordinary file. It only goes in place where
// no file is (RENAME_NOREPLACE): a program that made one first keeps that one,
// and no program can have an older one open. With a sidecar it is a set anyway.
func volSQLiteAlone(ctx context.Context, gw *volgw.Gateway, org string, changes []volimg.Change, m, h func() (*volimg.ImageMap, error)) (map[string]bool, error) {
	out := map[string]bool{}
	var mu sync.Mutex
	found := func(p string) {
		mu.Lock()
		out[p] = true
		mu.Unlock()
	}
	var wg sync.WaitGroup
	defer wg.Wait()
	sem := make(chan struct{}, 16)
	for _, ch := range changes {
		if ch.B == nil || ch.B.Type != volimg.TypeFile || ch.M != nil && ch.M.Type != volimg.TypeFile {
			continue
		}
		if volSQLiteName(ch.Path) {
			found(ch.Path)
			continue
		}
		for _, side := range []struct {
			e     *volimg.Entry
			image func() (*volimg.ImageMap, error)
		}{{ch.B, m}, {ch.M, h}} {
			if side.e == nil || side.e.Size == 0 || side.e.Size%512 != 0 { // whole pages, of 512 bytes at least
				continue
			}
			img, err := side.image()
			if err != nil {
				return nil, err
			}
			sem <- struct{}{}
			wg.Add(1)
			go func() {
				defer func() { <-sem; wg.Done() }()
				if volLogIsSQLite(ctx, gw, org, img, side.e) {
					found(ch.Path)
				}
			}()
		}
	}
	return out, nil
}

// paths lists every member the sync must stat.
func (f volSQLiteFams) paths() []string {
	var out []string
	for k := range f {
		mem := volimg.SQLiteMembers(k)
		out = append(out, mem[:]...)
	}
	return out
}

// split sorts the databases head removes whole (applied before the deletes,
// so their directory can go) from the rest (applied after the writes, once
// their directory exists).
func (f volSQLiteFams) split() (gone, rest []*volSQLiteFam) {
	for _, x := range f {
		if x.h == [3]*volimg.Entry{} {
			gone = append(gone, x)
		} else {
			rest = append(rest, x)
		}
	}
	sort.Slice(gone, func(i, j int) bool { return gone[i].key < gone[j].key })
	sort.Slice(rest, func(i, j int) bool { return rest[i].key < rest[j].key })
	return gone, rest
}

// volSQLiteSrc gives the contents of the versions a sync moves databases
// between (M, the guest's last commit, and head) and stages a file in the
// guest.
type volSQLiteSrc struct {
	m, h  func(e *volimg.Entry) (volimg.SQLiteFile, error)
	stage func(ctx context.Context, p string, e *volimg.Entry, mtimeNs int64, body func(io.Writer) error) (string, error)
	// drop removes staged files a set will not use.
	drop func(ctx context.Context, tmps []string) error
	// record, when set, records the copies with vold before the sets run
	// (their stat is the staged file's: a rename keeps it), and the removal of
	// a whole database. settled hears of the staged files the sets renamed or
	// removed. Without record the copies are returned for the caller to record
	// after.
	record  func(ctx context.Context, entries []vold.AdoptEntry) error
	settled func(tmps []string)
}

// volSQLiteSet is one database's guarded set: no member may be held open,
// every guard must hold, then the acts run in order while each finds its
// path as expected.
type volSQLiteSet struct {
	key    string
	held   []string    // members a process holding open keeps the set back
	guards [][2]string // path, expected stat line (MISSING: absent)
	locals [4]volLocal // the members as the sync saw them
	acts   []volSQLiteAct
	fam    [3][16]byte // head's member vids (volSyncedFile.fam)
}

type volSQLiteAct struct {
	rm        bool
	path, tmp string
	// expect is the path's stat line right before the act (MISSING:
	// absent); "@" is whatever the set's previous rename put there.
	expect string
	id     string   // the staged copy's stat line (statStaged)
	vid    [16]byte // adopted with this vid once in place (zero: not)
}

func (s *volSQLiteSet) tmps() []string {
	var out []string
	for _, a := range s.acts {
		if !a.rm {
			out = append(out, a.tmp)
		}
	}
	return out
}

func volSQLiteFamVids(es [3]*volimg.Entry) (v [3][16]byte) {
	for i, e := range es {
		if e != nil {
			v[i] = e.Vid
		}
	}
	return v
}

// planSQLite decides one database's set. nil: nothing to do (the guest
// holds head's content, or nothing differs); kept: the guest changed a
// member since its commit, and its version stays. Files it stages belong to
// the returned set.
func planSQLite(ctx context.Context, f *volSQLiteFam, locals map[string]volLocal, done map[string]volSyncedFile, src volSQLiteSrc) (set *volSQLiteSet, kept bool, err error) {
	mem := volimg.SQLiteMembers(f.key)
	var l [3]volLocal
	for i := range l {
		l[i] = locals[mem[i]]
	}
	sidecars := l[1].exists || l[2].exists
	shm := locals[mem[3]]
	shm.exists = shm.exists && shm.raw != "" // removed only when guardable
	fam, hv := volSQLiteFamVids(f.h), volimg.SQLiteCanonVid(f.h)
	all := [4]volLocal{l[0], l[1], l[2], locals[mem[3]]}
	// atHead: head's content and no sidecar; a stale -shm only goes.
	atHead := func() (*volSQLiteSet, bool, error) {
		if !shm.exists {
			return nil, false, nil
		}
		return &volSQLiteSet{key: f.key, fam: fam, held: mem[:], locals: all,
			guards: [][2]string{{mem[0], l[0].raw}, {mem[1], "MISSING"}, {mem[2], "MISSING"}},
			acts:   []volSQLiteAct{{rm: true, path: mem[3], expect: shm.raw}}}, false, nil
	}
	if d, ok := done[f.key]; ok && f.h[0] != nil && d.fam == fam && d.raw != "" && l[0].raw == d.raw && !sidecars {
		return atHead() // this sync's copy of head's version, untouched since
	}
	for i := 0; i < 3; i++ {
		if !l[i].matches(f.m[i]) || (l[i].exists && l[i].raw == "") {
			return nil, true, nil // changed here since the commit, or not guardable
		}
	}
	if f.h[0] != nil && f.m[0] != nil && f.m[0].Vid == hv && !sidecars {
		return atHead() // the guest's commit holds head's content
	}
	set = &volSQLiteSet{key: f.key, fam: fam, locals: all}
	defer func() {
		if err != nil || set == nil || len(set.acts) == 0 {
			if set != nil {
				_ = src.drop(ctx, set.tmps())
			}
			set = nil
		}
	}()
	var expect [3]string
	for i := 0; i < 3; i++ {
		expect[i] = "MISSING"
		if l[i].exists {
			expect[i] = l[i].raw
		}
		set.guards = append(set.guards, [2]string{mem[i], expect[i]})
	}
	set.held = mem[:]
	rm := func(i int) {
		if i == 1 && shm.exists {
			// The -shm before the -wal, the order of SQLite's own close.
			set.acts = append(set.acts, volSQLiteAct{rm: true, path: mem[3], expect: shm.raw})
		}
		if l[i].exists {
			set.acts = append(set.acts, volSQLiteAct{rm: true, path: mem[i], expect: expect[i]})
		}
	}
	var oImg *volimg.SQLiteImage
	if sidecars && l[0].exists {
		oImg, err = volSQLiteImage(src.m, f.m)
		if errors.Is(err, volimg.ErrNotSQLite) {
			return set, false, planSQLiteFiles(ctx, set, f, l, expect, src)
		} else if err != nil {
			return set, false, err
		}
		if oImg.Alone && f.h[0] != nil && f.m[0].Vid == hv {
			// Head's content already, beside sidecars that add nothing to
			// it (an empty or zeroed journal): they only go.
			rm(1)
			rm(2)
			return set, false, nil
		}
	}
	var hImg *volimg.SQLiteImage
	if f.h[0] != nil {
		hImg, err = volSQLiteImage(src.h, f.h)
		if errors.Is(err, volimg.ErrNotSQLite) {
			return set, false, planSQLiteFiles(ctx, set, f, l, expect, src)
		} else if err != nil {
			return set, false, err
		}
	}
	dbExpect := expect[0]
	if sidecars {
		if oImg != nil && !oImg.Alone {
			tmp, err := src.stage(ctx, mem[0], volSQLiteTemplate(f.m[0], oImg.Size), f.m[0].MtimeNs, func(w io.Writer) error { return oImg.Write(w, false) })
			if err != nil {
				return set, false, err
			}
			set.acts = append(set.acts, volSQLiteAct{path: mem[0], tmp: tmp, expect: expect[0]})
			dbExpect = "@"
		}
		rm(1)
		rm(2)
	} else {
		rm(1) // no -wal: only a stale -shm, if any
	}
	if f.h[0] == nil {
		if l[0].exists {
			set.acts = append(set.acts, volSQLiteAct{rm: true, path: mem[0], expect: dbExpect})
		}
		return set, false, nil
	}
	var mtime int64
	for _, e := range f.h {
		if e != nil {
			mtime = max(mtime, e.MtimeNs)
		}
	}
	tmp, err := src.stage(ctx, mem[0], volSQLiteTemplate(f.h[0], hImg.Size), mtime, func(w io.Writer) error { return hImg.Write(w, false) })
	if err != nil {
		return set, false, err
	}
	set.acts = append(set.acts, volSQLiteAct{path: mem[0], tmp: tmp, expect: dbExpect, vid: hv})
	return set, false, nil
}

// planSQLiteFiles is the set of a database whose files do not read as
// SQLite (an encrypted one, or files that only look like one's): head's
// members exactly, and every sidecar changed while the database file is
// absent, so no state pairs one version's database with another's sidecar.
// One that both have is replaced by one rename, so a program that makes a new
// database meanwhile finds the one or the other, and SQLite then deletes it.
func planSQLiteFiles(ctx context.Context, set *volSQLiteSet, f *volSQLiteFam, l [3]volLocal, expect [3]string, src volSQLiteSrc) error {
	mem := volimg.SQLiteMembers(f.key)
	set.acts = nil
	same := func(i int) bool { return f.m[i] != nil && f.h[i] != nil && f.m[i].Vid == f.h[i].Vid }
	stage := func(i int, exp string) error {
		tmp, err := src.stage(ctx, mem[i], f.h[i], f.h[i].MtimeNs, func(w io.Writer) error {
			r, err := src.h(f.h[i])
			if err != nil {
				return err
			}
			_, err = io.Copy(w, io.NewSectionReader(r, 0, r.Size()))
			return err
		})
		if err != nil {
			return err
		}
		set.acts = append(set.acts, volSQLiteAct{path: mem[i], tmp: tmp, expect: exp, vid: f.h[i].Vid})
		return nil
	}
	if !l[1].exists && !l[2].exists && f.h[1] == nil && f.h[2] == nil {
		if same(0) {
			return nil
		}
		return stage(0, expect[0])
	}
	current := same(0)
	for i := 1; i < 3; i++ {
		current = current && ((f.m[i] == nil && f.h[i] == nil) || same(i))
	}
	if current {
		return nil
	}
	if l[0].exists {
		set.acts = append(set.acts, volSQLiteAct{rm: true, path: mem[0], expect: expect[0]})
	}
	for i := 1; i < 3; i++ {
		if l[i].exists && f.h[i] == nil {
			set.acts = append(set.acts, volSQLiteAct{rm: true, path: mem[i], expect: expect[i]})
		}
	}
	for i := 1; i < 3; i++ {
		if f.h[i] != nil && !same(i) {
			if err := stage(i, expect[i]); err != nil {
				return err
			}
		}
	}
	if f.h[0] == nil {
		return nil
	}
	return stage(0, "MISSING")
}

// gone are the records of the set's removals when head has removed the whole
// database f (volSyncRemoveFiles has them for other files). A -wal that goes
// because head's version has none is no removal of a file: the set brings the
// database it belongs to.
func (s *volSQLiteSet) gone(f *volSQLiteFam) (out []vold.AdoptEntry) {
	if f.h != ([3]*volimg.Entry{}) {
		return nil
	}
	mem := volimg.SQLiteMembers(f.key)
	for _, a := range s.acts {
		for i, e := range f.m {
			if a.rm && a.path == mem[i] && e != nil {
				out = append(out, vold.AdoptEntry{Path: a.path, Vid: volimg.VidString(e.Vid), Gone: true})
			}
		}
	}
	return out
}

// volSQLiteTemplate is e with the size of the file staged for it.
func volSQLiteTemplate(e *volimg.Entry, size int64) *volimg.Entry {
	t := *e
	t.Size = uint64(size)
	return &t
}

// volSQLiteImage reads one version's committed content.
func volSQLiteImage(read func(*volimg.Entry) (volimg.SQLiteFile, error), es [3]*volimg.Entry) (*volimg.SQLiteImage, error) {
	var fs [3]volimg.SQLiteFile
	for i, e := range es {
		if e == nil {
			continue
		}
		r, err := read(e)
		if err != nil {
			return nil, err
		}
		fs[i] = r
	}
	return volimg.SQLiteCommitted(volimg.SQLiteFiles{DB: fs[0], WAL: fs[1], Journal: fs[2]})
}

// applySQLite brings each database to head's version as one guarded set.
func (g volGuestFS) applySQLite(ctx context.Context, fams []*volSQLiteFam, locals map[string]volLocal,
	done map[string]volSyncedFile, src volSQLiteSrc) (applied, kept int, adopt []vold.AdoptEntry, err error) {
	if len(fams) == 0 {
		return
	}
	swap := g.guardedSets
	if g.sqlite {
		swap = g.swapSets
	}
	var sets []*volSQLiteSet
	var gone []vold.AdoptEntry
	for _, f := range fams {
		set, k, err := planSQLite(ctx, f, locals, done, src)
		if err != nil {
			for _, s := range sets {
				_ = src.drop(ctx, s.tmps())
			}
			return applied, kept, adopt, err
		}
		if k {
			kept++
		}
		if set != nil {
			sets = append(sets, set)
			gone = append(gone, set.gone(f)...)
		}
	}
	// Under a step hold (a sync's), commits are held from the record
	// through the swaps only, never while the sets were staged.
	if len(sets) > 0 && g.stepHold != nil {
		release, err := g.stepHold(ctx)
		if err != nil {
			for _, s := range sets {
				_ = src.drop(ctx, s.tmps())
			}
			return applied, kept, adopt, err
		}
		defer release()
	}
	entries, err := g.statStaged(ctx, sets)
	if entries = append(entries, gone...); err == nil && src.record != nil && len(entries) > 0 {
		err = src.record(ctx, entries)
	}
	if err != nil {
		for _, s := range sets {
			_ = src.drop(ctx, s.tmps())
		}
		return applied, kept, adopt, err
	}
	recorded := src.record != nil
	res, err := swap(ctx, sets)
	if err != nil {
		return applied, kept, adopt, err
	}
	refused := map[string]bool{}
	for i, set := range sets {
		for j, a := range set.acts {
			refused[a.path] = a.rm && !res[i][j].done
		}
	}
	if src.record != nil {
		volRefused(ctx, src.record, gone, refused)
	}
	if src.settled != nil {
		var tmps []string
		for _, s := range sets {
			tmps = append(tmps, s.tmps()...)
		}
		src.settled(tmps)
	}
	for i, set := range sets {
		all := true
		for j, a := range set.acts {
			r := res[i][j]
			if !r.done {
				if all && r.tag == "HELD" {
					log.Printf("[host-agent] %s: sync: %s is open in the guest; it stays at the guest's version until a later sync", g.sandboxID, set.key)
				} else if all && r.tag != "KEPT" {
					log.Printf("[host-agent] %s: sync: %s stays at the guest's version until a later sync: %s", g.sandboxID, set.key, r.tag)
				}
				all = false
				continue
			}
			if a.rm || a.vid == ([16]byte{}) {
				continue
			}
			if !recorded {
				_, _, ino, _ := volParseStatLine(r.raw)
				adopt = append(adopt, vold.AdoptEntry{Path: a.path, Vid: volimg.VidString(a.vid), Size: r.size, MtimeMs: r.mtimeMs, Ino: ino})
			}
			if a.path == set.key && r.raw != "" {
				done[set.key] = volSyncedFile{vid: a.vid, raw: r.raw, fam: set.fam}
			}
		}
		if all {
			applied++
		} else {
			kept++
		}
	}
	return applied, kept, adopt, nil
}

// statStaged stats the staged copies the sets will put in place (their act's
// id), and returns the adoption records of those that are head's files.
func (g volGuestFS) statStaged(ctx context.Context, sets []*volSQLiteSet) ([]vold.AdoptEntry, error) {
	var abs []string
	byAbs := map[string]*volSQLiteAct{}
	for _, s := range sets {
		for k := range s.acts {
			if a := &s.acts[k]; !a.rm {
				abs = append(abs, g.abs(a.tmp))
				byAbs[g.abs(a.tmp)] = a
			}
		}
	}
	if len(abs) == 0 {
		return nil, nil
	}
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: append([]string{"sh", "-c", `stat -c '%s|%i|%F|%y|%n' -- "$@" 2>/dev/null; exit 0`, "sh"}, abs...), TimeoutMs: 30_000}, nil, 35*time.Second)
	if err != nil {
		return nil, err
	}
	var out []vold.AdoptEntry
	ids := volNamedStats(r.Stdout, abs)
	for _, p := range abs {
		a, id := byAbs[p], ids[p]
		size, mtimeMs, ino, ok := volParseStatLine(id)
		if !ok {
			continue // not staged after all: its set stops before it
		}
		if a.id = id; a.vid != ([16]byte{}) {
			out = append(out, vold.AdoptEntry{Path: a.path, Vid: volimg.VidString(a.vid), Size: size, MtimeMs: mtimeMs, Ino: ino})
		}
	}
	return out, nil
}

// volSQLiteScript runs guarded sets where the guest's agent has no
// swap_sqlite (swapSets). A program that opens a database after the look for
// holders and commits before the rename loses that commit, or gets one
// version's -wal beside another's database.
//
// Each set is "<nheld> <nguards> <nacts>", the member paths to check for holders, the guards as "path expect" pairs,
// then the acts as "R path - expect" or "M path tmp expect" (expect "@": the
// stat line of what this set's previous rename put at path). A set runs
// only if no process holds a member open and every guard holds; then its
// acts run in order, each only while its path is as expected, and it stops
// at the first that is not (every prefix of the order is a whole database).
// A set that does not run drops its temp files. One line per act: DEL,
// "OK <stat of tmp>", KEPT, HELD or ERR.
const volSQLiteScript = volOpenFilesScript + volSQLiteSetsScript

// volOpenFilesScript is the start of a script that asks isopen: whether a
// process had the file at "$1" open when the script began.
//
// Holders are read from /proc without touching the files they hold (a stat
// through /proc/<pid>/fd of a file on a wedged FUSE or virtio-fs mount
// never returns): every open file as "major:minor:inode", from each
// process's fdinfo (mnt_id, ino) and its own mountinfo (mnt_id to device),
// so a process in another mount namespace (a container with the volume
// bind-mounted) counts too. Without awk it falls back to the open paths
// (this namespace only). A scan that cannot finish counts as held. Bound the
// inventory to 10s (plus 1s to kill it), inside the existing 60s guest budget.
// Its output goes to a file, not a command-substitution pipe: a reader stuck
// in the kernel must not keep that pipe open after timeout kills its group.
// One cat reads up to 500 of a process's files: one for each file took longer
// than the 10s where some 12,000 were open, and so no database was replaced.
// A process whose files could not be listed (@cut) may hold any: that is a scan
// that did not finish, unless the process is gone. A file it closed during the
// listing only makes ls say 1, and if it was the only one, the next ls is fine.
// The name of a file can have a line break and look like another line of ls.
// Only absolute file targets can hold a SQLite inode. List the fd symlinks
// without following them, then skip anonymous/socket/pipe fdinfo payloads:
// those have descriptor-specific kernel readers unrelated to file holders.
const volOpenFilesScript = `
st() { stat -c '%s|%i|%F|%y' -- "$1" 2>/dev/null || echo MISSING; }
scan=; open=
inventory=$(mktemp 2>/dev/null) || inventory=
if [ -n "$inventory" ] && command -v timeout >/dev/null 2>&1; then
  if [ -z "$PT_SQLITE_PATHSCAN" ] && command -v awk >/dev/null 2>&1 && [ -r /proc/1/mountinfo ]; then
    scan=ino
    timeout -k 1 10 sh -c '
      for d in /proc/[0-9]*; do
        cat "$d/mountinfo" 2>/dev/null
        for try in 1 2; do
          fds=$(ls -l "$d/fd" 2>/dev/null)
          case $?:$fds in 0:* | 1:*" -> "*) break ;; esac
          [ -r "$d/fd" ] || break
          [ $try = 1 ] || echo @cut
        done
        printf "%s\n" "$fds" | awk -v p="$d/fdinfo/" "$1" |
          while read -r files; do cat $files 2>/dev/null; done
        echo @@
      done | awk "$2"
    ' sh '
      { for (i = 2; i < NF; i++) if ($i == "->") {
          if ($(i+1) ~ /^\// && $(i-1) ~ /^[0-9]+$/) printf "%s%s%s", p, $(i-1), ++n % 500 ? " " : "\n"
          break
      } }
      END { if (n % 500) print "" }
    ' '
      $1 == "@@" { split("", m); f = ""; next }
      $1 == "@cut" { cut = 1; next }
      $1 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+:[0-9]+$/ { m[$1] = $3; next }
      $1 == "mnt_id:" { f = $2; next }
      $1 == "ino:" { if (f in m) print m[f] ":" $2; f = ""; next }
      END { exit cut }
    ' >"$inventory" 2>/dev/null || scan=
  else
    scan=path
    timeout -k 1 10 sh -c 'ls -l /proc/[0-9]*/fd 2>/dev/null | sed -n "s/.* -> //p"' >"$inventory" 2>/dev/null || scan=
  fi
  if [ -n "$scan" ]; then
    open=$(cat "$inventory") || scan=
    [ -n "$open" ] || scan=
  fi
fi
[ -z "$inventory" ] || rm -f -- "$inventory"
isopen() {
  [ -e "$1" ] || [ -L "$1" ] || return 1
  [ -n "$scan" ] || return 0
  if [ $scan = ino ]; then
    set -- $(stat -c '%d %i' -- "$1" 2>/dev/null) || return 0
    [ $# = 2 ] || return 0
    id="$(( ($1 >> 8 & 0xfff) | ($1 >> 32 & ~0xfff) )):$(( ($1 & 0xff) | ($1 >> 12 & ~0xff) )):$2"
  else
    id=$1
  fi
  printf '%s\n' "$open" | grep -qxF -- "$id"
}`

const volSQLiteSetsScript = `
while [ $# -gt 0 ]; do
  nh=$1; ng=$2; na=$3; shift 3; ok=1; why=KEPT; last=
  while [ "$nh" -gt 0 ]; do
    if [ $ok = 1 ] && isopen "$1"; then ok=0; why=HELD; fi
    shift; nh=$((nh-1))
  done
  while [ "$ng" -gt 0 ]; do
    if [ $ok = 1 ] && [ "$(st "$1")" != "$2" ]; then ok=0; fi
    shift 2; ng=$((ng-1))
  done
  while [ "$na" -gt 0 ]; do
    k=$1; p=$2; tmp=$3; exp=$4; shift 4; na=$((na-1))
    [ "$exp" = @ ] && exp=$last
    if [ $ok = 1 ] && [ "$(st "$p")" != "$exp" ]; then ok=0; why=KEPT; fi
    if [ $ok = 0 ]; then [ "$k" = M ] && rm -f -- "$tmp"; echo $why; continue; fi
    if [ "$k" = R ]; then
      if rm -f -- "$p"; then echo DEL; else ok=0; why=KEPT; echo ERR; fi
      continue
    fi
    id=$(st "$tmp")
    if [ "$id" = MISSING ]; then ok=0; why=KEPT; echo ERR; continue; fi
    if mv -f -- "$tmp" "$p"; then last=$id; echo "OK $id"; else rm -f -- "$tmp"; ok=0; why=KEPT; echo ERR; fi
  done
done`

// volSQLiteArgs renders sets as volSQLiteScript's arguments, abs mapping a
// mount path to the guest's.
func volSQLiteArgs(sets []*volSQLiteSet, abs func(string) string) (args []string, lines int) {
	for _, s := range sets {
		lines += len(s.acts)
		args = append(args, strconv.Itoa(len(s.held)), strconv.Itoa(len(s.guards)), strconv.Itoa(len(s.acts)))
		for _, p := range s.held {
			args = append(args, abs(p))
		}
		for _, gd := range s.guards {
			args = append(args, abs(gd[0]), gd[1])
		}
		for _, a := range s.acts {
			if a.rm {
				args = append(args, "R", abs(a.path), "-", a.expect)
			} else {
				args = append(args, "M", abs(a.path), abs(a.tmp), a.expect)
			}
		}
	}
	return args, lines
}

// volSQLiteResults reads volSQLiteScript's answer for sets.
func volSQLiteResults(sets []*volSQLiteSet, stdout string) ([][]volGuardResult, error) {
	var got []string
	if t := strings.TrimRight(stdout, "\n"); t != "" {
		got = strings.Split(t, "\n")
	}
	n := 0
	for _, s := range sets {
		n += len(s.acts)
	}
	if len(got) != n {
		return nil, fmt.Errorf("%d of %d answers", len(got), n)
	}
	out := make([][]volGuardResult, 0, len(sets))
	for _, s := range sets {
		res := make([]volGuardResult, len(s.acts))
		for k := range res {
			tag, rest, _ := strings.Cut(got[0], " ")
			got = got[1:]
			res[k].tag = tag
			res[k].done = tag == "DEL" || tag == "OK"
			if f := strings.SplitN(rest, "|", 4); len(f) == 4 {
				res[k].raw = rest
				res[k].size, _ = strconv.ParseInt(f[0], 10, 64)
				if mt, err := time.Parse("2006-01-02 15:04:05.999999999 -0700", f[3]); err == nil {
					res[k].mtimeMs = mt.UnixMilli()
				}
			}
		}
		out = append(out, res)
	}
	return out, nil
}

func (g volGuestFS) guardedSets(ctx context.Context, sets []*volSQLiteSet) ([][]volGuardResult, error) {
	out := make([][]volGuardResult, 0, len(sets))
	for i := 0; i < len(sets); {
		lines, j := 0, i
		for ; j < len(sets) && (j == i || lines+len(sets[j].acts) <= 150); j++ {
			lines += len(sets[j].acts)
		}
		part := sets[i:j]
		i = j
		if lines == 0 {
			for range part {
				out = append(out, nil)
			}
			continue
		}
		args, _ := volSQLiteArgs(part, g.abs)
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: append([]string{"sh", "-c", volSQLiteScript, "sh"}, args...), TimeoutMs: 60_000}, nil, 65*time.Second)
		if err != nil {
			return nil, err
		}
		if r.ExitCode != 0 {
			return nil, fmt.Errorf("guest sync sqlite batch: exit %d: %s", r.ExitCode, strings.TrimSpace(r.Stderr))
		}
		res, err := volSQLiteResults(part, r.Stdout)
		if err != nil {
			return nil, fmt.Errorf("guest sync sqlite batch: %v: %s", err, strings.TrimSpace(r.Stderr))
		}
		out = append(out, res...)
	}
	return out, nil
}

// volGuestSQLiteCap: the guest agent has swap_sqlite (its swapsqlite.go),
// which runs a set while no program can have the database open.
const volGuestSQLiteCap = "vol1.sqlite"

const volSQLiteSetsPerCall = 32

type volSwapSet struct {
	Files []volSwapSetFile `json:"files"` // the database first, then its sidecars
	Acts  []volSwapSetAct  `json:"acts"`
}

type volSwapSetFile struct {
	Path string        `json:"path"`
	Was  *volSwapStamp `json:"was,omitempty"` // nil: there is none
}

type volSwapSetAct struct {
	Path   string        `json:"path"`
	Tmp    string        `json:"tmp,omitempty"` // "": Path goes
	Staged *volSwapStamp `json:"staged,omitempty"`
}

// swapSets is guardedSets through swap_sqlite. What the agent cannot do is
// left for a later sync, never done by the script.
func (g volGuestFS) swapSets(ctx context.Context, sets []*volSQLiteSet) ([][]volGuardResult, error) {
	out := make([][]volGuardResult, 0, len(sets))
	for i := 0; i < len(sets); i += volSQLiteSetsPerCall {
		part := sets[i:min(i+volSQLiteSetsPerCall, len(sets))]
		req, acts, tmps := make([]volSwapSet, len(part)), 0, []string(nil)
		for k, s := range part {
			for j, p := range volimg.SQLiteMembers(s.key) {
				line := "MISSING"
				if s.locals[j].exists {
					line = s.locals[j].guard()
				}
				req[k].Files = append(req[k].Files, volSwapSetFile{Path: g.abs(p), Was: volSwapExpect(line)})
			}
			for _, a := range s.acts {
				act := volSwapSetAct{Path: g.abs(a.path)}
				if !a.rm {
					act.Tmp, act.Staged = g.abs(a.tmp), volSwapExpect(a.id)
				}
				req[k].Acts = append(req[k].Acts, act)
			}
			acts, tmps = acts+len(s.acts), append(tmps, s.tmps()...)
		}
		r, err := g.swapCall(ctx, volGuestFileReq{Op: "swap_sqlite", Sets: req, Label: volSwapLabel()})
		if err != nil {
			return nil, err
		}
		if !r.OK {
			_ = g.rmPaths(ctx, tmps)
			r.Results = slices.Repeat([]string{"ERR " + r.Error}, acts)
		} else if len(r.Results) != acts {
			return nil, fmt.Errorf("guest swap: %d answers for %d", len(r.Results), acts)
		}
		for _, s := range part {
			res := make([]volGuardResult, len(s.acts))
			for j, a := range s.acts {
				x := &res[j]
				x.tag, r.Results = r.Results[0], r.Results[1:]
				if x.done = x.tag == "DEL" || x.tag == "OK"; x.done && !a.rm {
					x.raw = a.id
					x.size, x.mtimeMs, _, _ = volParseStatLine(a.id)
				}
			}
			out = append(out, res)
		}
	}
	return out, nil
}

// stageSQLite stages a database file for a set with head's owner and mode
// (the agent's umask would narrow the mode), and the given mtime (0: now).
func (g volGuestFS) stageSQLite(ctx context.Context, p string, e *volimg.Entry, mtimeNs int64, body func(io.Writer) error) (string, error) {
	tmp, err := g.stage(ctx, p, e, body)
	if err != nil {
		if tmp != "" {
			_ = g.rmPaths(ctx, []string{tmp})
		}
		return "", err
	}
	tn, ts := "", ""
	if mtimeNs > 0 {
		sec, nsec := mtimeNs/1e9, mtimeNs%1e9
		tn, ts = fmt.Sprintf("@%d.%09d", sec, nsec), fmt.Sprintf("@%d", sec)
	}
	if err := g.exec(ctx, "sh", "-c", `[ "$1" = 0 ] || chmod -- "$1" "$4" || exit 1
[ -z "$2" ] || touch -m -d "$2" -- "$4" 2>/dev/null || touch -m -d "$3" -- "$4" 2>/dev/null
exit 0`, "sh", fmt.Sprintf("%o", volGuestMode(e.Mode)), tn, ts, g.abs(tmp)); err != nil {
		_ = g.rmPaths(ctx, []string{tmp})
		return "", err
	}
	return tmp, nil
}

// rmPaths removes files under the mount, best effort.
func (g volGuestFS) rmPaths(ctx context.Context, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	args := []string{"rm", "-f", "--"}
	for _, p := range paths {
		args = append(args, g.abs(p))
	}
	return g.exec(ctx, args...)
}

// volImageFile reads one file of an image through the gateway, a window at
// a time: a database is read a page at a time.
type volImageFile struct {
	ctx  context.Context
	gw   *volgw.Gateway
	org  string
	img  *volimg.ImageMap
	e    *volimg.Entry
	wins []volImageWin
}

type volImageWin struct {
	off int64
	b   []byte
}

const (
	volImageWinSize = 1 << 20
	volImageWins    = 8
)

func newVolImageFile(ctx context.Context, gw *volgw.Gateway, org string, img *volimg.ImageMap, e *volimg.Entry) *volImageFile {
	return &volImageFile{ctx: ctx, gw: gw, org: org, img: img, e: e}
}

func (f *volImageFile) Size() int64 { return int64(f.e.Size) }

func (f *volImageFile) ReadAt(p []byte, off int64) (int, error) {
	n := 0
	for n < len(p) {
		pos := off + int64(n)
		if pos >= f.Size() {
			return n, io.EOF
		}
		w, err := f.window(pos / volImageWinSize * volImageWinSize)
		if err != nil {
			return n, err
		}
		c := copy(p[n:], w.b[pos-w.off:])
		if c == 0 {
			return n, io.ErrUnexpectedEOF
		}
		n += c
	}
	return n, nil
}

func (f *volImageFile) window(off int64) (volImageWin, error) {
	for i, w := range f.wins {
		if w.off == off {
			copy(f.wins[1:i+1], f.wins[:i])
			f.wins[0] = w
			return w, nil
		}
	}
	var b bytes.Buffer
	if err := f.gw.Read(f.ctx, f.org, f.img, f.e, off, volImageWinSize, &b); err != nil {
		return volImageWin{}, err
	}
	w := volImageWin{off: off, b: b.Bytes()}
	if len(f.wins) < volImageWins {
		f.wins = append(f.wins, volImageWin{})
	}
	copy(f.wins[1:], f.wins[:len(f.wins)-1])
	f.wins[0] = w
	return w, nil
}
