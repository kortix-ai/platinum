package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/klauspost/compress/zstd"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// zstdCP is a control plane stand-in: it records each request's encoding and
// decoded body, and refuses a zstd one when old is set (a control plane that
// predates the encoding fails to parse it and answers 400).
type zstdCP struct {
	mu   sync.Mutex
	encs []string
	got  [][]byte
	wire []int
	old  bool
	bad  bool // a genuine bad request, whatever the encoding
}

func (c *zstdCP) handler(t *testing.T) http.HandlerFunc {
	dec, _ := zstd.NewReader(nil)
	return func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		c.mu.Lock()
		defer c.mu.Unlock()
		enc := r.Header.Get("Content-Encoding")
		c.encs = append(c.encs, enc)
		c.wire = append(c.wire, len(b))
		if c.bad {
			http.Error(w, `{"error":"volumeId: Required","code":"bad_request"}`, http.StatusBadRequest)
			return
		}
		if enc == "zstd" {
			if c.old {
				http.Error(w, `{"error":": Expected object, received null","code":"bad_request"}`, http.StatusBadRequest)
				return
			}
			var err error
			if b, err = dec.DecodeAll(b, nil); err != nil {
				t.Errorf("body is not zstd: %v", err)
			}
		}
		c.got = append(c.got, b)
		_, _ = w.Write([]byte(`{"outcome":"fast","headCommitId":"vc_x"}`))
	}
}

// aCommit is a commit request as a small save sends it: two 128 KiB map
// segments that are almost all zeros, and a little image and index.
func aCommit(zstdOK bool) vold.CommitReq {
	seg := func(n byte) []byte {
		b := make([]byte, 128<<10)
		for i := 0; i < len(b); i += 4096 {
			b[i] = n + byte(i>>12)
		}
		return b
	}
	var meta []vold.MetaObject
	for i, k := range []string{"maps", "maps", "image", "index"} {
		body := seg(byte(i))
		if k == "image" || k == "index" {
			body = []byte(`{"kind":"` + k + `","size":4294967296}`)
		}
		s := sha256.Sum256(body)
		meta = append(meta, vold.MetaObject{Kind: k, Sha: hex.EncodeToString(s[:]), Body: body})
	}
	return vold.CommitReq{VolumeID: "vol_1", CommitID: "vc_1", Meta: meta, Zstd: zstdOK}
}

func postCommit(t *testing.T, c *zstdCP, r vold.CommitReq) error {
	srv := httptest.NewServer(c.handler(t))
	defer srv.Close()
	prev := cpURL
	cpURL = srv.URL
	defer func() { cpURL = prev }()
	_, err := volCP{}.SubmitCommit(context.Background(), r)
	return err
}

func TestCommitBodyIsZstdWhenAdvertised(t *testing.T) {
	c := &zstdCP{}
	r := aCommit(true)
	if err := postCommit(t, c, r); err != nil {
		t.Fatal(err)
	}
	if len(c.encs) != 1 || c.encs[0] != "zstd" {
		t.Fatalf("encodings = %v, want one zstd request", c.encs)
	}
	var plain bytes.Buffer
	_ = json.NewEncoder(&plain).Encode(r)
	if !bytes.Equal(c.got[0], plain.Bytes()) {
		t.Fatal("the control plane decoded a body different from the plain JSON")
	}
	if c.wire[0]*20 > plain.Len() {
		t.Fatalf("wire %d B for %d B of JSON: expected at least 20x", c.wire[0], plain.Len())
	}
	t.Logf("small save: %d B plain -> %d B zstd", plain.Len(), c.wire[0])
}

func TestCommitBodyIsPlainUnlessAdvertised(t *testing.T) {
	c := &zstdCP{}
	if err := postCommit(t, c, aCommit(false)); err != nil {
		t.Fatal(err)
	}
	if len(c.encs) != 1 || c.encs[0] != "" {
		t.Fatalf("encodings = %v, want one plain request", c.encs)
	}
}

func TestSmallCommitBodyIsNotCompressed(t *testing.T) {
	c := &zstdCP{}
	if err := postCommit(t, c, vold.CommitReq{VolumeID: "vol_1", CommitID: "vc_1", Zstd: true}); err != nil {
		t.Fatal(err)
	}
	if c.encs[0] != "" {
		t.Fatalf("a tiny body went out as %q", c.encs[0])
	}
}

func TestZstdRefusedByAnOldControlPlaneIsSentPlain(t *testing.T) {
	c := &zstdCP{old: true}
	r := aCommit(true)
	if err := postCommit(t, c, r); err != nil {
		t.Fatalf("a control plane that refuses zstd must not fail the commit: %v", err)
	}
	if len(c.encs) != 2 || c.encs[0] != "zstd" || c.encs[1] != "" {
		t.Fatalf("encodings = %v, want zstd then plain", c.encs)
	}
	var plain bytes.Buffer
	_ = json.NewEncoder(&plain).Encode(r)
	if !bytes.Equal(c.got[0], plain.Bytes()) {
		t.Fatal("the plain retry differs from the original body")
	}
}

func TestAGenuineBadRequestIsNotSentAgain(t *testing.T) {
	c := &zstdCP{bad: true}
	if err := postCommit(t, c, aCommit(true)); err == nil {
		t.Fatal("a 400 for a bad request must reach the caller")
	}
	if len(c.encs) != 1 {
		t.Fatalf("a genuine 400 was sent %d times: %v", len(c.encs), c.encs)
	}
}
