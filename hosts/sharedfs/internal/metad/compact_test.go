package metad

import (
	"bytes"
	"math/rand/v2"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// patchedVersions stores a 1 MiB chunk and four versions of it, each with
// another 16 KiB rewritten, each version uploaded on its own (its new pieces
// in a pack of its own): the last reuses pieces from five packs. The bytes
// are seeded, so the pieces (and pack sizes) are the same every run.
func patchedVersions(e *tenv) []string {
	r := rand.NewChaCha8([32]byte{7})
	b := make([]byte, 1<<20)
	r.Read(b)
	shas := []string{e.stored(b)}
	for k := 1; k <= 4; k++ {
		b = bytes.Clone(b)
		r.Read(b[k*200<<10 : k*200<<10+16<<10])
		shas = append(shas, e.stored(b))
	}
	return shas
}

func (e *tenv) recipePacks(sha string) int {
	m, _ := e.s.chunks.recipesGet([]volfmt.SHA{mustSHA(sha)})
	rec, err := volfmt.DecodeRecipe(m[mustSHA(sha)])
	if err != nil {
		e.t.Fatal(err)
	}
	return len(rec.Packs())
}

// A live chunk spread over packs that only it still needs (its older
// versions are gone) is stored whole again by the sweep: its cold read is
// one GET, it reads back, and the old packs are named by nothing live.
func TestSweepCompactsFragmentedChunk(t *testing.T) {
	e, _ := s3Env(t)
	shas := patchedVersions(e)
	last := shas[len(shas)-1]
	if n := e.recipePacks(last); n < compactPacks {
		t.Fatalf("setup: the last version reads from %d packs", n)
	}
	want, err := e.s.chunks.GetRaw(last)
	if err != nil {
		t.Fatal(err)
	}
	c := e.dial("v", "A", false, "")
	fi := c.ok(create(root, "f")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: fi, Size: 1 << 20, Chunks: []string{last}})
	st := e.sweep(time.Now().Add(72*time.Hour), nil)
	if st.Compacted != 1 || st.CompactFrees == 0 {
		t.Fatalf("compact: %+v", st)
	}
	if n := e.recipePacks(last); n != 1 {
		t.Fatalf("compacted chunk reads from %d packs", n)
	}
	e.s.chunks.DropCache(true)
	gets := e.s.chunks.packGets.Load()
	if got, err := e.s.chunks.GetRaw(last); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("read after compaction: %v", err)
	}
	if n := e.s.chunks.packGets.Load() - gets; n != 1 {
		t.Fatalf("cold read of the compacted chunk took %d GETs", n)
	}
	// a second run finds nothing to do
	if st := e.sweep(time.Now().Add(73*time.Hour), nil); st.Compacted != 0 {
		t.Fatalf("second run: %+v", st)
	}
}

// When the packs are also named by a version that is kept (here the first),
// a rewrite frees less than it writes: the chunk is left as it is (dedupe
// is kept).
func TestSweepKeepsSharedFragmentedChunk(t *testing.T) {
	e, _ := s3Env(t)
	shas := patchedVersions(e)
	c := e.dial("v", "A", false, "")
	for i, sha := range []string{shas[0], shas[len(shas)-1]} {
		fi := c.ok(create(root, []string{"v1", "v5"}[i])).Inode.Ino
		c.ok(wire2.Req{Op: wire2.OPublish, Ino: fi, Size: 1 << 20, Chunks: []string{sha}})
	}
	before := e.recipePacks(shas[len(shas)-1])
	st := e.sweep(time.Now().Add(72*time.Hour), nil)
	if st.Compacted != 0 || e.recipePacks(shas[len(shas)-1]) != before {
		t.Fatalf("compacted a chunk that shares its packs with a kept version: %+v", st)
	}
}
