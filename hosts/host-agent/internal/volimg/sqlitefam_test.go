package volimg

import (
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
