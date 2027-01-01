package volimg

import (
	"bytes"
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

func TestSQLiteOpens(t *testing.T) {
	f := func(name string, cut int) SQLiteFile {
		b, err := os.ReadFile("testdata/sqlite/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return &BytesFile{Data: b[:len(b)-cut]}
	}
	for _, tc := range []struct {
		name string
		f    SQLiteFiles
		want bool
	}{
		{"a database", SQLiteFiles{DB: f("wal-ckpt.db", 0)}, true},
		{"with a log", SQLiteFiles{DB: f("wal.db", 0), WAL: f("wal.db-wal", 0)}, true},
		{"with a hot journal", SQLiteFiles{DB: f("rb.db", 0), Journal: f("rb.db-journal", 0)}, true},
		{"no database file", SQLiteFiles{WAL: f("wal.db-wal", 0)}, false},
		{"an empty one", SQLiteFiles{DB: &BytesFile{}}, false},
		{"an empty one and a log", SQLiteFiles{DB: &BytesFile{}, WAL: f("wal.db-wal", 0)}, false},
		{"without its last page", SQLiteFiles{DB: f("wal-ckpt.db", 1024)}, false},
		{"cut inside a page", SQLiteFiles{DB: f("wal-ckpt.db", 100)}, false},
		{"another kind of file", SQLiteFiles{DB: &BytesFile{Data: make([]byte, 4096)}}, false},
	} {
		if got, err := SQLiteOpens(tc.f); err != nil || got != tc.want {
			t.Errorf("%s: SQLiteOpens = %v, %v, want %v", tc.name, got, err, tc.want)
		}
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
