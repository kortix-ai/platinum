package volgw

import (
	"context"
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func vid(n int) [16]byte {
	var v [16]byte
	v[0], v[1], v[15] = byte(n>>8), byte(n), 1
	return v
}

func fileE(p string, v, ino int, size uint64) *volimg.Entry {
	return &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Size: size, MtimeNs: int64(v) * 1e9,
		Vid: vid(v), Ino: uint64(ino), Igen: 1, Nlink: 1,
		Extents: []volimg.Extent{{FileOff: 0, ImageOff: uint64(v) << 20, Len: size}}}
}

func dirE(p string, v, ino int) *volimg.Entry {
	return &volimg.Entry{Path: p, Type: volimg.TypeDir, Mode: 0o40755, MtimeNs: int64(v) * 1e9, Vid: vid(v), Ino: uint64(ino), Igen: 1, Nlink: 2}
}

func buildIdx(t *testing.T, st volimg.BlockStore, base *volimg.Index, ops ...volimg.EntryOp) *volimg.Index {
	t.Helper()
	x, err := volimg.WriteIndex(context.Background(), st, "org", base, ops)
	if err != nil {
		t.Fatal(err)
	}
	return x
}

func put(e *volimg.Entry) volimg.EntryOp { return volimg.EntryOp{Entry: e} }
func del(p string) volimg.EntryOp        { return volimg.EntryOp{Del: true, Path: p} }

func summarize(cs []DiffChange) []string {
	out := []string{}
	for _, c := range cs {
		s := c.Status + " " + c.Path
		if c.OldPath != nil {
			s += " <- " + *c.OldPath
		}
		out = append(out, s)
	}
	return out
}

func eqStrings(t *testing.T, got, want []string) {
	t.Helper()
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("got\n  %q\nwant\n  %q", got, want)
	}
}

func TestDiffAddModifyDeleteRenameNested(t *testing.T) {
	ctx := context.Background()
	st := volimg.NewMemStore()
	a := buildIdx(t, st, nil,
		put(dirE("", 1, 1)), put(dirE("lost+found", 1, 2)),
		put(dirE("src", 1, 3)), put(dirE("src/lib", 1, 4)),
		put(fileE("README.md", 10, 10, 100)),
		put(fileE("src/main.go", 11, 11, 200)),
		put(fileE("src/lib/util.go", 12, 12, 300)),
		put(fileE("src/lib/old.go", 13, 13, 400)),
		put(fileE("gone.txt", 14, 14, 50)),
	)
	b := buildIdx(t, st, a,
		// root and src move their times only because children changed: hidden
		put(dirE("", 2, 1)), put(dirE("src", 2, 3)),
		// modify: new version, same inode
		put(func() *volimg.Entry { e := fileE("README.md", 20, 10, 150); return e }()),
		// delete
		del("gone.txt"),
		// rename (same vid and inode) across directories
		del("src/lib/old.go"), put(fileE("src/new/old.go", 13, 13, 400)), put(dirE("src/new", 21, 22)),
		// add, nested
		put(dirE("docs", 22, 23)), put(fileE("docs/a/b.md", 23, 24, 7)), put(dirE("docs/a", 22, 25)),
		// chmod on a dir is a real modification
		put(func() *volimg.Entry { e := dirE("src/lib", 2, 4); e.Mode = 0o40700; return e }()),
		// lost+found churn is never shown
		put(fileE("lost+found/#123", 24, 26, 1)),
	)
	conversion, _, err := diffIndexes(ctx, a, b, "", "", 100, true)
	if err != nil {
		t.Fatal(err)
	}
	foundParent := false
	for _, c := range conversion {
		if c.Path == "/src" && c.After != nil && c.After.Type == "dir" {
			foundParent = true
		}
	}
	if !foundParent {
		t.Fatal("conversion diff omitted parent /src")
	}
	page, next, err := DiffIndexes(ctx, a, b, "", "", 100)
	if err != nil {
		t.Fatal(err)
	}
	if next != nil {
		t.Fatalf("unexpected cursor %q", *next)
	}
	eqStrings(t, summarize(page), []string{
		"modified /README.md",
		"added /docs",
		"added /docs/a",
		"added /docs/a/b.md",
		"deleted /gone.txt",
		"modified /src/lib",
		"added /src/new",
		"renamed /src/new/old.go <- /src/lib/old.go",
	})
	mod := page[0]
	if mod.Before.Size != 100 || mod.After.Size != 150 || mod.Before.Mode != 0o644 || mod.After.Mtime != 20_000 || mod.Type != "file" {
		t.Fatalf("modified meta: %+v %+v", *mod.Before, *mod.After)
	}
	if d := page[4]; d.After != nil || d.Before == nil || d.Before.Size != 50 {
		t.Fatalf("delete meta: %+v", d)
	}
	if a := page[3]; a.Before != nil || a.After == nil || a.After.Size != 7 {
		t.Fatalf("add meta: %+v", a)
	}
	if r := page[7]; r.Before.Size != 400 || r.After.Size != 400 {
		t.Fatalf("rename meta: %+v", r)
	}

	// The reverse diff mirrors it.
	rev, _, err := DiffIndexes(ctx, b, a, "", "", 100)
	if err != nil {
		t.Fatal(err)
	}
	eqStrings(t, summarize(rev), []string{
		"modified /README.md",
		"deleted /docs",
		"deleted /docs/a",
		"deleted /docs/a/b.md",
		"added /gone.txt",
		"modified /src/lib",
		"renamed /src/lib/old.go <- /src/new/old.go",
		"deleted /src/new",
	})

	// A path filter keeps a rename when either side is under it.
	sub, _, err := DiffIndexes(ctx, a, b, "src/lib", "", 100)
	if err != nil {
		t.Fatal(err)
	}
	eqStrings(t, summarize(sub), []string{"modified /src/lib", "renamed /src/new/old.go <- /src/lib/old.go"})
	sub, _, _ = DiffIndexes(ctx, a, b, "docs", "", 100)
	eqStrings(t, summarize(sub), []string{"added /docs", "added /docs/a", "added /docs/a/b.md"})

	// Same commit: nothing.
	same, _, err := DiffIndexes(ctx, b, b, "", "", 100)
	if err != nil || len(same) != 0 {
		t.Fatalf("same index: %v %v", same, err)
	}
}

func TestDiffRenameDetection(t *testing.T) {
	ctx := context.Background()
	st := volimg.NewMemStore()
	a := buildIdx(t, st, nil,
		put(fileE("a.txt", 1, 1, 10)),
		put(fileE("b.txt", 2, 2, 20)),
		put(fileE("c.txt", 3, 3, 30)),
	)
	// a.txt: renamed by a sandbox mv (new vid, same inode+generation).
	// b.txt: moved by the files API (new vid and inode, same extents).
	// c.txt: deleted, and an unrelated d.txt created that reuses its inode
	// number under a new generation: not a rename.
	aMoved := fileE("x/a.txt", 9, 1, 10)
	aMoved.Extents[0].ImageOff = 99 << 20
	bMoved := fileE("y/b.txt", 8, 50, 20)
	bMoved.Extents = []volimg.Extent{{FileOff: 0, ImageOff: 2 << 20, Len: 20}}
	d := fileE("d.txt", 7, 3, 30)
	d.Igen = 2
	b := buildIdx(t, st, a, del("a.txt"), del("b.txt"), del("c.txt"), put(aMoved), put(bMoved), put(d))
	page, _, err := DiffIndexes(ctx, a, b, "", "", 100)
	if err != nil {
		t.Fatal(err)
	}
	eqStrings(t, summarize(page), []string{
		"deleted /c.txt",
		"added /d.txt",
		"renamed /x/a.txt <- /a.txt",
		"renamed /y/b.txt <- /b.txt",
	})
}

func TestDiffPaging(t *testing.T) {
	ctx := context.Background()
	st := volimg.NewMemStore()
	a := buildIdx(t, st, nil, put(dirE("", 1, 1)), put(fileE("keep", 1, 2, 1)))
	var ops []volimg.EntryOp
	// Enough rows to span several index pages.
	const n = 5000
	for i := 0; i < n; i++ {
		ops = append(ops, put(fileE(fmt.Sprintf("d%02d/f%05d-%s", i%37, i, "padding-padding-padding-padding"), 100+i, 100+i, uint64(i))))
	}
	b := buildIdx(t, st, a, ops...)
	seen := map[string]bool{}
	cursor := ""
	pages := 0
	var last string
	for {
		page, next, err := DiffIndexes(ctx, a, b, "", cursor, 333)
		if err != nil {
			t.Fatal(err)
		}
		pages++
		for _, c := range page {
			if seen[c.Path] {
				t.Fatalf("%s listed twice", c.Path)
			}
			if c.Path <= last {
				t.Fatalf("out of order: %s after %s", c.Path, last)
			}
			last = c.Path
			seen[c.Path] = true
		}
		if next == nil {
			break
		}
		if len(page) != 333 {
			t.Fatalf("short page %d before the end", len(page))
		}
		cursor = *next
	}
	if len(seen) != n {
		t.Fatalf("saw %d changes, want %d", len(seen), n)
	}
	if want := (n + 332) / 333; pages != want {
		t.Fatalf("pages = %d, want %d", pages, want)
	}
}
