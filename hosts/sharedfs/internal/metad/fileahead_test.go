package metad

import (
	"bytes"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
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
	m, _ := cs.recipeGet(mustSHA(shaHex(b)))
	rec, err := decodeRecipe(m)
	if err != nil || len(rec.Packs()) > maxReusePacks+1 {
		t.Fatalf("last version's recipe names %d packs (%v)", len(rec.Packs()), err)
	}
	cs.DropCache(true)
	if got, err := cs.GetRaw(shaHex(b)); err != nil || !bytes.Equal(got, b) {
		t.Fatalf("read back: %v", err)
	}
}

// A chunk name that is not one is refused before any tier: a 1-character
// name reached the S3 fetch, whose key building panicked after the fetch
// had registered itself, so every later GET of that name waited forever on
// a fetch that would never finish.
func TestChunkGetBadShaIs400AndDoesNotWedge(t *testing.T) {
	e, _ := s3Env(t)
	hc := &http.Client{Timeout: 5 * time.Second}
	for _, method := range []string{"GET", "GET", "HEAD"} {
		req, _ := http.NewRequest(method, "http://"+e.http+"/chunk/a", nil)
		resp, err := hc.Do(req)
		if err != nil {
			t.Fatalf("%s /chunk/a: %v", method, err)
		}
		resp.Body.Close()
		if resp.StatusCode != 400 {
			t.Fatalf("%s /chunk/a: %d, want 400", method, resp.StatusCode)
		}
	}
	// a fetch that fails however it fails ends its flight: the next reader
	// of the same name gets an answer, not a wait
	for i := 0; i < 2; i++ {
		done := make(chan error, 1)
		go func() { _, err := e.s.chunks.fetchOnce("a"); done <- err }()
		select {
		case err := <-done:
			if err == nil {
				t.Fatalf("fetch %d of a bad name: no error", i)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("fetch %d of a bad name: still waiting", i)
		}
	}
}

// A client that sends its headers, or a chunk's body, slowly is cut off
// instead of holding the connection (and the body's buffer, up to a chunk)
// for as long as it likes.
func TestChunkHTTPSlowClientIsCut(t *testing.T) {
	oh, ob := httpHeaderTimeout, chunkBodyTimeout
	httpHeaderTimeout, chunkBodyTimeout = 300*time.Millisecond, 300*time.Millisecond
	t.Cleanup(func() { httpHeaderTimeout, chunkBodyTimeout = oh, ob })
	e := newEnv(t, nil)
	sha := shaHex([]byte("x"))
	for _, c := range []struct{ what, send string }{
		{"headers", "GET /stats HTTP/1.1\r\nHost: m\r\n"},
		{"chunk body", "PUT /chunk/" + sha + " HTTP/1.1\r\nHost: m\r\nContent-Length: 1000\r\n\r\npartial"},
		{"missing body", "POST /chunks/missing HTTP/1.1\r\nHost: m\r\nContent-Length: 1000\r\n\r\n[\"" + sha[:10]},
	} {
		nc := mustDial(t, e.http)
		if _, err := io.WriteString(nc, c.send); err != nil {
			t.Fatal(err)
		}
		nc.SetReadDeadline(time.Now().Add(5 * time.Second))
		t0 := time.Now()
		_, err := io.Copy(io.Discard, nc) // until metad closes it
		nc.Close()
		if err != nil {
			t.Fatalf("slow %s: connection still open after %v (%v)", c.what, time.Since(t0).Round(time.Millisecond), err)
		}
	}
	// a client that sends at speed is served as before
	putChunk(t, e.http, []byte("x"))
}
