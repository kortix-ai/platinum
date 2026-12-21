package metad

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// blockVolumeFile stores file as a block volume's writer would in org_a's
// store: each full 1 MiB block cut into pieces, packed, and its recipe kept
// under the block's sha; the short tail only as pieces (it lies in an image
// block with other bytes). It returns the adopt request the gateway's pieces
// read answers for the file, with the whole-block names, and the block shas.
func blockVolumeFile(t *testing.T, e *tenv, file []byte) (AdoptReq, []string) {
	t.Helper()
	s3 := *e.s.chunks.s3
	s3.Prefix = testVolRoot + "/org_a/"
	req := AdoptReq{Size: int64(len(file))}
	var blocks []string
	type blk struct {
		sha  string
		cuts []int
		at   int // first piece index
	}
	var recs []blk
	var refs []volfmt.ChunkRef
	// one pack per block: a block's writer packs its own pieces
	for off := 0; off < len(file); off += volfmt.BlockSize {
		end := min(off+volfmt.BlockSize, len(file))
		b := blk{at: len(req.Spans)}
		b.cuts = volfmt.NewChunker(volfmt.FileCDC).Split(file[off:end])
		pb := volfmt.NewPackBuilder()
		p := off
		for _, n := range b.cuts {
			pb.Add(volfmt.Sum(file[p:p+n]), file[p:p+n])
			req.Spans = append(req.Spans, AdoptSpan{Off: uint64(p), Len: uint32(n), Ref: len(req.Spans)})
			p += n
		}
		body, psha, prefs := pb.Finish()
		if _, err := s3.putObject(s3.objKey(kPacks, psha.String()), body, "", false); err != nil {
			t.Fatal(err)
		}
		refs = append(refs, prefs...)
		if end-off == volfmt.BlockSize {
			b.sha = shaHex(file[off:end])
		}
		recs = append(recs, b)
		blocks = append(blocks, b.sha)
	}
	for _, r := range refs {
		req.Refs = append(req.Refs, AdoptRef{Sha: r.Sha.String(), Pack: r.Pack.String(), Off: r.Off, Stored: r.Stored, FrameRaw: r.FrameRaw, At: r.At, Raw: r.Raw})
	}
	for _, b := range recs {
		if b.sha == "" {
			continue
		}
		rec := &volfmt.Recipe{}
		off := 0
		for i, n := range b.cuts {
			rec.Chunks = append(rec.Chunks, refs[b.at+i])
			rec.Spans = append(rec.Spans, volfmt.RecipeSpan{Off: uint32(off), Len: uint32(n), Chunk: uint32(i)})
			off += n
		}
		if _, err := s3.putObject(s3.objKey(kRecipes, b.sha), volfmt.Encode(volfmt.EncodeRecipe(rec)), "", false); err != nil {
			t.Fatal(err)
		}
	}
	return req, blocks
}

func postAdopt(t *testing.T, e *tenv, vol string, req AdoptReq) []string {
	t.Helper()
	js, _ := json.Marshal(req)
	resp, err := http.Post("http://"+e.http+"/vol/"+vol+"/adopt", "application/json", bytes.NewReader(js))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("adopt: %d %s", resp.StatusCode, b)
	}
	var out struct{ Chunks []string }
	json.NewDecoder(resp.Body).Decode(&out)
	return out.Chunks
}

// A full chunk the request names by its image block is claimed, not read:
// adopting a 4.1 MiB file whose four full chunks are blocks fetches only the
// tail's pieces, and the file reads back the same. Without the names every
// chunk is assembled from its pieces (the whole file is read).
func TestAdoptNamesWholeBlocksWithoutReadingThem(t *testing.T) {
	e, f := s3Env(t, testVolRoot)
	file := randChunk(4<<20 + 100<<10)
	req, blocks := blockVolumeFile(t, e, file)
	if err := e.s.SetVolOrg("v", "org_a"); err != nil {
		t.Fatal(err)
	}
	if err := e.s.SetVolOrg("w", "org_a"); err != nil {
		t.Fatal(err)
	}
	e.dial("v", "A", false, "")
	e.dial("w", "A", false, "")
	recipesBefore := f.countUnder(testVolRoot + "/org_a/recipes/")
	packsBefore := f.countUnder(testVolRoot + "/org_a/packs/")

	named := req
	named.Blocks = blocks
	g0, b0 := f.packGets.Load(), f.packGetBytes.Load()
	chunks := postAdopt(t, e, "v", named)
	namedGets, namedBytes := f.packGets.Load()-g0, f.packGetBytes.Load()-b0
	want := []string{}
	for off := 0; off < len(file); off += 1 << 20 {
		want = append(want, shaHex(file[off:min(off+1<<20, len(file))]))
	}
	if len(chunks) != 5 {
		t.Fatalf("%d chunks", len(chunks))
	}
	for k := range want {
		if chunks[k] != want[k] {
			t.Fatalf("chunk %d named %.12s, want %.12s", k, chunks[k], want[k])
		}
	}
	// only the tail (100 KiB of pieces) was fetched
	if namedBytes > 1<<20 {
		t.Fatalf("named adopt read %d bytes of packs in %d GETs: whole blocks were read", namedBytes, namedGets)
	}
	if got := orgStoreOf(t, e, "org_a").adoptedByName.Load(); got != 4 {
		t.Fatalf("%d chunks adopted by name, want 4", got)
	}
	// no piece stored again; one recipe more (the tail's)
	if n := f.countUnder(testVolRoot + "/org_a/packs/"); n != packsBefore {
		t.Fatalf("packs %d -> %d: file bytes stored again", packsBefore, n)
	}
	if n := f.countUnder(testVolRoot + "/org_a/recipes/"); n != recipesBefore+1 {
		t.Fatalf("recipes %d -> %d, want the tail's only", recipesBefore, n)
	}

	// The same file without names: every chunk assembled.
	e.s.orgs.DropCache(true)
	g0, b0 = f.packGets.Load(), f.packGetBytes.Load()
	plain := postAdopt(t, e, "w", req)
	plainBytes := f.packGetBytes.Load() - b0
	for k := range want {
		if plain[k] != want[k] {
			t.Fatalf("unnamed chunk %d named %.12s, want %.12s", k, plain[k], want[k])
		}
	}
	if plainBytes < int64(len(file)) {
		t.Fatalf("unnamed adopt read %d bytes of packs, less than the %d-byte file", plainBytes, len(file))
	}
	t.Logf("pack bytes read: named %d (%d GETs), unnamed %d (%d GETs), file %d", namedBytes, namedGets, plainBytes, f.packGets.Load()-g0, len(file))

	e.s.orgs.DropCache(true)
	var got []byte
	for _, sha := range chunks {
		got = append(got, e.orgGet("org_a", sha)...)
	}
	if !bytes.Equal(got, file) {
		t.Fatal("the adopted file reads back different bytes")
	}
}

// A name that is not the chunk's block (another block, a block whose recipe
// is not the chunk's spans, a block with no recipe, a malformed name) never
// names the chunk: it is assembled as without one, or the request refused.
func TestAdoptWrongBlockNameIsAssembled(t *testing.T) {
	e, _ := s3Env(t, testVolRoot)
	file := randChunk(3 << 20)
	req, blocks := blockVolumeFile(t, e, file)
	if err := e.s.SetVolOrg("v", "org_a"); err != nil {
		t.Fatal(err)
	}
	e.dial("v", "A", false, "")
	// chunk 0 named as block 1, chunk 1 as a block nothing stores, chunk 2 right
	req.Blocks = []string{blocks[1], shaHex([]byte("nothing")), blocks[2]}
	chunks := postAdopt(t, e, "v", req)
	for k := 0; k < 3; k++ {
		if w := shaHex(file[k<<20 : (k+1)<<20]); chunks[k] != w {
			t.Fatalf("chunk %d named %.12s, want %.12s", k, chunks[k], w)
		}
	}
	if n := orgStoreOf(t, e, "org_a").adoptedByName.Load(); n != 1 {
		t.Fatalf("%d chunks adopted by name, want 1", n)
	}
	e.s.orgs.DropCache(true)
	var got []byte
	for _, sha := range chunks {
		got = append(got, e.orgGet("org_a", sha)...)
	}
	if !bytes.Equal(got, file) {
		t.Fatal("the adopted file reads back different bytes")
	}
	// more names than chunks, or a name that is not a sha: refused
	for _, bad := range [][]string{{"", "", "", ""}, {"zz"}} {
		req.Blocks = bad
		js, _ := json.Marshal(req)
		if r, _ := http.Post("http://"+e.http+"/vol/v/adopt", "application/json", bytes.NewReader(js)); r == nil || r.StatusCode != 400 {
			t.Fatalf("names %q: %v", bad, r)
		}
	}
}

// TestAdoptMeasure (PT_ADOPT_MEASURE=<MiB>): one file of a block volume
// moved to a shared volume three ways, each in a store of its own holding
// only the block volume's objects, with the store bytes each reads and
// writes and its time (a local fake S3 with no latency: CPU, hashing and
// the store's own work, no network): the bytes PUT as the file API's put
// stores them (the drive's read of them through its gateway is not
// counted), adopt without block names, adopt with them.
func TestAdoptMeasure(t *testing.T) {
	mib, _ := strconv.Atoi(os.Getenv("PT_ADOPT_MEASURE"))
	if mib <= 0 {
		t.Skip("PT_ADOPT_MEASURE=<MiB> runs it")
	}
	file := randChunk(mib<<20 + 300<<10)
	type m struct {
		read, written int64
		ms            float64
	}
	run := func(fn func(e *tenv, req AdoptReq, blocks []string)) m {
		e, f := s3Env(t, testVolRoot)
		req, blocks := blockVolumeFile(t, e, file)
		if err := e.s.SetVolOrg("v", "org_a"); err != nil {
			t.Fatal(err)
		}
		e.dial("v", "A", false, "")
		e.s.orgs.DropCache(true)
		r0, w0 := f.packGetBytes.Load(), f.putBytes.Load()
		t0 := time.Now()
		fn(e, req, blocks)
		return m{f.packGetBytes.Load() - r0, f.putBytes.Load() - w0, float64(time.Since(t0).Microseconds()) / 1000}
	}
	put := run(func(e *tenv, _ AdoptReq, _ []string) {
		for off := 0; off < len(file); off += 1 << 20 {
			b := file[off:min(off+1<<20, len(file))]
			req, _ := http.NewRequest(http.MethodPut, "http://"+e.http+"/chunk/"+shaHex(b)+"?o=org_a", bytes.NewReader(b))
			resp, err := http.DefaultClient.Do(req)
			if err != nil || resp.StatusCode != 200 {
				t.Fatalf("put chunk: %v %v", err, resp)
			}
			resp.Body.Close()
		}
		cs := orgStoreOf(t, e, "org_a")
		waitFor(t, "upload", func() bool { return cs.pending.Load() == 0 })
	})
	plain := run(func(e *tenv, req AdoptReq, _ []string) { postAdopt(t, e, "v", req) })
	byName := run(func(e *tenv, req AdoptReq, blocks []string) {
		req.Blocks = blocks
		postAdopt(t, e, "v", req)
	})
	for _, x := range []struct {
		n string
		m m
	}{{"put (bytes copied)", put}, {"adopt", plain}, {"adopt + block names", byName}} {
		t.Logf("%-20s file %d MiB: store read %8.2f MiB, store written %8.2f MiB, %8.1f ms", x.n, len(file)>>20, float64(x.m.read)/(1<<20), float64(x.m.written)/(1<<20), x.m.ms)
	}
}

// A whole 1 MiB chunk whose recipe a block writer stored (its trailing
// zeros left out, so the recipe ends before 1 MiB) reads as the 1 MiB it
// names, not as the shorter bytes the recipe's end gives.
func TestChunkFromABlockRecipeWithoutItsTrailingZeros(t *testing.T) {
	e, _ := s3Env(t, testVolRoot)
	blk := append(randChunk(1<<20-200<<10), make([]byte, 200<<10)...)
	s3 := *e.s.chunks.s3
	s3.Prefix = testVolRoot + "/org_a/"
	pb := volfmt.NewPackBuilder()
	rec := &volfmt.Recipe{}
	off := 0
	data := blk[:1<<20-200<<10] // the zero units get no span
	for _, n := range volfmt.NewChunker(volfmt.FileCDC).Split(data) {
		pb.Add(volfmt.Sum(data[off:off+n]), data[off:off+n])
		rec.Spans = append(rec.Spans, volfmt.RecipeSpan{Off: uint32(off), Len: uint32(n), Chunk: uint32(len(rec.Spans))})
		off += n
	}
	body, psha, refs := pb.Finish()
	rec.Chunks = refs
	if recipeLen(rec) >= 1<<20 {
		t.Fatal("the recipe covers the trailing zeros")
	}
	if _, err := s3.putObject(s3.objKey(kPacks, psha.String()), body, "", false); err != nil {
		t.Fatal(err)
	}
	sha := shaHex(blk)
	if _, err := s3.putObject(s3.objKey(kRecipes, sha), volfmt.Encode(volfmt.EncodeRecipe(rec)), "", false); err != nil {
		t.Fatal(err)
	}
	if got := e.orgGet("org_a", sha); !bytes.Equal(got, blk) {
		t.Fatalf("read %d bytes, want the 1 MiB block", len(got))
	}
}

func orgStoreOf(t *testing.T, e *tenv, org string) *ChunkStore {
	t.Helper()
	s, err := e.s.orgs.For(org)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestAdoptAlignedDriveBlock(t *testing.T) {
	e, f := s3Env(t, testVolRoot)
	if err := e.s.SetVolOrg("v", "org_a"); err != nil {
		t.Fatal(err)
	}
	e.dial("v", "A", false, "")
	s := orgStoreOf(t, e, "org_a")
	raw := bytes.Repeat([]byte("abcd"), volfmt.BlockSize/4)
	sha := shaHex(raw)
	req := AdoptReq{Size: volfmt.BlockSize, Blocks: []string{sha}, Spans: []AdoptSpan{{Len: volfmt.BlockSize, Ref: -1}}}
	if _, err := s.Adopt(req); err == nil {
		t.Fatal("adopted a missing block")
	}
	encoded := volfmt.Encode(raw)
	if _, err := s.s3.putObject(s.s3.objKey(kBlocks, sha), encoded, shaHex(encoded), false); err != nil {
		t.Fatal(err)
	}
	names := postAdopt(t, e, "v", req)
	if len(names) != 1 || names[0] != sha || f.countUnder(testVolRoot+"/org_a/packs/") != 0 {
		t.Fatal("did not reuse the original block")
	}
	got, err := s.fetchS3(sha)
	if err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("cold block read failed: %v", err)
	}
	req.Spans[0].Len--
	if _, err := s.Adopt(req); err == nil {
		t.Fatal("accepted partial block as a full chunk")
	}
	req.Size = int64(req.Spans[0].Len)
	tail, err := s.Adopt(req)
	if err != nil || len(tail) != 1 || tail[0] != shaHex(raw[:req.Size]) {
		t.Fatalf("bad cropped tail: %v %v", tail, err)
	}
}
