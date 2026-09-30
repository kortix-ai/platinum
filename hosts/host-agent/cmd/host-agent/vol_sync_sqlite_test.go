package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The guarded set the drive sync runs in the guest: all of a database's
// files change, in order, or none do (and the staged files are dropped).
func TestVolSQLiteScriptAppliesAWholeSetOrNothing(t *testing.T) {
	d := t.TempDir()
	put := func(name, body string) string {
		p := filepath.Join(d, name)
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	stat := func(p string) string {
		out, err := exec.Command("sh", "-c", `stat -c '%s|%i|%F|%y' -- "$1" 2>/dev/null || echo MISSING`, "sh", p).Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(out))
	}
	read := func(name string) string {
		b, err := os.ReadFile(filepath.Join(d, name))
		if os.IsNotExist(err) {
			return "-"
		}
		return string(b)
	}
	run := func(args ...string) []string {
		out, err := exec.Command("sh", append([]string{"-c", volSQLiteScript, "sh"}, args...)...).Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.Split(strings.TrimSpace(string(out)), "\n")
	}

	db, wal := put("x.db", "db0"), put("x.db-wal", "wal0")
	tdb, twal := put(".pt-repl.a.tmp", "db1"), put(".pt-repl.b.tmp", "wal1")
	guards := []string{db, stat(db), wal, stat(wal), filepath.Join(d, "x.db-journal"), "MISSING"}
	acts := []string{"R", wal, "-", "M", db, tdb, "M", wal, twal}

	// The guest wrote its WAL since the guards were taken: nothing moves.
	put("x.db-wal", "wal0 and a new frame")
	got := run(append(append([]string{"3", "3"}, guards[:4]...), append(guards[4:], acts...)...)...)
	if strings.Join(got, ",") != "KEPT,KEPT,KEPT" || read("x.db") != "db0" || read("x.db-wal") != "wal0 and a new frame" ||
		read(".pt-repl.a.tmp") != "-" || read(".pt-repl.b.tmp") != "-" {
		t.Fatalf("changed set: %v db=%q wal=%q", got, read("x.db"), read("x.db-wal"))
	}

	// Unchanged: the old WAL goes, then the database, then the new WAL.
	tdb, twal = put(".pt-repl.a.tmp", "db1"), put(".pt-repl.b.tmp", "wal1")
	guards[3] = stat(wal)
	got = run(append(append([]string{"3", "3"}, guards...), "R", wal, "-", "M", db, tdb, "M", wal, twal)...)
	if len(got) != 3 || got[0] != "DEL" || !strings.HasPrefix(got[1], "OK ") || !strings.HasPrefix(got[2], "OK ") ||
		read("x.db") != "db1" || read("x.db-wal") != "wal1" {
		t.Fatalf("applied set: %v db=%q wal=%q", got, read("x.db"), read("x.db-wal"))
	}

	// A staged file that vanished stops the set where it is: the database
	// is replaced, the WAL after it is not written.
	tdb = put(".pt-repl.a.tmp", "db2")
	got = run("1", "2", db, stat(db), "M", db, tdb, "M", wal, filepath.Join(d, ".pt-repl.gone.tmp"))
	if strings.Join(got[1:], ",") != "ERR" || read("x.db") != "db2" || read("x.db-wal") != "wal1" {
		t.Fatalf("stopped set: %v", got)
	}
}
