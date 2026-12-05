package metad

import (
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// VerifyChunks passes only while every chunk the metadata names can be
// read: a recipe in trash still counts, a chunk whose recipe or pack was
// deleted for good does not, and a chunk read whole hashes to its name.
func TestVerifyChunksFindsADeletedChunk(t *testing.T) {
	e, f := s3Env(t)
	a, b := e.stored(randChunk(300<<10)), e.stored(randChunk(200<<10))
	c := e.dial("vfy", "A", false, "")
	ino := c.ok(create(root, "f")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: 2 * wire2.ChunkSize, Chunks: []string{a, b}})

	base := *e.s.chunks.s3
	verify := func(sample int) VerifyStats {
		t.Helper()
		st, err := VerifyChunks(e.kv, e.prefix, nil, &base, "", sample)
		if err != nil {
			t.Fatal(err)
		}
		return st
	}
	if st := verify(10); st.Chunks != 2 || st.Missing != 0 || st.Read != 2 {
		t.Fatalf("all stored: %+v", st)
	}
	move := func(from, to string) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.objs[to] = f.objs[from]
		delete(f.objs, from)
	}
	// a recipe the sweep moved to trash is still readable (the read path puts it back)
	move("/bkt/"+base.objKey(kRecipes, a), "/bkt/"+base.trashKey(kRecipes, a))
	if st := verify(10); st.Missing != 0 {
		t.Fatalf("recipe in trash: %+v", st)
	}
	// deleted for good: the restore must not verify
	f.mu.Lock()
	delete(f.objs, "/bkt/"+base.trashKey(kRecipes, a))
	f.mu.Unlock()
	st := verify(0)
	if st.Missing != 1 || len(st.FirstMissing) != 1 || !strings.Contains(st.FirstMissing[0], a) {
		t.Fatalf("recipe gone: %+v", st)
	}
	// a pack gone: every chunk it holds is unreadable
	f.mu.Lock()
	for k := range f.objs {
		if strings.Contains(k, "/packs/") {
			delete(f.objs, k)
		}
	}
	f.mu.Unlock()
	if st := verify(0); st.Missing != 2 {
		t.Fatalf("packs gone: %+v", st)
	}
}
