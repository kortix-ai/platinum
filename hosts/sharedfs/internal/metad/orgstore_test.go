package metad

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"math/rand"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

const testVolRoot = "r/vol"

// orgPut stores b through the chunk HTTP of org's store and waits for it.
func (e *tenv) orgPut(org string, b []byte) string {
	e.t.Helper()
	req, _ := http.NewRequest(http.MethodPut, "http://"+e.http+"/chunk/"+shaHex(b)+"?o="+org, bytes.NewReader(b))
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		e.t.Fatalf("put chunk: %v %v", err, resp)
	}
	resp.Body.Close()
	cs, _ := e.s.orgs.For(org)
	waitFor(e.t, "upload", func() bool { return cs.pending.Load() == 0 })
	return shaHex(b)
}

func (e *tenv) orgGet(org, sha string) []byte {
	e.t.Helper()
	resp, err := http.Get("http://" + e.http + "/chunk/" + sha + "?o=" + org)
	if err != nil || resp.StatusCode != 200 {
		e.t.Fatalf("get chunk: %v %v", err, resp)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	raw, err := dedupe.Verify(sha, b)
	if err != nil {
		e.t.Fatal(err)
	}
	return raw
}

// A volume's chunks go to its org's store of the block volumes, in the
// block volumes' layout: <vol-root>/<org>/packs and /recipes, nothing under
// metad's own prefix. Two orgs' stores are apart.
func TestOrgStoreLayout(t *testing.T) {
	e, f := s3Env(t, testVolRoot)
	a, b := randChunk(1<<20), randChunk(300<<10)
	e.orgPut("org_a", a)
	e.orgPut("org_b", b)
	if f.countUnder("r/vol/org_a/packs/") == 0 || f.countUnder("r/vol/org_a/recipes/") != 1 || f.countUnder("r/vol/org_b/recipes/") != 1 {
		t.Fatalf("org stores: a packs %d recipes %d, b recipes %d", f.countUnder("r/vol/org_a/packs/"), f.countUnder("r/vol/org_a/recipes/"), f.countUnder("r/vol/org_b/recipes/"))
	}
	if n := f.countUnder("t/"); n != 0 {
		t.Fatalf("%d objects under metad's own prefix", n)
	}
	// the recipe object is the block volumes' encoding of a recipe
	f.mu.Lock()
	blob := f.objs["/bkt/r/vol/org_a/recipes/"+shaHex(a)[:2]+"/"+shaHex(a)]
	f.mu.Unlock()
	raw, err := volfmt.Decode(blob)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := volfmt.DecodeRecipe(raw); err != nil {
		t.Fatalf("recipe object: %v", err)
	}
	e.s.orgs.DropCache(true)
	if !bytes.Equal(e.orgGet("org_a", shaHex(a)), a) || !bytes.Equal(e.orgGet("org_b", shaHex(b)), b) {
		t.Fatal("cold read back differs")
	}
	if _, err := e.s.orgs.For("../x"); err == nil {
		t.Fatal("a bad org name opened a store")
	}
}

// A chunk a block volume of the org stored (recipe and pack written by the
// block writer's encoding) reads through a shared volume of the same org,
// and a shared volume that writes the same bytes stores no new piece: one
// format, one store, one dedup namespace.
func TestOrgStoreSharesBlockWritersChunks(t *testing.T) {
	e, f := s3Env(t, testVolRoot)
	// The same bytes every time: where a chunk is cut, and so how much an
	// edit stores again, depends on them.
	same := rand.New(rand.NewSource(1))
	block := make([]byte, 1<<20)
	same.Read(block)
	sha := volfmt.Sum(block)
	// the block writer: FastCDC along the data, one pack, the block's recipe
	pb := volfmt.NewPackBuilder()
	cuts := volfmt.NewChunker(volfmt.FileCDC).Split(block)
	off := 0
	for _, n := range cuts {
		pb.Add(volfmt.Sum(block[off:off+n]), block[off:off+n])
		off += n
	}
	body, psha, refs := pb.Finish()
	rec := &volfmt.Recipe{}
	off = 0
	for i, n := range cuts {
		rec.Chunks = append(rec.Chunks, refs[i])
		rec.Spans = append(rec.Spans, volfmt.RecipeSpan{Off: uint32(off), Len: uint32(n), Chunk: uint32(i)})
		off += n
	}
	s3 := *e.s.chunks.s3
	s3.Prefix = testVolRoot + "/org_a/"
	if _, err := s3.putObject(s3.objKey(kPacks, psha.String()), body, "", false); err != nil {
		t.Fatal(err)
	}
	blob := volfmt.Encode(volfmt.EncodeRecipe(rec))
	if _, err := s3.putObject(s3.objKey(kRecipes, sha.String()), blob, "", false); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(e.orgGet("org_a", sha.String()), block) {
		t.Fatal("block-written chunk read back differs")
	}
	// the same bytes in a new file: an edit of them shares every piece
	// but the edited one
	edit := append([]byte(nil), block...)
	same.Read(edit[600<<10:][:2048])
	packs := f.countUnder("r/vol/org_a/packs/")
	cs, _ := e.s.orgs.For("org_a")
	before := cs.newPieceBytes.Load()
	e.orgPut("org_a", edit)
	if d := cs.newPieceBytes.Load() - before; d == 0 || d > 300<<10 {
		t.Fatalf("an edit of a block-written chunk stored %d new bytes", d)
	}
	if f.countUnder("r/vol/org_a/packs/") != packs+1 {
		t.Fatal("the edit's new pieces are not in one new pack")
	}
	e.s.orgs.DropCache(true)
	if !bytes.Equal(e.orgGet("org_a", shaHex(edit)), edit) {
		t.Fatal("edit read back differs")
	}
}

// A chunk an org store does not hold is read from the base store (the old
// 1 MiB loose layout under metad's prefix) and stored in format 2 under the
// org: a volume moves to its org's store as it is read.
func TestOrgStoreRehomesBaseChunks(t *testing.T) {
	e, f := s3Env(t, testVolRoot)
	b := randChunk(700 << 10)
	sha := shaHex(b)
	if _, err := e.s.chunks.s3.putObject(e.s.chunks.s3.objKey(kLoose, sha), b, "", true); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(e.orgGet("org_a", sha), b) {
		t.Fatal("base chunk read through the org store differs")
	}
	cs, _ := e.s.orgs.For("org_a")
	waitFor(t, "rehome", func() bool { return f.countUnder("r/vol/org_a/recipes/") == 1 && cs.pending.Load() == 0 })
	if cs.legacyReads.Load() != 1 {
		t.Fatalf("legacy reads %d", cs.legacyReads.Load())
	}
	// gone from the base store, it still reads, from the org's
	f.mu.Lock()
	delete(f.objs, "/bkt/t/chunks/"+sha[:2]+"/"+sha)
	f.mu.Unlock()
	e.s.orgs.DropCache(true)
	if !bytes.Equal(e.orgGet("org_a", sha), b) {
		t.Fatal("rehomed chunk read back differs")
	}
}

// Reusing a piece of a pack older than the refresh age claims the pack
// (its LastModified moves to now), as a block writer's dedupe hit does; a
// pack the sweep moved to trash is put back before it is named.
func TestOrgStoreClaimsReusedPacks(t *testing.T) {
	e, f := s3Env(t, testVolRoot)
	a := randChunk(1 << 20)
	e.orgPut("org_a", a)
	cs, _ := e.s.orgs.For("org_a")
	cs.known = knownSet{} // a fresh metad: nothing claimed by this process
	f.age(30 * time.Hour)
	edit := append([]byte(nil), a...)
	copy(edit[100<<10:], randChunk(4096))
	e.orgPut("org_a", edit)
	if cs.refreshes.Load() == 0 {
		t.Fatal("an old pack reused without a claim")
	}
	f.mu.Lock()
	for k, at := range f.mtime {
		if strings.HasPrefix(k, "/bkt/r/vol/org_a/packs/") && time.Since(at) > time.Hour {
			f.mu.Unlock()
			t.Fatalf("pack %s still %v old after its pieces were reused", k, time.Since(at).Round(time.Hour))
		}
	}
	// the sweep takes every pack to trash
	for k, v := range f.objs {
		if rest, ok := strings.CutPrefix(k, "/bkt/r/vol/org_a/packs/"); ok {
			f.objs["/bkt/r/vol/org_a/trash/packs/"+rest[3:]] = v
			delete(f.objs, k)
		}
	}
	f.mu.Unlock()
	cs.known = knownSet{}
	edit2 := append([]byte(nil), a...)
	copy(edit2[900<<10:], randChunk(4096))
	e.orgPut("org_a", edit2)
	if cs.restored.Load() == 0 {
		t.Fatal("a trashed pack was named without being put back")
	}
	e.s.orgs.DropCache(true)
	if !bytes.Equal(e.orgGet("org_a", shaHex(edit2)), edit2) {
		t.Fatal("read back differs")
	}
}

// A volume's org is recorded by its first hello that names one; a hello
// naming another org is refused; a hello naming none is told it (HelloOK);
// the control plane's metering can record it first.
func TestVolumeOrgRecorded(t *testing.T) {
	e, _ := s3Env(t, testVolRoot)
	hello := func(vol, org string) (wire2.HelloOK, string) {
		nc, err := net.Dial("tcp", e.ops)
		if err != nil {
			t.Fatal(err)
		}
		defer nc.Close()
		wire.WriteFrame(nc, wire2.FHello, wire2.Hello{Volume: vol, Org: org, ClientID: "c-" + org, Epoch: "e", Create: true})
		typ, js, _, err := wire.ReadFrame(bufio.NewReader(nc))
		if err != nil {
			t.Fatal(err)
		}
		var ok wire2.HelloOK
		if typ != wire2.FHelloOK {
			return ok, string(js)
		}
		json.Unmarshal(js, &ok)
		return ok, ""
	}
	if _, er := hello("v1", "org_a"); er != "" {
		t.Fatal(er)
	}
	if ok, er := hello("v1", ""); er != "" || ok.Org != "org_a" {
		t.Fatalf("hello without org: %q %q", ok.Org, er)
	}
	if _, er := hello("v1", "org_b"); !strings.Contains(er, "another org") {
		t.Fatalf("hello naming another org: %q", er)
	}
	if err := e.s.SetVolOrg("v2", "org_c"); err != nil {
		t.Fatal(err)
	}
	if ok, er := hello("v2", ""); er != "" || ok.Org != "org_c" {
		t.Fatalf("org recorded before the volume's first hello: %q %q", ok.Org, er)
	}
	if err := e.s.SetVolOrg("v2", "org_a"); err == nil {
		t.Fatal("an org recorded twice")
	}
}

// GET /vol/{vol}/reach lists every chunk the volume names, then "end".
func TestReachRoute(t *testing.T) {
	e, _ := s3Env(t, testVolRoot)
	c := e.dial("v", "A", false, "")
	a, b := randChunk(1<<20), randChunk(200<<10)
	e.orgPut("", a)
	e.orgPut("", b)
	fi := c.ok(create(root, "f")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: fi, Size: int64(1<<20 + len(b)), Chunks: []string{shaHex(a), shaHex(b)}})
	resp, err := http.Get("http://" + e.http + "/vol/v/reach")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("reach: %v %v", err, resp)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	lines := strings.Split(strings.TrimSpace(string(body)), "\n")
	got := map[string]bool{}
	for _, l := range lines {
		got[l] = true
	}
	if !got[shaHex(a)] || !got[shaHex(b)] || lines[len(lines)-1] != "end" {
		t.Fatalf("reach: %q", lines)
	}
	if r, _ := http.Get("http://" + e.http + "/vol/nope/reach"); r == nil || r.StatusCode != 404 {
		t.Fatalf("reach of a missing volume: %v", r)
	}
}

// A file made of pieces a block volume stored (FastCDC along the whole
// file, across the shared volumes' 1 MiB chunk boundaries, with a zero run
// no piece covers) becomes a shared file by its recipes alone: no pack is
// written, and every chunk reads back.
func TestAdoptBlockPieces(t *testing.T) {
	e, f := s3Env(t, testVolRoot)
	file := append(randChunk(1<<20+300<<10), make([]byte, 200<<10)...)
	file = append(file, randChunk(700<<10)...) // 2.2 MiB: chunks of 1, 1, 0.2 MiB
	pb := volfmt.NewPackBuilder()
	var req AdoptReq
	req.Size = int64(len(file))
	off := 0
	for _, n := range volfmt.NewChunker(volfmt.FileCDC).Split(file) {
		piece := file[off : off+n]
		if !allZero(piece) {
			pb.Add(volfmt.Sum(piece), piece)
			req.Spans = append(req.Spans, AdoptSpan{Off: uint64(off), Len: uint32(n), Ref: len(req.Spans)})
		}
		off += n
	}
	body, psha, refs := pb.Finish()
	for _, r := range refs {
		req.Refs = append(req.Refs, AdoptRef{Sha: r.Sha.String(), Pack: r.Pack.String(), Off: r.Off, Stored: r.Stored, FrameRaw: r.FrameRaw, At: r.At, Raw: r.Raw})
	}
	s3 := *e.s.chunks.s3
	s3.Prefix = testVolRoot + "/org_a/"
	if _, err := s3.putObject(s3.objKey(kPacks, psha.String()), body, "", false); err != nil {
		t.Fatal(err)
	}
	if err := e.s.SetVolOrg("v", "org_a"); err != nil {
		t.Fatal(err)
	}
	c := e.dial("v", "A", false, "")
	js, _ := json.Marshal(req)
	resp, err := http.Post("http://"+e.http+"/vol/v/adopt", "application/json", bytes.NewReader(js))
	if err != nil || resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("adopt: %v %v %s", err, resp, b)
	}
	var out struct{ Chunks []string }
	json.NewDecoder(resp.Body).Decode(&out)
	resp.Body.Close()
	if len(out.Chunks) != 3 {
		t.Fatalf("%d chunks", len(out.Chunks))
	}
	if n := f.countUnder("r/vol/org_a/packs/"); n != 1 {
		t.Fatalf("%d packs after adopt: file bytes stored again", n)
	}
	if n := f.countUnder("r/vol/org_a/recipes/"); n != 3 {
		t.Fatalf("%d recipes", n)
	}
	fi := c.ok(create(root, "f")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: fi, Size: req.Size, Chunks: out.Chunks})
	e.s.orgs.DropCache(true)
	var got []byte
	for _, sha := range out.Chunks {
		got = append(got, e.orgGet("org_a", sha)...)
	}
	if !bytes.Equal(got, file) {
		t.Fatal("adopted file reads back different bytes")
	}
	// a span past the file, or a piece gone from the store, is refused
	req.Spans[0].Len = 1 << 30
	js, _ = json.Marshal(req)
	if r, _ := http.Post("http://"+e.http+"/vol/v/adopt", "application/json", bytes.NewReader(js)); r == nil || r.StatusCode != 400 {
		t.Fatalf("bad span: %v", r)
	}
}

// A credential naming the volume's org (the control plane signs it in)
// sets the org whatever the client says, and a client naming another org
// than its credential is refused.
func TestVolumeOrgFromCredential(t *testing.T) {
	f, url := newFakeS3(t)
	_ = f
	e := newEnv(t, func(c *Config) {
		c.S3Endpoint, c.S3Region, c.S3Bucket, c.S3Prefix = url, "fr-par", "bkt", "t/"
		c.S3Access, c.S3Secret = "AK", "SK"
		c.VolRoot = testVolRoot
		c.AccessSecret = testSecret
	})
	cred := func(org string) string {
		now := time.Now()
		return testKeys.Sign(access.Claims{Host: "h1", Vol: "v", Mode: access.RW, Iat: now.Unix(), Exp: now.Add(time.Minute).Unix(), Nonce: "0011223344556677", Org: org})
	}
	hello := func(org, cr string) (wire2.HelloOK, string) {
		nc, err := net.Dial("tcp", e.ops)
		if err != nil {
			t.Fatal(err)
		}
		defer nc.Close()
		wire.WriteFrame(nc, wire2.FHello, wire2.Hello{Volume: "v", Org: org, ClientID: "h1/v", Epoch: "e", Create: true, Cred: cr})
		typ, js, _, err := wire.ReadFrame(bufio.NewReader(nc))
		if err != nil {
			t.Fatal(err)
		}
		var ok wire2.HelloOK
		if typ != wire2.FHelloOK {
			return ok, string(js)
		}
		json.Unmarshal(js, &ok)
		return ok, ""
	}
	if _, er := hello("org_x", cred("org_c")); !strings.Contains(er, "another org") {
		t.Fatalf("a hello naming another org than its credential: %q", er)
	}
	if ok, er := hello("", cred("org_c")); er != "" || ok.Org != "org_c" {
		t.Fatalf("credential org: %q %q", ok.Org, er)
	}
	if _, er := hello("org_x", ""); !strings.Contains(er, "another org") {
		t.Fatalf("an uncredentialed hello moved the org: %q", er)
	}
}
