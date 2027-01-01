package metad

import (
	"errors"
	"os"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// A durable PUT (-durability s3) of a chunk new to the store stores the
// local copy while the upload runs, and answers only once both are done:
// the upload landing first does not ack a PUT whose local copy is not yet
// durable, and a local copy that fails fails the PUT though S3 holds it.
func TestDurablePutOverlapsUpload(t *testing.T) {
	f, url := newFakeS3(t)
	cs, err := NewChunkStore(t.TempDir(), true, "")
	if err != nil {
		t.Fatal(err)
	}
	c, _ := NewS3(url, "fr-par", "bkt", "t/", "AK", "SK")
	c.EnsureBucket()
	quit := make(chan struct{})
	defer close(quit)
	if err := cs.EnableS3(c, "s3", 0, quit); err != nil {
		t.Fatal(err)
	}
	put := func(raw []byte) chan error {
		stored := dedupe.Encode(raw)
		sha := shaHex(raw)
		b, fc, err := acceptChunk(sha, stored, map[string][]string{"X-Sfs-Codec": {"1"}})
		if err != nil {
			t.Fatal(err)
		}
		ch := make(chan error, 1)
		go func() {
			arrived := cs.arrival()
			defer arrived()
			ch <- cs.putReplicatedA(sha, b, false, fc, arrived)
		}()
		return ch
	}
	inS3 := func() int {
		f.mu.Lock()
		defer f.mu.Unlock()
		return len(f.objs)
	}

	// 1. the local copy's dir fsync stalls: the upload lands meanwhile,
	// the PUT does not answer until the copy is durable
	gate := make(chan struct{})
	cs.syncDir = func(d *os.File) error { <-gate; return d.Sync() }
	raw := randChunk(256 << 10)
	before := inS3()
	ch := put(raw)
	waitFor(t, "upload while the local copy is being stored", func() bool { return inS3() > before })
	select {
	case err := <-ch:
		t.Fatalf("PUT answered (%v) before its local copy was durable", err)
	case <-time.After(200 * time.Millisecond):
	}
	close(gate)
	if err := <-ch; err != nil {
		t.Fatal(err)
	}
	if cs.overlapped.Load() != 1 {
		t.Fatalf("overlapped = %d, want 1", cs.overlapped.Load())
	}
	sha := shaHex(raw)
	fi, err := os.Stat(cs.path(sha))
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm()&0o200 != 0 {
		t.Fatalf("local copy of a chunk in S3 left %v (unconfirmed)", fi.Mode().Perm())
	}
	cs.mu.Lock()
	e := cs.ents[sha]
	cs.mu.Unlock()
	if e == nil || !e.confirmed {
		t.Fatalf("entry %+v: want confirmed", e)
	}
	if got, err := cs.GetRaw(sha); err != nil || string(got) != string(raw) {
		t.Fatalf("read back: %v", err)
	}

	// 2. S3 down: the local copy is done, the PUT waits for the upload
	cs.syncDir = nil
	f.down.Store(true)
	raw2 := randChunk(128 << 10)
	ch = put(raw2)
	waitFor(t, "local copy", func() bool { return cs.Has(shaHex(raw2)) })
	select {
	case err := <-ch:
		t.Fatalf("PUT answered (%v) before S3 held the chunk", err)
	case <-time.After(300 * time.Millisecond):
	}
	f.down.Store(false)
	if err := <-ch; err != nil {
		t.Fatal(err)
	}

	// 3. the local copy fails: the PUT fails, even though the upload landed
	cs.syncDir = func(d *os.File) error { return errors.New("injected dir fsync failure") }
	raw3 := randChunk(64 << 10)
	if err := <-put(raw3); err == nil {
		t.Fatal("PUT acked a chunk whose local copy failed")
	}
}
