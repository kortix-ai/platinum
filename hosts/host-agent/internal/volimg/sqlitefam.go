package volimg

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"maps"
	"slices"
	"strings"
)

// SQLite families.
//
// A SQLite database "x" keeps its state in up to four files: "x" itself,
// "x-wal" (WAL mode: committed pages not yet copied into "x"), "x-journal"
// (rollback mode: the original pages of a transaction in flight) and "x-shm"
// (WAL mode: a shared-memory index of "x-wal", rebuilt from it by the first
// connection that opens the database). Only the files together are a
// database: "x" from one moment with "x-wal" from another is a corrupt one,
// and a connection that opens such a pair and checkpoints writes the
// corruption into "x" for good.
//
// So the merge and the sync never decide these files one by one. A database
// and its sidecars are one unit, taken whole from one side or the other:
//
//   - "-shm" is never a write of its own. Every connection rewrites it,
//     readers included, so a change to it alone is ignored, it never becomes
//     a conflict copy, and the sync never replaces a guest's (the guest may
//     have it mapped).
//   - a mount whose change to the unit is a pure checkpoint or rollback of
//     the version it was given (a reader opened the database; SQLite copies
//     the WAL into it and deletes the WAL when the last connection closes,
//     or rolls a hot journal back) made no transaction: its change is dropped
//     instead of replacing a writer's newer version.
//
// Why only SQLite. Other multi-file states were considered and left per
// file on purpose:
//   - git: objects are immutable and named by their content, so a per-file
//     merge only ever adds them; refs, HEAD and the index are single files
//     whose last writer wins. A per-file merge can leave a ref naming an
//     object another mount has not committed yet, which git reports and a
//     later commit repairs; it never rewrites an object.
//   - lock files ("*.lock"): the name is shared with real files that must
//     sync (Cargo.lock, yarn.lock, poetry.lock), so a name rule would drop
//     user data. A stale git "index.lock" left in head is removed by its
//     writer's next commit (R7).
//   - "files in one directory written in the same commit belong together" is
//     not sound: it would tie every file an editor or build writes in a
//     directory to every other, turn per-file last-write-wins into
//     per-directory, and multiply conflict copies. Membership has to be
//     known, and SQLite's naming is the one scheme that says it.

// sqliteSidecars are the sidecar suffixes, "-shm" last.
var sqliteSidecars = [...]string{"-wal", "-journal", "-shm"}

// SQLiteSidecar reports whether p names a SQLite sidecar ("x-wal",
// "x-journal", "x-shm") and returns the database path "x".
func SQLiteSidecar(p string) (db string, ok bool) {
	for _, s := range sqliteSidecars {
		if strings.HasSuffix(p, s) && len(BaseOf(p)) > len(s) {
			return strings.TrimSuffix(p, s), true
		}
	}
	return "", false
}

// SQLiteMembers returns the database path and its sidecars: the database
// first, "-shm" last.
func SQLiteMembers(db string) [4]string {
	return [4]string{db, db + "-wal", db + "-journal", db + "-shm"}
}

// IsSQLiteShm reports a "-shm" sidecar.
func IsSQLiteShm(p string) bool { return strings.HasSuffix(p, "-shm") && len(BaseOf(p)) > 4 }

// SQLiteCanonVid is the vid a drive sync records a SQLiteImage of version h
// (the database, -wal and -journal entries; nil: absent) with. A version with
// no sidecar is its database file, and keeps its vid. Otherwise the image is
// bytes no commit wrote, so it gets a vid of its own, derived from the
// members' (the same version always gives the same one): it tells the next
// sync the guest holds that version's content already, and it is never the
// mount's own vid, so a merge never takes it for the mount's write. Its time
// is the newest member's.
func SQLiteCanonVid(h [3]*Entry) [16]byte {
	var out [16]byte
	if h[1] == nil && h[2] == nil {
		if h[0] != nil {
			out = h[0].Vid
		}
		return out
	}
	sum := sha256.New()
	for _, e := range h {
		var v [16]byte
		if e != nil {
			v = e.Vid
			if string(v[:6]) > string(out[:6]) {
				copy(out[:6], v[:6])
			}
		}
		sum.Write(v[:])
	}
	sum.Write([]byte("sqlite-committed"))
	copy(out[6:], sum.Sum(nil))
	return out
}

// SQLiteFile is one member's content.
type SQLiteFile interface {
	ReadAt(p []byte, off int64) (int, error)
	Size() int64
}

// SQLiteFiles is one version of a database: nil members are absent.
type SQLiteFiles struct {
	DB, WAL, Journal SQLiteFile
}

// ErrNotSQLite: the files do not read as one SQLite database.
var ErrNotSQLite = errors.New("volimg: not a sqlite database")

// SQLiteSame reports whether two versions of a database hold the same
// committed content: the database with its WAL's committed frames applied,
// or with its hot journal rolled back. A connection that opens one version
// and checkpoints or rolls back produces the other. Files that do not parse
// as SQLite (or use a feature this does not model) are never the same.
func SQLiteSame(a, b SQLiteFiles) (bool, error) {
	same, err := SQLiteCompare(a, b)
	if errors.Is(err, ErrNotSQLite) {
		return false, nil
	}
	return same, err
}

// SQLiteCompare is SQLiteSame for a caller that must tell "not the same" from
// "not known": files that do not parse as SQLite are ErrNotSQLite here.
func SQLiteCompare(a, b SQLiteFiles) (bool, error) {
	va, err := sqliteView(a)
	if err != nil {
		return false, err
	}
	vb, err := sqliteView(b)
	if err != nil {
		return false, err
	}
	if va.pageSize != vb.pageSize || va.nPages != vb.nPages {
		return false, nil
	}
	// A log can hold every page, and still b is another version when it brings
	// the database file that a lacks: without the file SQLite reads none of
	// them. It makes an empty database, and deletes the log.
	if (a.DB == nil || a.DB.Size() == 0) && b.DB != nil && b.DB.Size() > 0 {
		return false, nil
	}
	pa, pb := make([]byte, va.pageSize), make([]byte, vb.pageSize)
	// An int64 counter: a uint32 one compared with an nPages of 0xFFFFFFFF
	// wraps to 0 and never ends (sqliteView bounds nPages as well).
	for pg := int64(1); pg <= va.nPages; pg++ {
		if err := va.page(uint32(pg), pa); err != nil {
			return false, err
		}
		if err := vb.page(uint32(pg), pb); err != nil {
			return false, err
		}
		if !bytes.Equal(pa, pb) {
			return false, nil
		}
	}
	return true, nil
}

// SQLiteUndoes reports whether a journal is all that keeps a finished
// transaction from being committed: it is in use, the database has the commit's
// last writes, and played back, as SQLite would, the journal leaves other
// content than the file has. What shows those writes is the count of
// transactions in page 1. A transaction may write other pages before its
// commit, but SQLite keeps page 1 in memory until then. Where the count is the
// one that the journal keeps, the answer is no: the transaction was cut off,
// or it is one that did not count itself (a later one of a connection with
// locking_mode=EXCLUSIVE). A journal that a commit ended by zeroing its header
// undoes nothing, and one of a transaction that only set another journal mode
// nothing that counts. It reads the journal and the pages the journal names,
// however large the database is. ErrNotSQLite: the files do not read as a
// database with its journal.
func SQLiteUndoes(db, journal SQLiteFile) (bool, error) {
	if db == nil || db.Size() == 0 || journal == nil {
		return false, ErrNotSQLite
	}
	v, err := sqliteView(SQLiteFiles{DB: db, Journal: journal})
	if err != nil {
		return false, err
	}
	file := &sqlView{pageSize: v.pageSize, db: db}
	now, was := make([]byte, v.pageSize), make([]byte, v.pageSize)
	read := func(pg uint32) error {
		if err := v.page(pg, was); err != nil {
			return err
		}
		return file.page(pg, now)
	}
	if err := read(1); err != nil {
		return false, err
	}
	// The first transaction of a new database has no page 1 to compare with.
	if v.nPages > 0 && bytes.Equal(was[24:28], now[24:28]) {
		return false, nil
	}
	if v.nPages*int64(v.pageSize) != db.Size() {
		return true, nil
	}
	// In their order: in any other, the same blocks are read again and again.
	for _, pg := range slices.Sorted(maps.Keys(v.over)) {
		if err := read(pg); err != nil {
			return false, err
		}
		if pg == 1 {
			for _, p := range [][]byte{was, now} {
				clear(p[18:20])  // the journal mode
				clear(p[24:28])  // the number of transactions
				clear(p[92:100]) // that number again, and SQLite's version
			}
		}
		if !bytes.Equal(was, now) {
			return true, nil
		}
	}
	return false, nil
}

// SQLiteImage is a database's committed content as one self-contained
// database file: its WAL's committed frames applied, or its hot journal
// rolled back, cut to the size that left it. It is what a connection's full
// checkpoint or rollback writes into the database file, so it pairs with no
// sidecar and with every sidecar of its own version: a WAL whose frames it
// already holds, or a journal whose pages it already has, adds nothing.
type SQLiteImage struct {
	v *sqlView
	// Size is the file's length.
	Size int64
	// Alone: the image is byte for byte the version's database file (its
	// sidecars hold no committed page it lacks).
	Alone bool
}

// SQLiteCommitted reads a version's committed content (see SQLiteImage).
// ErrNotSQLite: the files do not read as one database this models.
func SQLiteCommitted(f SQLiteFiles) (*SQLiteImage, error) {
	v, err := sqliteView(f)
	if err != nil {
		return nil, err
	}
	size := v.nPages * int64(v.pageSize)
	return &SQLiteImage{v: v, Size: size, Alone: f.DB != nil && len(v.over) == 0 && size == f.DB.Size()}, nil
}

// Write writes the image. rollbackMode rewrites a WAL-mode header to the
// rollback journal's: a reader that cannot create the -wal and -shm (a
// read-only mount) opens only such a database. Its pages are the same.
func (c *SQLiteImage) Write(w io.Writer, rollbackMode bool) error {
	p := make([]byte, c.v.pageSize)
	for pg := int64(1); pg <= c.v.nPages; pg++ { // int64: see SQLiteSame
		if err := c.v.page(uint32(pg), p); err != nil {
			return err
		}
		if pg == 1 && rollbackMode && len(p) >= 20 && p[18] == 2 && p[19] == 2 {
			p[18], p[19] = 1, 1
		}
		if _, err := w.Write(p); err != nil {
			return err
		}
	}
	return nil
}

// pageSrc is where a page's committed bytes are.
type pageSrc struct {
	f   SQLiteFile
	off int64
}

// sqlView is a database's committed content, page by page.
type sqlView struct {
	pageSize int
	nPages   int64
	db       SQLiteFile
	over     map[uint32]pageSrc
}

func (v *sqlView) page(pg uint32, p []byte) error {
	clear(p)
	src, ok := v.over[pg]
	if !ok {
		if v.db == nil {
			return nil
		}
		src = pageSrc{v.db, int64(pg-1) * int64(v.pageSize)}
		if src.off >= v.db.Size() {
			return nil
		}
	}
	n := min(int64(len(p)), src.f.Size()-src.off)
	if n <= 0 {
		return nil
	}
	_, err := src.f.ReadAt(p[:n], src.off)
	if errors.Is(err, io.EOF) {
		err = nil
	}
	return err
}

func readAt(f SQLiteFile, n int, off int64) ([]byte, error) {
	if f == nil || off < 0 || off+int64(n) > f.Size() {
		return nil, ErrNotSQLite
	}
	b := make([]byte, n)
	if _, err := f.ReadAt(b, off); err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	return b, nil
}

const (
	sqliteMagic        = "SQLite format 3\x00"
	sqliteWALMagic     = 0x377f0682 // or with the lowest bit set: the byte order of its checksums
	sqliteJournalMagic = "\xd9\xd5\x05\xf9\x20\xa1\x63\xd7"
)

// validPageSize reports a SQLite page size (a power of two, 512..65536).
func validPageSize(n int) bool { return n >= 512 && n <= 65536 && n&(n-1) == 0 }

func sqliteView(f SQLiteFiles) (*sqlView, error) {
	v := &sqlView{db: f.DB, over: map[uint32]pageSrc{}}
	if f.DB != nil && f.DB.Size() > 0 {
		h, err := readAt(f.DB, 100, 0)
		if err != nil {
			return nil, err
		}
		if string(h[:16]) != sqliteMagic {
			return nil, ErrNotSQLite
		}
		ps := int(binary.BigEndian.Uint16(h[16:18]))
		if ps == 1 {
			ps = 65536
		}
		if !validPageSize(ps) || f.DB.Size()%int64(ps) != 0 {
			return nil, ErrNotSQLite
		}
		v.pageSize, v.nPages = ps, f.DB.Size()/int64(ps)
	}
	if f.WAL != nil && f.Journal != nil && f.WAL.Size() > 0 && f.Journal.Size() > 0 {
		return nil, ErrNotSQLite // both a WAL and a journal with content: not modelled
	}
	if f.Journal != nil && f.Journal.Size() > 0 {
		if err := v.rollback(f.Journal); err != nil {
			return nil, err
		}
	}
	if f.WAL != nil && f.WAL.Size() > 0 {
		if err := v.applyWAL(f.WAL); err != nil {
			return nil, err
		}
	}
	if v.pageSize == 0 {
		return nil, ErrNotSQLite
	}
	// The page count is the guest's: a WAL commit frame's "database size"
	// field, or a hot journal's original page count, both a uint32 the
	// guest writes. 0xFFFFFFFF made SQLiteSame and SQLiteImage.Write walk
	// four billion pages, and wrap their uint32 counter and walk forever,
	// while the merge held the volume lock; a merely large one made Write
	// stage a terabyte of zeros. A real database's pages are all in its
	// files: every page up to the count is in the database file, a WAL
	// frame or a journal record, each of which is at least a page long,
	// except the lock-byte page at 1 GiB, which SQLite never writes. A
	// count past that is files this does not model, handled per file.
	if v.nPages > maxSQLitePages || v.nPages > pagesInFiles(f, v.pageSize) {
		return nil, ErrNotSQLite
	}
	return v, nil
}

// maxSQLitePages is SQLite's own largest page count (SQLITE_MAX_PAGE_COUNT
// since 3.45; smaller before). It keeps every page number a uint32.
const maxSQLitePages = 0xfffffffe

// pagesInFiles is the most pages f's files can hold between them: each
// member's size in pages, plus the lock-byte page.
func pagesInFiles(f SQLiteFiles, pageSize int) int64 {
	n := int64(1)
	for _, m := range [...]SQLiteFile{f.DB, f.WAL, f.Journal} {
		if m != nil {
			n += m.Size() / int64(pageSize)
		}
	}
	return n
}

// applyWAL overlays the WAL's committed frames: those whose salts match the
// header and whose running checksum holds, up to the last commit frame
// (a frame whose "database size" field is set).
func (v *sqlView) applyWAL(w SQLiteFile) error {
	h, err := readAt(w, 32, 0)
	if err != nil {
		return nil // shorter than a header: no frames
	}
	magic := binary.BigEndian.Uint32(h[0:4])
	if magic&^1 != sqliteWALMagic {
		return nil // no valid header: SQLite ignores the file
	}
	var order binary.ByteOrder = binary.LittleEndian
	if magic&1 == 1 {
		order = binary.BigEndian
	}
	ps := int(binary.BigEndian.Uint32(h[8:12]))
	if ps == 1 {
		ps = 65536
	}
	if !validPageSize(ps) {
		return nil
	}
	s1, s2 := walChecksum(order, h[:24], 0, 0)
	if s1 != binary.BigEndian.Uint32(h[24:28]) || s2 != binary.BigEndian.Uint32(h[28:32]) {
		return nil
	}
	if v.pageSize == 0 {
		v.pageSize = ps
	} else if v.pageSize != ps {
		return ErrNotSQLite
	}
	salt := h[16:24]
	frame := int64(24 + ps)
	pending := map[uint32]int64{}
	for off := int64(32); off+frame <= w.Size(); off += frame {
		fh, err := readAt(w, 24, off)
		if err != nil {
			return err
		}
		if !bytes.Equal(fh[8:16], salt) {
			break
		}
		data, err := readAt(w, ps, off+24)
		if err != nil {
			return err
		}
		s1, s2 = walChecksum(order, fh[:8], s1, s2)
		s1, s2 = walChecksum(order, data, s1, s2)
		if s1 != binary.BigEndian.Uint32(fh[16:20]) || s2 != binary.BigEndian.Uint32(fh[20:24]) {
			break
		}
		pg := binary.BigEndian.Uint32(fh[0:4])
		if pg == 0 {
			break
		}
		pending[pg] = off + 24
		if n := binary.BigEndian.Uint32(fh[4:8]); n != 0 {
			for p, o := range pending {
				v.over[p] = pageSrc{w, o}
			}
			clear(pending)
			v.nPages = int64(n)
		}
	}
	return nil
}

// walChecksum is SQLite's WAL checksum over pairs of 32-bit words.
func walChecksum(order binary.ByteOrder, b []byte, s1, s2 uint32) (uint32, uint32) {
	for i := 0; i+8 <= len(b); i += 8 {
		s1 += order.Uint32(b[i:]) + s2
		s2 += order.Uint32(b[i+4:]) + s1
	}
	return s1, s2
}

// rollback overlays a hot journal's saved pages and truncates to the size
// the database had before the transaction. A journal with no valid header
// (zeroed by journal_mode=PERSIST, or empty) is not hot and changes nothing.
func (v *sqlView) rollback(j SQLiteFile) error {
	first := true
	for hdr := int64(0); hdr+28 <= j.Size(); {
		h, err := readAt(j, 28, hdr)
		if err != nil {
			return err
		}
		if string(h[:8]) != sqliteJournalMagic {
			if first {
				return nil
			}
			break
		}
		nRec := binary.BigEndian.Uint32(h[8:12])
		cksumInit := binary.BigEndian.Uint32(h[12:16])
		origPages := binary.BigEndian.Uint32(h[16:20])
		sector := int64(binary.BigEndian.Uint32(h[20:24]))
		ps := int(binary.BigEndian.Uint32(h[24:28]))
		if ps == 1 {
			ps = 65536
		}
		if !validPageSize(ps) || sector < 32 || sector > 65536 || sector&(sector-1) != 0 {
			return ErrNotSQLite
		}
		if v.pageSize == 0 {
			v.pageSize = ps
		} else if v.pageSize != ps {
			return ErrNotSQLite
		}
		if first {
			v.nPages = int64(origPages)
			first = false
		}
		rec := int64(4 + ps + 4)
		off := hdr + sector
		if nRec == 0xffffffff {
			nRec = uint32((j.Size() - off) / rec)
		}
		for i := uint32(0); i < nRec && off+rec <= j.Size(); i++ {
			pgb, err := readAt(j, 4, off)
			if err != nil {
				return err
			}
			data, err := readAt(j, ps, off+4)
			if err != nil {
				return err
			}
			ck, err := readAt(j, 4, off+4+int64(ps))
			if err != nil {
				return err
			}
			sum := cksumInit
			for k := ps - 200; k > 0; k -= 200 {
				sum += uint32(data[k])
			}
			pg := binary.BigEndian.Uint32(pgb)
			if sum != binary.BigEndian.Uint32(ck) || pg == 0 {
				return nil // a torn record ends the playback, as in SQLite
			}
			if _, seen := v.over[pg]; !seen {
				v.over[pg] = pageSrc{j, off + 4}
			}
			off += rec
		}
		// The next segment's header starts at the next sector boundary
		// (always past this one: off is at least hdr+sector).
		hdr = (off + sector - 1) / sector * sector
	}
	return nil
}
