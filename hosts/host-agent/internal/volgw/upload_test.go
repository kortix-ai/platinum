package volgw

import (
	"bytes"
	"compress/flate"
	"context"
	"errors"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func planFor(files ...UploadFile) PlanReq {
	return PlanReq{Org: "org", Volume: "vol", Overwrite: true, Files: files,
		Base: volimg.CommitRef{CommitID: "vc_base", SizeBytes: 1 << 30}}
}

func codeOf(err error) string {
	var ae *Error
	if errors.As(err, &ae) {
		return ae.Code
	}
	return ""
}

// A plan names chunks by sha, and a sha names bytes, not a length: a dedup
// hit must be a stored block of exactly the planned length, or the commit
// would publish a short object as a full image block.
func TestUploadPlanChecksStoredLength(t *testing.T) {
	st := volimg.NewMemStore()
	g, err := New(Config{Store: st})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	tail := []byte("a short upload tail")
	tailSha, _, _ := st.Put(ctx, "org", tail)
	full := bytes.Repeat([]byte{9}, volimg.BlockSize)
	fullSha, _, _ := st.Put(ctx, "org", full)
	absent := volimg.Sum([]byte("absent")).String()
	cases := []struct {
		name    string
		file    UploadFile
		code    string
		missing int
	}{
		{"short object planned as a full block", UploadFile{Path: "/a", Size: volimg.BlockSize, Blocks: []string{tailSha}}, "bad_request", 0},
		{"full block planned as a tail", UploadFile{Path: "/a", Size: 10, Blocks: []string{fullSha}}, "bad_request", 0},
		{"matching full block", UploadFile{Path: "/a", Size: volimg.BlockSize, Blocks: []string{fullSha}}, "", 0},
		{"matching tail", UploadFile{Path: "/a", Size: int64(len(tail)), Blocks: []string{tailSha}}, "", 0},
		{"absent block", UploadFile{Path: "/a", Size: 5, Blocks: []string{absent}}, "", 1},
		{"larger than the volume", UploadFile{Path: "/a", Size: 2 << 30, Blocks: make2048(fullSha)}, "quota_exceeded", 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			resp, err := g.UploadPlan(ctx, planFor(c.file))
			if got := codeOf(err); got != c.code || (c.code == "" && err != nil) {
				t.Fatalf("err = %v (code %q), want code %q", err, got, c.code)
			}
			if err == nil {
				if len(resp.Missing) != c.missing {
					t.Fatalf("missing = %v", resp.Missing)
				}
				g.uploads.remove(resp.UploadID)
			}
		})
	}
}

func make2048(sha string) []string {
	out := make([]string, 2048)
	for i := range out {
		out[i] = sha
	}
	return out
}

// Live plans are held in memory: they are capped per org and per gateway,
// and past a cap a plan is refused with a retryable error, not kept.
func TestUploadPlansAreBounded(t *testing.T) {
	st := volimg.NewMemStore()
	g, err := New(Config{Store: st})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	f := UploadFile{Path: "/a", Size: 1, Blocks: []string{volimg.Sum([]byte("x")).String()}}
	for i := 0; i < maxUploadsPerOrg; i++ {
		if _, err := g.UploadPlan(ctx, planFor(f)); err != nil {
			t.Fatalf("plan %d: %v", i, err)
		}
	}
	_, err = g.UploadPlan(ctx, planFor(f))
	var ae *Error
	if !errors.As(err, &ae) || ae.Code != "rate_limited" || ae.Extra["retryable"] != true {
		t.Fatalf("plan over the org cap: %v", err)
	}
	g.uploads = newUploadTable("")
	// Every org holds one plan: the gateway is full and fairly shared, so
	// a new org waits (retryable) instead of taking anyone's.
	for i := 0; i < maxUploadsTotal; i++ {
		p := planFor(f)
		p.Org = orgName(i)
		if _, err := g.UploadPlan(ctx, p); err != nil {
			t.Fatalf("org plan %d: %v", i, err)
		}
	}
	p := planFor(f)
	p.Org = "another"
	if _, err := g.UploadPlan(ctx, p); !errors.As(err, &ae) || ae.Code != "unavailable" || ae.Extra["retryable"] != true {
		t.Fatalf("plan over a fairly shared gateway cap: %v", err)
	}
}

// A few orgs holding every slot cannot keep another org out: its plan takes
// the room of the least recently used plan of the org holding the most.
func TestUploadSlotsAreShared(t *testing.T) {
	g, err := New(Config{Store: volimg.NewMemStore()})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	f := UploadFile{Path: "/a", Size: 1, Blocks: []string{volimg.Sum([]byte("x")).String()}}
	var first string
	for i := 0; len(g.uploads.m) < maxUploadsTotal; i++ {
		p := planFor(f)
		p.Org = orgName(i / maxUploadsPerOrg)
		resp, err := g.UploadPlan(ctx, p)
		if err != nil {
			t.Fatalf("plan %d: %v", i, err)
		}
		if i == 0 {
			first = resp.UploadID
		}
	}
	for i := 0; i < 3; i++ {
		p := planFor(f)
		p.Org = "newcomer" + orgName(i)
		if _, err := g.UploadPlan(ctx, p); err != nil {
			t.Fatalf("newcomer %d refused at a gateway held by %d orgs: %v", i, maxUploadsTotal/maxUploadsPerOrg, err)
		}
	}
	if _, err := g.uploads.get(first, orgName(0), "vol"); codeOf(err) != "not_found" {
		t.Fatalf("the least recently used plan of the heaviest org was kept: %v", err)
	}
	// The org that gave a plan up cannot take it back from an org holding
	// no more than it would.
	p := planFor(f)
	p.Org = orgName(0)
	if _, err := g.UploadPlan(ctx, p); codeOf(err) != "unavailable" {
		t.Fatalf("re-plan over an even share: %v", err)
	}
}

// However often a plan is touched, it ends at its lifetime.
func TestUploadLifetimeIsBounded(t *testing.T) {
	tb := newUploadTable("")
	st := &uploadState{id: "vu_1", org: "org", vol: "vol", expires: time.Now().Add(uploadTTL)}
	if err := tb.add(st); err != nil {
		t.Fatal(err)
	}
	st.deadline = time.Now().Add(time.Minute)
	u, err := tb.get("vu_1", "org", "vol")
	if err != nil || u.expires.After(st.deadline) {
		t.Fatalf("touch moved expiry past the lifetime: %v %v", u, err)
	}
}

func orgName(i int) string { return "org" + string(rune('a'+i%26)) + string(rune('a'+i/26)) }

// A block may arrive as a raw DEFLATE stream. It is stored as the bytes it
// inflates to, and a stream that inflates past the planned length is refused
// rather than read without bound.
func TestUploadBlockInflatesDeflateRaw(t *testing.T) {
	st := volimg.NewMemStore()
	g, err := New(Config{Store: st})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	raw := bytes.Repeat([]byte("log line 42 ok\n"), volimg.BlockSize/15+1)[:volimg.BlockSize]
	sha := volimg.Sum(raw).String()
	deflated := func(b []byte) *bytes.Buffer {
		var buf bytes.Buffer
		w, _ := flate.NewWriter(&buf, flate.DefaultCompression)
		w.Write(b)
		w.Close()
		return &buf
	}
	resp, err := g.UploadPlan(ctx, planFor(UploadFile{Path: "/a", Size: volimg.BlockSize, Blocks: []string{sha}}))
	if err != nil || len(resp.Codecs) == 0 || resp.Codecs[0] != BlockCodecDeflateRaw {
		t.Fatalf("plan: %v, codecs %v", err, resp)
	}
	if err := g.UploadBlock(ctx, "org", "vol", resp.UploadID, sha, "zstd", deflated(raw)); codeOf(err) != "bad_request" {
		t.Fatalf("unknown codec: %v", err)
	}
	bomb := deflated(make([]byte, 64*volimg.BlockSize))
	if err := g.UploadBlock(ctx, "org", "vol", resp.UploadID, sha, BlockCodecDeflateRaw, bomb); codeOf(err) != "bad_request" {
		t.Fatalf("oversized stream: %v", err)
	}
	if err := g.UploadBlock(ctx, "org", "vol", resp.UploadID, sha, BlockCodecDeflateRaw, deflated(raw)); err != nil {
		t.Fatalf("deflate-raw block: %v", err)
	}
	if got, err := st.Get(ctx, "org", sha); err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("stored block differs (err %v)", err)
	}
}
