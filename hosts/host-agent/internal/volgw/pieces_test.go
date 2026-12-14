package volgw

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A file of a converted (format 2) commit maps to the pieces that make it,
// every full chunk of a file the gateway wrote (1 MiB aligned) names its
// image block, and the route answers the adopt body. Before the conversion
// aligned whole blocks are named directly, including the source of the tail.
func TestPiecesOfAConvertedFile(t *testing.T) {
	r := newConvRig(t)
	whole, err := r.g.Pieces(r.ctx, r.org, r.vol, r.head, "d/big1")
	r.must(err)
	if len(whole.Spans) != 6 || whole.Spans[0].Ref != -1 || whole.Spans[5].Len != 4321 {
		t.Fatalf("unexpected whole-block spans: %+v", whole.Spans)
	}
	res, err := r.g.Convert(r.ctx, r.req())
	r.must(err)
	if !res.AllVerified {
		t.Fatalf("not verified: %+v", res)
	}
	want := benchBytes(500, 5<<20+4321)
	p, err := r.g.Pieces(r.ctx, r.org, r.vol, r.head, "d/big1")
	r.must(err)
	if p.Size != int64(len(want)) || len(p.Blocks) != 6 {
		t.Fatalf("size %d, %d chunks", p.Size, len(p.Blocks))
	}
	for k := 0; k < 5; k++ {
		if p.Blocks[k] != volimg.Sum(want[k<<20:(k+1)<<20]).String() {
			t.Fatalf("chunk %d named %q, not the block of its bytes", k, p.Blocks[k])
		}
	}
	if p.Blocks[5] != "" {
		t.Fatalf("the short tail named block %s", p.Blocks[5])
	}
	// The pieces make the file.
	refs := make([]volimg.ChunkRef, len(p.Refs))
	for i, x := range p.Refs {
		sha, _ := volimg.ParseSHA(x.Sha)
		pack, _ := volimg.ParseSHA(x.Pack)
		refs[i] = volimg.ChunkRef{Sha: sha, Pack: pack, Off: x.Off, Stored: x.Stored, FrameRaw: x.FrameRaw, At: x.At, Raw: x.Raw}
	}
	pieces, err := r.st.ReadChunks(r.ctx, r.org, refs)
	r.must(err)
	got := make([]byte, p.Size)
	for _, s := range p.Spans {
		copy(got[s.Off:], pieces[s.Ref][s.RefOff:s.RefOff+s.Len])
	}
	if !bytes.Equal(got, want) {
		t.Fatal("the pieces do not make the file")
	}
	// Over HTTP: the adopt body, and 404 for a path that is not there.
	pub, priv, err := ed25519.GenerateKey(nil)
	r.must(err)
	r.must(r.g.SetGrantKeys(map[string][]byte{"k1": pub}, "host-1"))
	grant := grantFor(t, priv, r.org, r.vol, "read")
	srv := httptest.NewServer(r.g.Handler())
	defer srv.Close()
	q := url.Values{"org": {r.org}, "volume": {r.vol}, "commit": {r.head.CommitID}, "image": {r.head.ImageSha}, "index": {r.head.IndexSha}}
	get := func(p string) *http.Response {
		req, _ := http.NewRequest("GET", srv.URL+"/v1/vol-gw/pieces?"+q.Encode()+"&path="+url.QueryEscape(p), nil)
		req.Header.Set("X-Pt-Vol-Grant", grant)
		resp, err := srv.Client().Do(req)
		r.must(err)
		return resp
	}
	resp := get("/d/big1")
	var body struct {
		Size   int64             `json:"size"`
		Refs   []json.RawMessage `json:"refs"`
		Spans  []json.RawMessage `json:"spans"`
		Blocks []string          `json:"blocks"`
	}
	r.must(json.NewDecoder(resp.Body).Decode(&body))
	resp.Body.Close()
	if resp.StatusCode != 200 || body.Size != p.Size || len(body.Spans) != len(p.Spans) || len(body.Blocks) != 6 {
		t.Fatalf("GET pieces: %d %+v", resp.StatusCode, body.Size)
	}
	resp = get("/d/nope")
	resp.Body.Close()
	if resp.StatusCode != 404 {
		t.Fatalf("GET pieces of a missing path: %d", resp.StatusCode)
	}
}

func isCode(err error, code string) bool {
	var e *Error
	return errors.As(err, &e) && e.Code == code
}
