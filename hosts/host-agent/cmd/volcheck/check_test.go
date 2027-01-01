package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// fixture is a small recorded run: one private volume, one mount, three
// commits. mutate changes it before the check.
type fixture struct {
	evs   []*Ev
	rows  []*dbCommit
	trees []*tree
}

func newFixture() *fixture {
	t0 := time.Now().Add(-time.Minute).UTC()
	at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
	ts := func(s int) string { return at(s).Format(time.RFC3339Nano) }
	seq := func(n int64) *int64 { return &n }
	f := &fixture{}
	f.evs = []*Ev{
		{N: 1, Vol: "v", Op: "create-vol", T0: at(0), T1: at(0), Res: "ok", Commit: "c1", Outcome: "git"},
		{N: 2, Vol: "v", Mount: "m", Op: "mount", T0: at(1), T1: at(1), Res: "ok", Mounted: "c1"},
		{N: 3, Vol: "v", Mount: "m", Op: "write", Path: "/f00", Tok: "A", T0: at(2), T1: at(2), Res: "ok"},
		{N: 4, Vol: "v", Mount: "m", Op: "commit", T0: at(3), T1: at(4), Res: "ok", Commit: "c2", Outcome: "fast"},
		{N: 5, Vol: "v", Mount: "m", Op: "write", Path: "/f01", Tok: "B", T0: at(5), T1: at(5), Res: "ok"},
		{N: 6, Vol: "v", Mount: "m", Op: "commit", T0: at(6), T1: at(7), Res: "ok", Commit: "c3", Outcome: "fast"},
	}
	row := func(id string, s int64, kind, parent, base, mount string, created int) *dbCommit {
		return &dbCommit{ID: id, VolumeID: "v", Kind: kind, Seq: seq(s), OnHead: true, Parent: parent, Base: base, MountID: mount,
			S3Written: true, MetaFlushed: true, IndexSha: "x", CreatedAt: ts(created)}
	}
	f.rows = []*dbCommit{row("c1", 1, "init", "", "", "", 0), row("c2", 2, "fast", "c1", "c1", "m", 4), row("c3", 3, "fast", "c2", "c2", "m", 7)}
	file := func(tok, vid string) *parsed { return &parsed{Tok: tok, OK: true, Vid: vid} }
	f.trees = []*tree{
		{Commit: "c1", Volume: "v", Files: map[string]*parsed{}},
		{Commit: "c2", Volume: "v", Files: map[string]*parsed{"/f00": file("A", "2")}},
		{Commit: "c3", Volume: "v", Files: map[string]*parsed{"/f00": file("A", "2"), "/f01": file("B", "3")}},
	}
	return f
}

func (f *fixture) check(t *testing.T) map[string]int {
	t.Helper()
	dir := t.TempDir()
	write := func(name string, n int, item func(i int) any) {
		fh, err := os.Create(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		enc := json.NewEncoder(fh)
		for i := 0; i < n; i++ {
			_ = enc.Encode(item(i))
		}
		fh.Close()
	}
	write("history.jsonl", len(f.evs), func(i int) any { return f.evs[i] })
	write("commits.jsonl", len(f.rows), func(i int) any { return f.rows[i] })
	write("trees.jsonl", len(f.trees), func(i int) any { return f.trees[i] })
	c, err := checkMain(dir)
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]int{}
	for _, a := range c.anoms {
		kinds[a.Kind]++
	}
	return kinds
}

func TestCleanHistoryHasNoAnomalies(t *testing.T) {
	if k := newFixture().check(t); len(k) != 0 {
		t.Fatalf("anomalies in a clean history: %v", k)
	}
}

// Each injected defect is one of the classes the checker exists for, and
// each is reported as such.
func TestInjectedAnomaliesAreFound(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(f *fixture)
		want   string
	}{
		{"a file's bytes are wrong", func(f *fixture) { f.trees[2].Files["/f00"].OK, f.trees[2].Files["/f00"].Bad = false, "bytes differ" }, "CORRUPT"},
		{"content no write produced", func(f *fixture) { f.trees[2].Files["/f02"] = &parsed{Tok: "Z", OK: true, Vid: "9"} }, "PHANTOM"},
		{"an acknowledged write is missing", func(f *fixture) { delete(f.trees[2].Files, "/f01") }, "ACKED_COMMIT_INCOMPLETE"},
		{"a deleted file comes back", func(f *fixture) {
			f.evs = append(f.evs[:5], &Ev{N: 5, Vol: "v", Mount: "m", Op: "delete", Path: "/f00", T0: f.evs[4].T0, T1: f.evs[4].T1, Res: "ok"}, f.evs[5])
			f.trees[2].Files = map[string]*parsed{"/f00": {Tok: "A", OK: true, Vid: "2"}}
		}, "ACKED_COMMIT_INCOMPLETE"},
		{"ack names older commit", func(f *fixture) { f.evs[5].Commit = "c1" }, "ACKED_COMMIT_INCOMPLETE"},
		{"missing mode", func(f *fixture) { f.evs = f.evs[1:] }, "MISSING_MODE"},
		{"contradictory scans", func(f *fixture) {
			f.trees = append(f.trees, &tree{Commit: "c3", Volume: "v", Files: map[string]*parsed{}})
		}, "CONFLICTING_SCAN"},
		{"a scan is missing", func(f *fixture) { f.trees = f.trees[:2] }, "MISSING_SCAN"},
		{"an acknowledged commit never reached S3", func(f *fixture) { f.rows[2].S3Written = false }, "NOT_IN_S3"},
		{"a commit cannot be read from S3", func(f *fixture) { f.trees[2] = &tree{Commit: "c3", Volume: "v", Err: "index: not found"} }, "UNREADABLE_FROM_S3"},
		{"a stale base fast-forwards over a newer head", func(f *fixture) {
			// c3 was made against c1 but became head over c2: c2's /f00 is lost.
			f.rows[2].Base = "c1"
			f.trees[2].Files = map[string]*parsed{"/f01": {Tok: "B", OK: true, Vid: "3"}}
			f.evs[4].Mount, f.rows[2].MountID = "m2", "m2" // another writer's commit
			f.evs[5].Mount = "m2"
		}, "MERGE_ORDER"},
		{"a guest read sees an old version", func(f *fixture) {
			f.evs = append(f.evs, &Ev{N: 7, Vol: "v", Mount: "m", Op: "read", Path: "/f01", T0: f.evs[5].T1.Add(time.Second), T1: f.evs[5].T1.Add(time.Second), Res: "ok", Absent: true})
		}, "READ_MISMATCH"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture()
			tc.mutate(f)
			k := f.check(t)
			if k[tc.want] == 0 {
				t.Fatalf("want %s, got %v", tc.want, k)
			}
		})
	}
}

func TestMergeOneIsLastWriterWins(t *testing.T) {
	B := ftree{"/a": {"a1", "1"}, "/b": {"b1", "1"}, "/c": {"c1", "1"}}
	H := ftree{"/a": {"a2", "2"}, "/b": {"b1", "1"}, "/c": {"c2", "2"}, "/n": {"n2", "2"}}
	M := ftree{"/a": {"a3", "3"}, "/b": {"b1", "1"}} // wrote /a, deleted /c
	got := mergeOne(B, M, H)
	want := ftree{"/a": {"a3", "3"}, "/b": {"b1", "1"}, "/c": {"c2", "2"}, "/n": {"n2", "2"}} // R2 wins, R8 delete lost
	if len(diff(want, got, nil)) != 0 {
		t.Fatalf("merge: %v", got)
	}
}

func TestContentRoundTrip(t *testing.T) {
	for _, n := range []int64{minSize("tok.1"), 4096, 1<<20 + 17} {
		b := gen("tok.1", n)
		if p := verify(b); !p.OK || p.Tok != "tok.1" {
			t.Fatalf("size %d: %+v", n, p)
		}
		b[len(b)/2] ^= 1
		if p := verify(b); p.OK {
			t.Fatalf("size %d: a flipped byte verified", n)
		}
	}
}
