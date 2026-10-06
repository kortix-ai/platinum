package main

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// An ignore that matches too much hides a user's files from every other
// mount; one that matches too little is only slower. These pin both edges.
func TestVolIgnoreMatch(t *testing.T) {
	ig := volParseIgnore("# build output\n/dist/\n*.log\n!keep.log\nlogs/**/tmp\n!venv/\nsecret?.txt\n")
	cases := []struct {
		p     string
		dir   bool
		want  bool
		label string
	}{
		{"node_modules", true, true, "default folder"},
		{"app/node_modules/react/index.js", false, true, "under a default folder, any depth"},
		{"node_modules", false, false, "a file named like a folder pattern"},
		{"src/__pycache__/x.pyc", false, true, "bytecode cache"},
		{"venv/bin/python", false, false, "a default taken back with !"},
		{".venv/bin/python", false, true, "the other default stays"},
		{"dist/app.js", false, true, "anchored folder"},
		{"web/dist/app.js", false, false, "anchored: not deeper down"},
		{"a/b/x.log", false, true, "unanchored name pattern"},
		{"keep.log", false, false, "re-included"},
		{"logs/a/b/tmp", false, true, "** spans folders"},
		{"logs/tmp", false, true, "** spans none"},
		{"secret1.txt", false, true, "?"},
		{"build/out.js", false, false, "build outputs are not a default"},
		{"target/release/x", false, false, "nor target"},
		{".cache/huggingface/model.bin", false, false, "nor caches"},
		{".ptignore", false, false, "the list itself"},
		{".git/node_modules", true, false, "inside a git directory"},
		{"app/.git/objects/ab/cd", false, false, "a git directory's files"},
		{"node_modules/pkg/.git/HEAD", false, true, "a git directory under an ignored folder goes with it"},
		{"data.db-wal", false, false, "a sidecar goes with its database"},
	}
	for _, c := range cases {
		if got := ig.ignored(c.p, c.dir); got != c.want {
			t.Errorf("%s: ignored(%q, dir=%v) = %v, want %v", c.label, c.p, c.dir, got, c.want)
		}
	}
	db := volParseIgnore("*.db\n")
	if !db.ignored("x/data.db-wal", false) || !db.ignored("x/data.db", false) {
		t.Error("an ignored database must take its sidecars")
	}
	// A folder ignored takes everything under it: a later ! cannot pull a
	// file out of it (as in git), so a sync never half-applies a tree.
	if !volParseIgnore("!node_modules/keep.js\n").ignored("node_modules/keep.js", false) {
		t.Error("re-including a file inside an ignored folder must not work")
	}
	if volParseIgnore("[\n").ignored("[", false) {
		t.Error("a malformed pattern must match nothing")
	}
}

// The sync keeps every change but the ignored ones, removals included, and
// knows a folder from the entry on either side.
func TestVolIgnoreChanges(t *testing.T) {
	ig := volParseIgnore("")
	dir := &volimg.Entry{Type: volimg.TypeDir}
	file := &volimg.Entry{Type: volimg.TypeFile}
	in := []volimg.Change{
		{Path: "node_modules", M: dir},
		{Path: "node_modules/a.js", M: file},
		{Path: "old/node_modules", Del: true, B: dir},
		{Path: "src/a.js", M: file},
		{Path: "node_modules", Del: true, B: file}, // a file of that name
	}
	out, n := volIgnoreChanges(in, ig)
	if n != 3 || len(out) != 2 || out[0].Path != "src/a.js" || out[1].Path != "node_modules" {
		t.Fatalf("got %d dropped, kept %+v", n, out)
	}
}
