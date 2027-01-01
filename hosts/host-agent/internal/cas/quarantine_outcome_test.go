package cas

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
)

// A chunk fetch that fails must say what the quarantine said, not only what the
// live key said. Before, the trash read was one unretried GET whose error was
// dropped, so every alert read "The specified key does not exist" for the live
// key whether the quarantined copy was gone, corrupt, or briefly unreadable.

var errNoSuchKey = minio.ErrorResponse{StatusCode: http.StatusNotFound, Code: "NoSuchKey", Message: "The specified key does not exist."}

type quarantineCase struct {
	raw      []byte
	sha      string
	liveKey  string
	trashKey string
	m        *Materializer
	trash    int
}

func newQuarantineCase(t *testing.T, trash func(n int) ([]byte, error)) *quarantineCase {
	t.Helper()
	withChunkCache(t, t.TempDir())
	raw := bytes.Repeat([]byte("quarantine outcome"), 900)
	c := &quarantineCase{raw: raw, sha: testChunk(raw)}
	c.liveKey = ChunkKey("p", c.sha)
	c.trashKey = TrashChunkKey("p", c.sha)
	c.m = newL2TestMaterializer(&fakeEncodedChunkCache{getErr: ErrEncodedChunkCacheMiss}, 20*time.Millisecond)
	c.m.getChunkBlob = func(_ context.Context, _, key string) ([]byte, error) {
		switch key {
		case c.liveKey:
			return nil, errNoSuchKey
		case c.trashKey:
			c.trash++
			return trash(c.trash)
		}
		t.Fatalf("unexpected key %q", key)
		return nil, nil
	}
	return c
}

func (c *quarantineCase) fetch() ([]byte, ChunkSource, error) {
	return c.m.fetchChunk(context.Background(), "b", c.sha, len(c.raw), "p")
}

func TestQuarantineOutcome_NotThereEither(t *testing.T) {
	c := newQuarantineCase(t, func(int) ([]byte, error) { return nil, errNoSuchKey })
	_, _, err := c.fetch()
	if err == nil {
		t.Fatal("fetch succeeded with neither copy present")
	}
	msg := err.Error()
	if !strings.Contains(msg, "key="+c.liveKey) || !strings.Contains(msg, "does not exist") {
		t.Fatalf("the live key's error is gone from %q", msg)
	}
	if !strings.Contains(msg, "quarantine (key="+c.trashKey+"): not there either") {
		t.Fatalf("error does not say the quarantine was empty: %q", msg)
	}
	var er minio.ErrorResponse
	if !errors.As(err, &er) || er.Code != "NoSuchKey" {
		t.Fatalf("the live read's error is no longer wrapped: %v", err)
	}
	if c.trash != chunkFetchTries {
		t.Fatalf("trash reads = %d, want %d (the live read's rounds)", c.trash, chunkFetchTries)
	}
}

func TestQuarantineOutcome_ReadFailedSaysWhy(t *testing.T) {
	c := newQuarantineCase(t, func(int) ([]byte, error) { return nil, errors.New("tls: bad record MAC") })
	_, _, err := c.fetch()
	if err == nil {
		t.Fatal("fetch succeeded with an unreadable quarantine")
	}
	want := "quarantine (key=" + c.trashKey + "): read failed after 3 attempt(s): tls: bad record MAC"
	if !strings.Contains(err.Error(), want) {
		t.Fatalf("error %q does not contain %q", err, want)
	}
}

func TestQuarantineOutcome_CorruptSaysSo(t *testing.T) {
	c := newQuarantineCase(t, func(int) ([]byte, error) { return encodeChunk([]byte("other bytes")), nil })
	_, _, err := c.fetch()
	if err == nil {
		t.Fatal("fetch succeeded on a corrupt quarantined copy")
	}
	if !strings.Contains(err.Error(), "quarantine (key="+c.trashKey+"): found but failed verification") {
		t.Fatalf("error does not say the quarantined copy was corrupt: %q", err)
	}
}

func TestQuarantineOutcome_TransientTrashReadIsRetriedAndServed(t *testing.T) {
	var c *quarantineCase
	c = newQuarantineCase(t, func(n int) ([]byte, error) {
		if n == 1 {
			return nil, errors.New("connection reset by peer")
		}
		return encodeChunk(c.raw), nil
	})
	data, source, err := c.fetch()
	if err != nil {
		t.Fatalf("one failed trash read lost a chunk the quarantine holds: %v", err)
	}
	if source != ChunkSourceTrash || !bytes.Equal(data, c.raw) {
		t.Fatalf("source=%v, want the verified quarantine bytes", source)
	}
	if c.trash != 2 {
		t.Fatalf("trash reads = %d, want 2", c.trash)
	}
}
