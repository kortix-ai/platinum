package volimg

import (
	"context"
	"fmt"
	"testing"
)

// The streamed full index is the index BuildIndex makes from FullIndex, byte
// for byte, on names that sort between a directory and its subtree ("a",
// "a!", "a-b", "a.txt" all sort before "a/...").
func TestWriteSortedIndexMatchesBuildIndex(t *testing.T) {
	r := newDeltaRig(t)
	fs := r.open(true)
	for _, d := range []string{"a", "a/b", "a/b/c", "a-", "a.d", "z", "z/a!"} {
		if _, err := fs.Mkdir(d, Attrs{Mode: 0o755}); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{"a!", "a-b", "a.txt", "a0", "a/x", "a/b!", "a/b.c", "a/b/c/f", "a/b/c.f", "a-/f", "a.d/f", "z/a!/f", "z/a"} {
		if _, err := fs.Create(f, Attrs{Mode: 0o644}, 0, nil); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 3000; i++ { // more than one page
		if _, err := fs.Create(fmt.Sprintf("a/b/file-%05d-with-a-long-enough-name.txt", i), Attrs{Mode: 0o644}, 0, nil); err != nil {
			t.Fatal(err)
		}
	}
	r.must(fs.Close())
	ctx := context.Background()
	vid := VidOf("vc_01J00000000000000000000009")
	fs = r.open(false)
	ops, err := FullIndex(ctx, fs, vid)
	r.must(err)
	want, err := WriteIndex(ctx, NewMemStore(), "org", nil, ops)
	r.must(err)
	got, err := WriteSortedIndex(ctx, NewMemStore(), "org", fs, vid)
	fs.Kill()
	r.must(err)
	if got.Sha != want.Sha || len(got.Root.Pages) != len(want.Root.Pages) || len(got.Root.InoPages) != len(want.Root.InoPages) {
		t.Fatalf("streamed index %s (%d pages, %d ino pages), BuildIndex %s (%d, %d)",
			got.Sha, len(got.Root.Pages), len(got.Root.InoPages), want.Sha, len(want.Root.Pages), len(want.Root.InoPages))
	}
	if len(want.Root.Pages) < 2 {
		t.Fatalf("only %d pages: the test should cut more than one", len(want.Root.Pages))
	}
}
