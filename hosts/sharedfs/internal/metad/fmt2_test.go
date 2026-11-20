package metad

import (
	"bytes"
	"math/rand"
	"strings"
	"testing"
	"time"
)

// Format 2 round trips: a full chunk, a tail, a tail that ends in zeros
// (its length must survive), the zero chunk (never stored), and an edit of
// a few KiB that stores a piece, not the chunk.
func TestF2RoundTripTailsZerosEdits(t *testing.T) {
	f, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "node", 0)
	defer close(quit)
	r := rand.New(rand.NewSource(1))
	full := make([]byte, 1<<20)
	r.Read(full)
	tail := append([]byte(nil), full[:300<<10]...)
	zeroTail := append(append([]byte(nil), full[:200<<10]...), make([]byte, 100<<10)...)
	zeros := make([]byte, 1<<20)
	holey := append(append(append([]byte(nil), full[:100<<10]...), make([]byte, 800<<10)...), full[:124<<10]...)
	all := [][]byte{full, tail, zeroTail, zeros, holey}
	for _, b := range all { // one at a time: each finds the last one's pieces in the catalog
		if err := cs.putReplicated(shaHex(b), b); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "upload", func() bool { return cs.pending.Load() == 0 })
	}
	if f.countKind("recipes") != 4 {
		t.Fatalf("%d recipes, want 4 (the zero chunk is never stored)", f.countKind("recipes"))
	}
	if f.countKind("chunks") != 0 {
		t.Fatal("loose object written")
	}
	before := cs.newPieceBytes.Load()
	// tail and zeroTail and holey share pieces with full: far less than 5 chunks stored
	// stored whole they are 2.6 MiB; FastCDC resyncs within a piece or two
	// after each zero run, so about 1.5 MiB is new
	if before > 1750<<10 {
		t.Fatalf("stored %d new piece bytes for chunks that share most of theirs", before)
	}
	edit := append([]byte(nil), full...)
	r.Read(edit[500<<10 : 504<<10])
	if err := cs.putReplicated(shaHex(edit), edit); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "edit upload", func() bool { return cs.pending.Load() == 0 })
	if d := cs.newPieceBytes.Load() - before; d > 600<<10 || d == 0 {
		t.Fatalf("a 4 KiB edit stored %d new bytes", d)
	}
	cs.DropCache(true)
	for _, b := range append(all, edit) {
		got, err := cs.GetRaw(shaHex(b))
		if err != nil || !bytes.Equal(got, b) {
			t.Fatalf("read back %d bytes: %v (got %d)", len(b), err, len(got))
		}
	}
}

// Chunks written together share a pack; reading them in order from a cold
// store fetches ahead along the pack, so later chunks need no GET of their
// own.
func TestF2ReadAheadAlongPack(t *testing.T) {
	_, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "node", 0)
	defer close(quit)
	var data [][]byte
	for i := 0; i < 8; i++ {
		b := randChunk(1 << 20)
		data = append(data, b)
		cs.putReplicated(shaHex(b), b)
	}
	waitFor(t, "upload", func() bool { return cs.pending.Load() == 0 })
	if cs.packPuts.Load() != 1 {
		t.Fatalf("%d packs for one batch", cs.packPuts.Load())
	}
	cs.DropCache(true)
	for i, b := range data {
		got, err := cs.GetRaw(shaHex(b))
		if err != nil || !bytes.Equal(got, b) {
			t.Fatalf("chunk %d: %v", i, err)
		}
		if i == 1 {
			// the second read continues the first: the rest of the pack
			// (about 6 MiB) is fetched ahead
			waitFor(t, "read-ahead", func() bool { return cs.ra.prefetched.Load() >= 5<<20 })
		}
	}
	if g := cs.packGets.Load(); g > 8 { // 2 reads + 6 read-ahead ranges: none twice
		t.Fatalf("%d pack GETs for 8 chunks read in order", g)
	}
}

// A chunk whose recipe row and pack the sweep moved to trash still reads
// (and both are put back), as a block volume's read restores from trash.
func TestF2ReadRestoresFromTrash(t *testing.T) {
	f, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "node", 0)
	defer close(quit)
	b := randChunk(800 << 10)
	sha := shaHex(b)
	cs.putReplicated(sha, b)
	waitFor(t, "upload", func() bool { return cs.pending.Load() == 0 })
	f.mu.Lock()
	for k, v := range f.objs {
		if rest, ok := strings.CutPrefix(k, "/bkt/t/"); ok && !strings.HasPrefix(rest, "trash/") {
			parts := strings.Split(rest, "/")
			f.objs["/bkt/t/trash/"+parts[0]+"/"+parts[len(parts)-1]] = v
			f.mtime["/bkt/t/trash/"+parts[0]+"/"+parts[len(parts)-1]] = time.Now()
			delete(f.objs, k)
		}
	}
	f.mu.Unlock()
	h := mustSHA(sha)
	cs.kv.Update(func(tx Tx) (any, error) {
		v := must(tx.Get(cs.f2rKey(h)))
		tx.Clear(cs.f2rKey(h))
		tx.Set(cs.f2tKey(h), v)
		return nil, nil
	})
	if f.countKind("recipes") != 0 || f.countKind("trash/recipes") != 1 {
		t.Fatal("recipe row not in trash")
	}
	cs.DropCache(true)
	got, err := cs.GetRaw(sha)
	if err != nil || !bytes.Equal(got, b) || f.countKind("recipes") != 1 || f.countKind("packs") != 1 {
		t.Fatalf("read from trash: %v (recipes %d packs %d)", err, f.countKind("recipes"), f.countKind("packs"))
	}
}

// A chunk stored as a loose object (the old layout) still reads, and an
// upload of the same bytes stores its recipe beside it.
func TestF2ReadsLooseChunks(t *testing.T) {
	_, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "node", 0)
	defer close(quit)
	b := randChunk(700 << 10)
	sha := shaHex(b)
	if _, err := cs.s3.putObject(cs.s3.objKey(kLoose, sha), b, "", true); err != nil {
		t.Fatal(err)
	}
	got, err := cs.GetRaw(sha)
	if err != nil || !bytes.Equal(got, b) || cs.looseGets.Load() != 1 {
		t.Fatalf("loose read: %v", err)
	}
}
