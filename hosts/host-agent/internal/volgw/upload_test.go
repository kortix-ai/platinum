package volgw

import (
	"bytes"
	"context"
	"errors"
	"testing"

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
	// Other orgs still get theirs, up to the gateway's cap.
	for i := 0; len(g.uploads.m) < maxUploadsTotal; i++ {
		p := planFor(f)
		p.Org = "org" + string(rune('a'+i%26)) + string(rune('a'+i/26))
		if _, err := g.UploadPlan(ctx, p); err != nil {
			t.Fatalf("org plan %d: %v", i, err)
		}
	}
	p := planFor(f)
	p.Org = "another"
	if _, err := g.UploadPlan(ctx, p); codeOf(err) != "unavailable" {
		t.Fatalf("plan over the gateway cap: %v", err)
	}
}
