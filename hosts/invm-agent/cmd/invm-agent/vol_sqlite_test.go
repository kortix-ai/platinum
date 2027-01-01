package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// vol_apply's sqlite op, read back by real SQLite (python3's module) after
// every step it takes: a reader in the view, or a crash, finds the shown
// version or head's, whole, or no database, never a database beside the
// other version's sidecar.

const volSQLiteFixtures = "../../../host-agent/internal/volimg/testdata/sqlite/"

func TestVolApplySQLiteKeepsAWholeDatabaseAtEveryStep(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	fx := func(name string, rollbackHeader bool) []byte {
		b, err := os.ReadFile(volSQLiteFixtures + name)
		if err != nil {
			t.Fatal(err)
		}
		if rollbackHeader && b[18] == 2 {
			b[18], b[19] = 1, 1
		}
		return b
	}
	rows := func(dir string) string {
		if _, err := os.Stat(filepath.Join(dir, "x.db")); err != nil {
			return "none"
		}
		cp := t.TempDir()
		for _, s := range []string{"", "-wal", "-journal"} {
			if b, err := os.ReadFile(filepath.Join(dir, "x.db"+s)); err == nil {
				_ = os.WriteFile(filepath.Join(cp, "x.db"+s), b, 0o644)
			}
		}
		out, err := exec.Command("python3", "-c", `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
ok=c.execute("pragma integrity_check").fetchone()[0]
print(c.execute("select count(*) from t").fetchone()[0] if ok=="ok" else "corrupt: "+ok)`, filepath.Join(cp, "x.db")).CombinedOutput()
		if err != nil {
			return "error: " + strings.TrimSpace(string(out))
		}
		return strings.TrimSpace(string(out))
	}
	size := func(name string) int64 { return int64(len(fx(name, false))) }
	for _, tc := range []struct {
		name          string
		view          map[string]string // suffix -> fixture
		op            volApplyOp
		stage         map[string][]byte
		before, after string
	}{
		{"a hot journal to head's WAL database", map[string]string{"": "rb.db", "-journal": "rb.db-journal"},
			volApplyOp{From: ".new", Old: ".old", Sides: []int64{-1, size("rb.db-journal")}},
			map[string][]byte{".new": fx("wal-ckpt.db", true), ".old": fx("rb-rolled.db", true)}, "20", "12"},
		{"a WAL to head's rolled back database", map[string]string{"": "wal.db", "-wal": "wal.db-wal"},
			volApplyOp{From: ".new", Old: ".old", Sides: []int64{size("wal.db-wal"), -1}},
			map[string][]byte{".new": fx("rb-rolled.db", true), ".old": fx("wal-ckpt.db", true)}, "12", "20"},
		{"sidecars the shown version does not have", map[string]string{"": "rb.db", "-journal": "rb.db-journal"},
			volApplyOp{From: ".new", Old: ".old", Sides: []int64{-1, -1}},
			map[string][]byte{".new": fx("wal-ckpt.db", true), ".old": fx("rb-rolled.db", true)}, "20", "12"},
		{"head removes the database", map[string]string{"": "rb.db", "-journal": "rb.db-journal"},
			volApplyOp{Sides: []int64{-1, size("rb.db-journal")}}, nil, "20", "none"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := t.TempDir()
			for s, name := range tc.view {
				if err := os.WriteFile(filepath.Join(d, "x.db"+s), fx(name, false), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			for name, b := range tc.stage {
				if err := os.WriteFile(filepath.Join(d, name), b, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if got := rows(d); got != tc.before {
				t.Fatalf("shown: %s rows, want %s", got, tc.before)
			}
			var seen []string
			volSQLiteStep = func() { seen = append(seen, rows(d)) }
			defer func() { volSQLiteStep = func() {} }()
			op := tc.op
			op.Op, op.Path, op.Mode, op.UID, op.GID = "sqlite", "x.db", 0o644, os.Getuid(), os.Getgid()
			if res := volApplyOps(d, []volApplyOp{op}); res[0] != "" {
				t.Fatal(res[0])
			}
			for i, got := range seen {
				if got != tc.before && got != tc.after && got != "none" {
					t.Fatalf("after step %d a reader finds %s rows; the versions have %s and %s (steps: %v)", i+1, got, tc.before, tc.after, seen)
				}
			}
			if got := rows(d); got != tc.after {
				t.Fatalf("applied: %s rows, want %s", got, tc.after)
			}
			left, _ := filepath.Glob(filepath.Join(d, "*"))
			want := 0
			if tc.after != "none" {
				want = 1
			}
			if len(left) != want {
				t.Fatalf("left behind: %v", left)
			}
			if tc.op.Old != "" && tc.op.Sides[1] >= 0 && tc.name != "sidecars the shown version does not have" {
				for _, s := range seen {
					if s == "none" {
						t.Fatalf("the database was missing for a step: %v", seen)
					}
				}
			}
		})
	}
}
