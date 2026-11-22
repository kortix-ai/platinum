package metad

import (
	"bytes"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// A reader that fetches a file's chunks in order, from a cold metad, finds
// the rest already fetched: metad reads ahead along the chunk list it
// handed out (fileahead.go). A random read starts nothing.
func TestFileReadAhead(t *testing.T) {
	e, _ := s3Env(t)
	c := e.dial("v", "A", false, "")
	var shas []string
	var data [][]byte
	for i := 0; i < 12; i++ {
		b := randChunk(1 << 20)
		data = append(data, b)
		putChunk(t, e.http, b)
		shas = append(shas, shaHex(b))
	}
	waitFor(t, "upload", func() bool { return e.s.chunks.pending.Load() == 0 })
	fi := c.ok(create(root, "f")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: fi, Size: int64(len(shas)) << 20, Chunks: shas})
	e.s.chunks.DropCache(true)
	got := c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: fi, Limit: 100}).Chunks
	if len(got) != 12 {
		t.Fatalf("getchunks: %d", len(got))
	}
	get := func(i int) {
		resp, err := http.Get("http://" + e.http + "/chunk/" + got[i])
		if err != nil || resp.StatusCode != 200 {
			t.Fatalf("GET chunk %d: %v %v", i, err, resp)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if !bytes.Equal(b, data[i]) {
			t.Fatalf("chunk %d differs", i)
		}
	}
	get(0)
	get(1)
	waitFor(t, "read-ahead", func() bool { return e.s.chunks.fa.fetched.Load() >= 10 })
	g0 := e.s.chunks.s3Gets.Load()
	for i := 2; i < 12; i++ {
		get(i)
	}
	if d := e.s.chunks.s3Gets.Load() - g0; d != 0 {
		t.Fatalf("%d S3 fetches after read-ahead", d)
	}
	e.s.chunks.DropCache(true)
	n0 := e.s.chunks.fa.fetched.Load()
	c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: fi, Limit: 100})
	get(11)
	get(2)
	time.Sleep(300 * time.Millisecond)
	if e.s.chunks.fa.fetched.Load() != n0 {
		t.Fatal("random reads started read-ahead")
	}
}

// A chunk whose stored pieces are spread over more than maxReusePacks packs
// (patched in separate upload batches) is stored whole again, so it reads
// with one ranged GET.
func TestF2RewritesFragmentedChunk(t *testing.T) {
	_, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "node", 0)
	defer close(quit)
	b := randChunk(1 << 20)
	cs.putReplicated(shaHex(b), b)
	waitFor(t, "upload", func() bool { return cs.pending.Load() == 0 })
	for i := 0; i < maxReusePacks+2; i++ { // patches, each its own batch and pack
		b = append([]byte(nil), b...)
		copy(b[(50+90*i)<<10:], randChunk(4096))
		cs.putReplicated(shaHex(b), b)
		waitFor(t, "upload", func() bool { return cs.pending.Load() == 0 })
	}
	if cs.rewrites.Load() == 0 {
		t.Fatal("no fragmented chunk stored whole again")
	}
	m, _ := cs.recipesGet([]volfmt.SHA{mustSHA(shaHex(b))})
	rec, err := decodeRecipe(m[mustSHA(shaHex(b))])
	if err != nil || len(rec.Packs()) > maxReusePacks+1 {
		t.Fatalf("last version's recipe names %d packs (%v)", len(rec.Packs()), err)
	}
	cs.DropCache(true)
	if got, err := cs.GetRaw(shaHex(b)); err != nil || !bytes.Equal(got, b) {
		t.Fatalf("read back: %v", err)
	}
}
