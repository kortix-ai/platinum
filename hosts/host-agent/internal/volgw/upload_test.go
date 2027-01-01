package volgw

import (
	"bytes"
	"compress/flate"
	"context"
	"errors"
	"io"
	"sync"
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

// A cancelled plan frees its org slot at once and reports only the bytes it
// really stored: a plan whose blocks the store already held staged nothing.
func TestUploadCancelFreesSlotAndReportsStaged(t *testing.T) {
	st := volimg.NewMemStore()
	g, err := New(Config{Store: st})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	known := bytes.Repeat([]byte{7}, 100)
	knownSha, _, _ := st.Put(ctx, "org", known)
	fresh := bytes.Repeat([]byte{8}, 300)
	freshSha := volimg.Sum(fresh).String()
	var ids []string
	for i := 0; i < maxUploadsPerOrg; i++ {
		resp, err := g.UploadPlan(ctx, planFor(UploadFile{Path: "/k", Size: 100, Blocks: []string{knownSha}}))
		if err != nil {
			t.Fatalf("plan %d: %v", i, err)
		}
		ids = append(ids, resp.UploadID)
	}
	_, err = g.UploadPlan(ctx, planFor(UploadFile{Path: "/k", Size: 100, Blocks: []string{knownSha}}))
	var ae *Error
	if !errors.As(err, &ae) || ae.Code != "rate_limited" || ae.Extra["retryAfterSeconds"].(int) > 15 || ae.Extra["uploads"] == nil {
		t.Fatalf("plan over the org cap: %v %v", err, ae)
	}
	if r, err := g.UploadCancel(ids[0], "org", "vol"); err != nil || r.StagedBytes != 0 {
		t.Fatalf("cancel of an all-known plan: %+v %v", r, err)
	}
	if _, err := g.UploadCancel(ids[0], "org", "vol"); codeOf(err) != "not_found" {
		t.Fatalf("second cancel: %v", err)
	}
	resp, err := g.UploadPlan(ctx, planFor(UploadFile{Path: "/f", Size: 300, Blocks: []string{freshSha}}))
	if err != nil || len(resp.Missing) != 1 {
		t.Fatalf("plan after a cancel: %v %v", resp, err)
	}
	if err := g.UploadBlock(ctx, "org", "vol", resp.UploadID, freshSha, "", bytes.NewReader(fresh)); err != nil {
		t.Fatal(err)
	}
	// A resent block is not staged twice.
	if err := g.UploadBlock(ctx, "org", "vol", resp.UploadID, freshSha, "", bytes.NewReader(fresh)); err != nil {
		t.Fatal(err)
	}
	if _, err := g.UploadCancel(resp.UploadID, "other", "vol"); codeOf(err) != "not_found" {
		t.Fatalf("another org cancelled the plan: %v", err)
	}
	if r, err := g.UploadCancel(resp.UploadID, "org", "vol"); err != nil || r.StagedBytes != 300 {
		t.Fatalf("cancel after one block: %+v %v", r, err)
	}
}

// A commit refused for good (a path conflict against the plan's fixed base)
// gives the slot back; an incomplete upload or a store error keeps the plan
// so the client can send what is missing, or retry.
func TestRefusedUploadCommitReleasesPlan(t *testing.T) {
	g, err := New(Config{Store: volimg.NewMemStore()})
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		err     error
		release bool
	}{
		{notADir("a"), true},
		{apiErr(403, "quota_exceeded", "the volume is full", nil), true},
		{apiErr(400, "bad_request", "upload incomplete", map[string]any{"missing": []string{"x"}}), false},
		{apiErr(503, "unavailable", "store down", nil), false},
		{errors.New("connection reset"), false},
	}
	for _, c := range cases {
		st := &uploadState{id: volimg.NewID("vu"), org: "org", vol: "vol", expires: time.Now().Add(uploadTTL), staged: 42}
		if err := g.uploads.add(st); err != nil {
			t.Fatal(err)
		}
		out := g.releaseOnRefusal(st.id, st, c.err)
		_, err := g.uploads.get(st.id, "org", "vol")
		if released := err != nil; released != c.release {
			t.Fatalf("%v: released=%v", c.err, released)
		}
		var ae *Error
		if c.release && (!errors.As(out, &ae) || ae.Extra["uploadReleased"] != true || ae.Extra["stagedBytes"] != int64(42)) {
			t.Fatalf("%v: release not reported: %v", c.err, out)
		}
		g.uploads.remove(st.id)
	}
}

// gatedStore holds each Put until the test releases it.
type gatedStore struct {
	*volimg.MemStore
	entered chan struct{}
	release chan struct{}
}

func (s *gatedStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	s.entered <- struct{}{}
	<-s.release
	return s.MemStore.Put(ctx, org, raw)
}

// stallReader delivers its bytes only once released, and says when the
// gateway first reads it: a client that has sent its headers, not its body.
type stallReader struct {
	r       io.Reader
	reading chan struct{}
	release chan struct{}
	once    sync.Once
}

func (s *stallReader) Read(p []byte) (int, error) {
	s.once.Do(func() { close(s.reading); <-s.release })
	return s.r.Read(p)
}

// A cancel never reports fewer bytes than the plan leaves in the store: a
// block whose body is still arriving when the plan is cancelled is refused,
// and one already being stored is counted.
func TestUploadCancelCountsBlocksInFlight(t *testing.T) {
	ctx := context.Background()
	fresh := bytes.Repeat([]byte{5}, 700)
	freshSha := volimg.Sum(fresh).String()
	plan := planFor(UploadFile{Path: "/f", Size: int64(len(fresh)), Blocks: []string{freshSha}})

	t.Run("body still arriving", func(t *testing.T) {
		st := volimg.NewMemStore()
		g, err := New(Config{Store: st})
		if err != nil {
			t.Fatal(err)
		}
		resp, err := g.UploadPlan(ctx, plan)
		if err != nil {
			t.Fatal(err)
		}
		body := &stallReader{r: bytes.NewReader(fresh), reading: make(chan struct{}), release: make(chan struct{})}
		done := make(chan error, 1)
		go func() { done <- g.UploadBlock(ctx, "org", "vol", resp.UploadID, freshSha, "", body) }()
		<-body.reading
		r, err := g.UploadCancel(resp.UploadID, "org", "vol")
		if err != nil {
			t.Fatal(err)
		}
		close(body.release)
		blockErr := <-done
		stored, _ := st.Has(ctx, "org", freshSha)
		if stored && r.StagedBytes < int64(len(fresh)) {
			t.Fatalf("block stored after the cancel reported %d staged bytes (block err %v)", r.StagedBytes, blockErr)
		}
		if blockErr == nil {
			t.Fatalf("a block for a cancelled plan was accepted")
		}
	})

	t.Run("block being stored", func(t *testing.T) {
		st := &gatedStore{MemStore: volimg.NewMemStore(), entered: make(chan struct{}), release: make(chan struct{})}
		g, err := New(Config{Store: st})
		if err != nil {
			t.Fatal(err)
		}
		resp, err := g.UploadPlan(ctx, plan)
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 2)
		for range 2 { // the same block twice at once is counted once
			go func() { done <- g.UploadBlock(ctx, "org", "vol", resp.UploadID, freshSha, "", bytes.NewReader(fresh)) }()
		}
		<-st.entered
		<-st.entered
		r, err := g.UploadCancel(resp.UploadID, "org", "vol")
		if err != nil {
			t.Fatal(err)
		}
		close(st.release)
		<-done
		<-done
		if r.StagedBytes != int64(len(fresh)) {
			t.Fatalf("cancel with the block being stored reported %d staged bytes, want %d", r.StagedBytes, len(fresh))
		}
	})
}

// A cancelled plan cannot commit, and a plan committing cannot be taken
// out from under its commit by a cancel that then reports it ended.
func TestUploadCancelAndCommitExclude(t *testing.T) {
	ctx := context.Background()
	g, err := New(Config{Store: volimg.NewMemStore()})
	if err != nil {
		t.Fatal(err)
	}
	resp, err := g.UploadPlan(ctx, planFor(UploadFile{Path: "/f", Size: 3, Blocks: []string{volimg.Sum([]byte("abc")).String()}}))
	if err != nil {
		t.Fatal(err)
	}
	st, err := g.uploads.get(resp.UploadID, "org", "vol")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := g.UploadCancel(resp.UploadID, "org", "vol"); err != nil {
		t.Fatal(err)
	}
	// A commit that fetched the plan before the cancel took it.
	if _, err := g.uploadCommit(ctx, resp.UploadID, st, UploadCommitReq{Org: "org", Volume: "vol"}); codeOf(err) != "not_found" {
		t.Fatalf("commit of a cancelled plan: %v", err)
	}
}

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
