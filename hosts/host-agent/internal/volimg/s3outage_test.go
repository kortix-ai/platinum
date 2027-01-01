package volimg

import (
	"bytes"
	"context"
	"testing"
	"time"

	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// A bucket down for ~3 s (500 on everything) is ridden out by a GET, a
// verified block GET and a PUT, each within ServerRounds rounds of at most
// ClientAttempts sends: the client's ten sends no longer supply that
// patience, so the rounds do, and a guest read does not turn into EIO.
func TestShortOutageIsRiddenOut(t *testing.T) {
	ctx := context.Background()
	raw := bytes.Repeat([]byte{5}, 4096)
	blob := Encode(raw)
	outage := func(t *testing.T) (*S3Store, *throttlingS3) {
		st, f := newThrottlingStore(t)
		if err := st.PutFile(ctx, "idx/page", []byte("page")); err != nil {
			t.Fatal(err)
		}
		if err := st.PutFile(ctx, "blk", blob); err != nil {
			t.Fatal(err)
		}
		f.puts.Store(0)
		f.gets.Store(0)
		f.outageUntil.Store(time.Now().Add(3 * time.Second).UnixNano())
		return st, f
	}
	// A hedge in the first round can add one round's sends.
	limit := int64((pts3.ServerRounds + 1) * pts3.ClientAttempts)

	t.Run("GetFile", func(t *testing.T) {
		st, f := outage(t)
		b, err := st.GetFile(ctx, "idx/page")
		if err != nil || string(b) != "page" {
			t.Fatalf("GetFile = %q, %v", b, err)
		}
		if n := f.gets.Load(); n > limit {
			t.Fatalf("GETs = %d, want at most %d", n, limit)
		}
	})
	t.Run("getVerified", func(t *testing.T) {
		st, f := outage(t)
		b, err := st.getVerified(ctx, st.key("blk"), Sum(raw))
		if err != nil || !bytes.Equal(b, raw) {
			t.Fatalf("getVerified = %d bytes, %v", len(b), err)
		}
		if n := f.gets.Load(); n > limit {
			t.Fatalf("GETs = %d, want at most %d", n, limit)
		}
	})
	// The dedup HEAD every block of a commit makes, and BlockLen's ranged
	// GET of a block's first bytes.
	t.Run("stat", func(t *testing.T) {
		st, f := outage(t)
		oi, ok, err := st.stat(ctx, st.key("blk"))
		if err != nil || !ok || oi.Size != int64(len(blob)) {
			t.Fatalf("stat through a 3 s outage = %v, %v, %v", oi.Size, ok, err)
		}
		if n := f.heads.Load(); n > limit {
			t.Fatalf("HEADs = %d, want at most %d", n, limit)
		}
	})
	t.Run("BlockLen", func(t *testing.T) {
		st, f := outage(t)
		f.outageUntil.Store(0)
		sha, _, err := st.Put(ctx, "org", raw)
		if err != nil {
			t.Fatal(err)
		}
		f.gets.Store(0)
		f.outageUntil.Store(time.Now().Add(3 * time.Second).UnixNano())
		n, ok, err := st.BlockLen(ctx, "org", sha)
		if err != nil || !ok || n != int64(len(raw)) {
			t.Fatalf("BlockLen through a 3 s outage = %d, %v, %v", n, ok, err)
		}
		if n := f.gets.Load(); n > limit {
			t.Fatalf("GETs = %d, want at most %d", n, limit)
		}
	})
	t.Run("put", func(t *testing.T) {
		st, f := outage(t)
		if err := st.PutFile(ctx, "idx/other", []byte("other")); err != nil {
			t.Fatalf("PutFile through a 3 s outage: %v", err)
		}
		// A small PUT's first round can carry two twins; a 5xx then turns
		// hedging off for the rest.
		if n, limit := f.puts.Load(), int64((pts3.ServerRounds+2)*pts3.ClientAttempts); n > limit {
			t.Fatalf("PUTs = %d, want at most %d", n, limit)
		}
	})
}
