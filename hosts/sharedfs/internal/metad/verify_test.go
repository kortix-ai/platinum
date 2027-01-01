package metad

import (
	"encoding/hex"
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

func TestVerifyChunksUsesTheVolumeBlobNamespace(t *testing.T) {
	e, _ := s3Env(t)
	c := e.dial("vfy", "A", false, "")
	if err := e.s.SetVolOrg("vfy", "owner"); err != nil {
		t.Fatal(err)
	}
	data := []byte(strings.Repeat("restored", 1024))
	req := create(root, "small")
	req.Data, req.Size = data, int64(len(data))
	in := c.ok(req).Inode
	if in.C1 != shaHex(data) {
		t.Fatal("expected a small-file blob")
	}
	verify := func(wantMissing int64) {
		t.Helper()
		st, err := VerifyChunks(e.kv, e.prefix, nil, e.s.chunks.s3, "", 0)
		if err != nil || st.Chunks != 1 || st.Missing != wantMissing {
			t.Fatalf("want %d missing, got %+v, %v", wantMissing, st, err)
		}
	}
	verify(0)
	raw, _ := hex.DecodeString(in.C1)
	move := func(from, to []byte) {
		t.Helper()
		if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
			tx.Set(to, must(tx.Get(from)))
			tx.Clear(from)
			return nil, nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	own, other := e.s.orgBlobKey("owner", raw), e.s.orgBlobKey("other", raw)
	move(own, other)
	verify(1)
	move(other, e.s.blobKey(raw))
	verify(0)
	// An unreadable org row shadows even a valid legacy copy.
	if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(own, []byte("corrupt"))
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	verify(1)
}
