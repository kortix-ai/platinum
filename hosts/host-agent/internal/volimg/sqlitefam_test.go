package volimg

import (
	"bytes"
	"encoding/binary"
	"errors"
	"os"
	"testing"
)

// The fixtures are real SQLite files (testdata/sqlite/gen.py): a database
// captured with its WAL or its hot journal, and what a connection that opened
// it and closed left behind.
func TestSQLiteSame(t *testing.T) {
	f := func(name string) SQLiteFile {
		b, err := os.ReadFile("testdata/sqlite/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return &BytesFile{Data: b}
	}
	mangle := func(name string, fn func([]byte) []byte) SQLiteFile {
		b := append([]byte(nil), f(name).(*BytesFile).Data...)
		return &BytesFile{Data: fn(b)}
	}
	for _, tc := range []struct {
		name string
		a, b SQLiteFiles
		want bool
	}{
		{"a reader's checkpoint is the same database", SQLiteFiles{DB: f("wal.db"), WAL: f("wal.db-wal")}, SQLiteFiles{DB: f("wal-ckpt.db")}, true},
		{"a checkpoint with a new row is not", SQLiteFiles{DB: f("wal.db"), WAL: f("wal.db-wal")}, SQLiteFiles{DB: f("wal-more.db")}, false},
		{"the database without its WAL is not", SQLiteFiles{DB: f("wal.db")}, SQLiteFiles{DB: f("wal-ckpt.db")}, false},
		{"an empty WAL adds nothing", SQLiteFiles{DB: f("wal-ckpt.db"), WAL: &BytesFile{}}, SQLiteFiles{DB: f("wal-ckpt.db")}, true},
		{"a reader's rollback of a hot journal is the same database", SQLiteFiles{DB: f("rb.db"), Journal: f("rb.db-journal")}, SQLiteFiles{DB: f("rb-rolled.db")}, true},
		{"the half-written database without its journal is not", SQLiteFiles{DB: f("rb.db")}, SQLiteFiles{DB: f("rb-rolled.db")}, false},
		{"a journal with a zeroed header is not hot", SQLiteFiles{DB: f("rb-rolled.db"), Journal: mangle("rb.db-journal", func(b []byte) []byte { clear(b[:28]); return b })}, SQLiteFiles{DB: f("rb-rolled.db")}, true},
		{"a WAL cut mid-frame loses its last commit", SQLiteFiles{DB: f("wal.db"), WAL: mangle("wal.db-wal", func(b []byte) []byte { return b[:len(b)-10] })}, SQLiteFiles{DB: f("wal-ckpt.db")}, false},
		{"a WAL with a bad checksum loses its last commit", SQLiteFiles{DB: f("wal.db"), WAL: mangle("wal.db-wal", func(b []byte) []byte { b[len(b)-1] ^= 0xff; return b })}, SQLiteFiles{DB: f("wal-ckpt.db")}, false},
		{"a WAL alone that holds every page is not the database that follows", SQLiteFiles{WAL: f("wal.db-wal")}, SQLiteFiles{DB: f("wal.db"), WAL: f("wal.db-wal")}, false},
		{"nor is one beside an empty file", SQLiteFiles{DB: &BytesFile{}, WAL: f("wal.db-wal")}, SQLiteFiles{DB: f("wal.db"), WAL: f("wal.db-wal")}, false},
		{"a database whose file goes, not its content, is the same", SQLiteFiles{DB: f("wal.db"), WAL: f("wal.db-wal")}, SQLiteFiles{WAL: f("wal.db-wal")}, true},
		{"files that are not SQLite are never the same", SQLiteFiles{DB: &BytesFile{Data: []byte("hello")}}, SQLiteFiles{DB: &BytesFile{Data: []byte("hello")}}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := SQLiteSame(tc.a, tc.b)
			if err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("SQLiteSame = %v, want %v", got, tc.want)
			}
		})
	}
}

// Only a journal that SQLite would play back, and that changes something then,
// shows a transaction in flight.
func TestSQLiteUndoes(t *testing.T) {
	read := func(name string) []byte {
		b, err := os.ReadFile("testdata/sqlite/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	with := func(b []byte, off int, v ...byte) []byte {
		b = append([]byte(nil), b...)
		copy(b[off:], v)
		return b
	}
	// The transaction in rb.db has written pages, but it was not committed.
	open, rolled, j := read("rb.db"), read("rb-rolled.db"), read("rb.db-journal")
	db := with(open, 24, 9, 9, 9, 9)
	page1 := bytes.Index(j, append([]byte{0, 0, 0, 1}, sqliteMagic...))
	if page1 < 0 {
		t.Fatal("the journal has no page 1")
	}
	for _, tc := range []struct {
		name    string
		db, j   []byte
		want    bool
		unknown bool
	}{
		{"a finished transaction", db, j, true, false},
		{"one that was cut off after it wrote pages", open, j, false, false},
		{"the first one of a new database", db, with(j[:512], 8, 0, 0, 0, 0, 1, 2, 3, 4, 0, 0, 0, 0), true, false},
		{"a transaction that has written nothing yet", rolled, j, false, false},
		{"another journal mode", with(with(rolled, 18, 2, 2), 24, 9, 9, 9, 9), j, false, false},
		{"another version of the schema", with(with(rolled, 40, 9), 24, 9, 9, 9, 9), j, true, false},
		{"a journal without page 1", db, with(j, page1, 0, 0, 0, 2), false, false},
		{"a journal ended by zeroing its header", db, with(j, 0, make([]byte, 28)...), false, false},
		{"a journal of zeros", db, make([]byte, 4096), false, false},
		{"a journal shorter than its header", db, j[:20], false, false},
		{"a journal for more pages than there are", db, with(j, 16, 0x7f, 0xff, 0xff, 0xff), false, true},
		{"a journal for another page size", db, with(j, 24, 0, 0, 0x10, 0), false, true},
		{"a file that is no database", make([]byte, 512), j, false, true},
		{"a database cut in a page", db[:len(db)-1], j, false, true},
		{"an empty database", nil, j, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := SQLiteUndoes(&BytesFile{Data: tc.db}, &BytesFile{Data: tc.j})
			if err != nil && !errors.Is(err, ErrNotSQLite) {
				t.Fatal(err)
			}
			if got != tc.want || (err != nil) != tc.unknown {
				t.Errorf("SQLiteUndoes = %v, %v; want %v, unknown %v", got, err, tc.want, tc.unknown)
			}
		})
	}
}

// trackedFile counts how often a read starts before the one that came before it.
type trackedFile struct {
	BytesFile
	last  int64
	backs int
}

func (f *trackedFile) ReadAt(p []byte, off int64) (int, error) {
	if off < f.last {
		f.backs++
	}
	f.last = off
	return f.BytesFile.ReadAt(p, off)
}

// What is read of an image is counted by the block, and few blocks are kept: the
// pages of a large journal are looked at in their order, not here and there.
func TestSQLiteUndoesReadsInOrder(t *testing.T) {
	const size, pages = 512, 1000
	db := make([]byte, size*pages)
	copy(db, sqliteMagic)
	binary.BigEndian.PutUint16(db[16:], size)
	j := make([]byte, size)
	copy(j, "\xd9\xd5\x05\xf9\x20\xa1\x63\xd7")
	for i, v := range []uint32{pages, 0, pages, size, size} {
		binary.BigEndian.PutUint32(j[8+4*i:], v)
	}
	for pg := range pages {
		page, sum := db[pg*size:][:size], uint32(0)
		for k := size - 200; k > 0; k -= 200 {
			sum += uint32(page[k])
		}
		j = binary.BigEndian.AppendUint32(j, uint32(pg+1))
		j = append(j, page...)
		j = binary.BigEndian.AppendUint32(j, sum)
	}
	db[27] = 1 // a transaction that left every page as it was
	d, l := &trackedFile{BytesFile: BytesFile{Data: db}}, &trackedFile{BytesFile: BytesFile{Data: j}}
	if undoes, err := SQLiteUndoes(d, l); err != nil || undoes {
		t.Fatalf("SQLiteUndoes = %v, %v; want false", undoes, err)
	}
	if d.backs > 2 || l.backs > 2 {
		t.Errorf("went back %d times in the database and %d times in the journal", d.backs, l.backs)
	}
}

// A version's committed image is what a connection's checkpoint or rollback
// leaves in the database file, byte for byte, and Alone only when the
// sidecars add nothing.
func TestSQLiteCommitted(t *testing.T) {
	f := func(name string) SQLiteFile {
		b, err := os.ReadFile("testdata/sqlite/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return &BytesFile{Data: b}
	}
	for _, tc := range []struct {
		name  string
		in    SQLiteFiles
		want  string
		alone bool
	}{
		{"a WAL's committed frames", SQLiteFiles{DB: f("wal.db"), WAL: f("wal.db-wal")}, "wal-ckpt.db", false},
		{"a hot journal rolled back", SQLiteFiles{DB: f("rb.db"), Journal: f("rb.db-journal")}, "rb-rolled.db", false},
		{"a database with no sidecar", SQLiteFiles{DB: f("wal-ckpt.db")}, "wal-ckpt.db", true},
		{"an empty WAL", SQLiteFiles{DB: f("wal-ckpt.db"), WAL: &BytesFile{}}, "wal-ckpt.db", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			img, err := SQLiteCommitted(tc.in)
			if err != nil {
				t.Fatal(err)
			}
			var b bytes.Buffer
			if err := img.Write(&b, false); err != nil {
				t.Fatal(err)
			}
			want := f(tc.want).(*BytesFile).Data
			if !bytes.Equal(b.Bytes(), want) || img.Size != int64(len(want)) || img.Alone != tc.alone {
				t.Fatalf("image: %d bytes (size %d, alone %v), want %s: %d bytes, alone %v", b.Len(), img.Size, img.Alone, tc.want, len(want), tc.alone)
			}
		})
	}
}

// A read-only view holds a database as its committed image with the rollback
// journal's header (Write rollbackMode): every byte is the version's but the
// journal-mode pair at 18 and 19, and a rollback-mode database is written as
// it is. Comparing a view with head (the drive torture's view digest) relies
// on exactly that.
func TestSQLiteImageRollbackModeOnlyHeader(t *testing.T) {
	f := func(name string) []byte {
		b, err := os.ReadFile("testdata/sqlite/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	for _, tc := range []struct {
		name string
		in   SQLiteFiles
		want []byte
	}{
		{"a WAL-mode database alone", SQLiteFiles{DB: &BytesFile{Data: f("wal-ckpt.db")}}, f("wal-ckpt.db")},
		{"a WAL-mode database with its WAL", SQLiteFiles{DB: &BytesFile{Data: f("wal.db")}, WAL: &BytesFile{Data: f("wal.db-wal")}}, f("wal-ckpt.db")},
		{"a rollback-mode database", SQLiteFiles{DB: &BytesFile{Data: f("rb-rolled.db")}}, f("rb-rolled.db")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			img, err := SQLiteCommitted(tc.in)
			if err != nil {
				t.Fatal(err)
			}
			var b bytes.Buffer
			if err := img.Write(&b, true); err != nil {
				t.Fatal(err)
			}
			got, want := b.Bytes(), append([]byte(nil), tc.want...)
			if got[18] != 1 || got[19] != 1 {
				t.Fatalf("journal-mode bytes %d %d, want 1 1", got[18], got[19])
			}
			want[18], want[19] = 1, 1
			if !bytes.Equal(got, want) {
				t.Fatalf("view image differs from the version's committed bytes beyond the journal-mode header (%d vs %d bytes)", len(got), len(want))
			}
		})
	}
}
