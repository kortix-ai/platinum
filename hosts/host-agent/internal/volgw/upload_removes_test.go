package volgw

import (
	"bytes"
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// uploadOf plans files (path -> bytes) and removes on base, stores every
// missing block and returns the upload id.
func uploadOf(r *mergeRig, g *Gateway, base volimg.CommitRef, removes []string, dirs []string, files map[string][]byte) (*PlanResp, string) {
	r.t.Helper()
	var plan []UploadFile
	byShaData := map[string][]byte{}
	for p, data := range files {
		var blocks []string
		for off := 0; off < len(data); off += volimg.BlockSize {
			chunk := data[off:min(off+volimg.BlockSize, len(data))]
			sha := volimg.Sum(chunk).String()
			blocks = append(blocks, sha)
			byShaData[sha] = chunk
		}
		plan = append(plan, UploadFile{Path: p, Size: int64(len(data)), Mtime: time.Now().UnixMilli(), Blocks: blocks})
	}
	planned := r.commitID()
	resp, err := g.UploadPlan(r.ctx, PlanReq{Org: r.org, Volume: r.vol, Base: base, CommitID: planned, Overwrite: true,
		Files: plan, Dirs: dirs, Removes: removes})
	r.must(err)
	for _, s := range resp.Missing {
		r.must(g.UploadBlock(r.ctx, r.org, r.vol, resp.UploadID, s, "", bytes.NewReader(byShaData[s])))
	}
	return resp, planned
}

// readAt reads p at ref: its bytes, or the gateway's error (path_not_found).
func readAt(r *mergeRig, g *Gateway, ref volimg.CommitRef, p string) ([]byte, error) {
	r.t.Helper()
	e, err := g.Lookup(r.ctx, r.org, r.vol, ref, p)
	if err != nil {
		return nil, err
	}
	img, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	var buf bytes.Buffer
	r.must(g.Read(r.ctx, r.org, img, e, 0, int64(e.Size), &buf))
	return buf.Bytes(), nil
}

func wantBytes(r *mergeRig, g *Gateway, ref volimg.CommitRef, p, want string) {
	r.t.Helper()
	got, err := readAt(r, g, ref, p)
	if err != nil || string(got) != want {
		r.t.Fatalf("%s at %s = %q, %v; want %q", p, ref.CommitID, got, err, want)
	}
}

func wantGone(r *mergeRig, g *Gateway, ref volimg.CommitRef, p string) {
	r.t.Helper()
	if got, err := readAt(r, g, ref, p); codeOf(err) != "path_not_found" {
		r.t.Fatalf("%s at %s = %q, %v; want path_not_found", p, ref.CommitID, got, err)
	}
}

// One commit removes a.txt, writes b.txt and edits c.txt: a rename plus an
// edit is one version. The commit before it still holds the old tree.
func TestUploadCommitRemovesAndWritesInOneCommit(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: func(string, ...any) {}})
	r.must(err)
	base := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a.txt", []byte("a: old\n"))
		writeBench(r, fs, img, "c.txt", []byte("c: old\n"))
	})
	resp, planned := uploadOf(r, g, base, []string{"/a.txt"}, nil, map[string][]byte{
		"/b.txt": []byte("b: new bytes\n"), "/c.txt": []byte("c: edited\n"),
	})
	if resp.Removes != 1 {
		t.Fatalf("the plan answer confirms %d removes, want 1", resp.Removes)
	}
	out, err := g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
	r.must(err)
	if out.Commit.CommitID != planned || out.Files != 2 {
		t.Fatalf("commit %s files %d, want %s and 2", out.Commit.CommitID, out.Files, planned)
	}
	wantGone(r, g, out.Commit, "a.txt")
	wantBytes(r, g, out.Commit, "b.txt", "b: new bytes\n")
	wantBytes(r, g, out.Commit, "c.txt", "c: edited\n")
	wantBytes(r, g, base, "a.txt", "a: old\n")
	wantBytes(r, g, base, "c.txt", "c: old\n")
	wantGone(r, g, base, "b.txt")
}

// A removed folder goes with its contents, and the removes run before the
// writes: removing cfg and writing cfg/new.yaml replaces the folder.
func TestUploadRemovesRunBeforeWrites(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: func(string, ...any) {}})
	r.must(err)
	base := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("cfg", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "cfg/old.yaml", []byte("old: 1\n"))
		writeBench(r, fs, img, "keep.txt", []byte("kept\n"))
	})
	resp, _ := uploadOf(r, g, base, []string{"/cfg"}, nil, map[string][]byte{"/cfg/new.yaml": []byte("new: 2\n")})
	out, err := g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
	r.must(err)
	wantGone(r, g, out.Commit, "cfg/old.yaml")
	wantBytes(r, g, out.Commit, "cfg/new.yaml", "new: 2\n")
	wantBytes(r, g, out.Commit, "keep.txt", "kept\n")
}

// A remove of a path the base lacks refuses the whole commit: nothing is
// published under the commit id, and the plan is released.
func TestUploadRemoveOfMissingPathRefusesCommit(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: func(string, ...any) {}})
	r.must(err)
	base := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a.txt", []byte("a\n"))
	})
	resp, planned := uploadOf(r, g, base, []string{"/a.txt", "/missing.txt"}, nil, map[string][]byte{"/b.txt": []byte("b\n")})
	_, err = g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
	var ae *Error
	if !errors.As(err, &ae) || ae.Status != 409 || ae.Code != "path_not_found" || ae.Extra["path"] != "/missing.txt" || ae.Extra["uploadReleased"] != true {
		t.Fatalf("err = %#v, want 409 path_not_found for /missing.txt with uploadReleased", err)
	}
	if _, err := r.st.GetFile(r.ctx, volimg.CommitDir(r.org, r.vol, planned)+"/image.json"); err == nil {
		t.Fatal("a refused commit published its image")
	}
	if _, err := g.uploads.get(resp.UploadID, r.org, r.vol); codeOf(err) != "not_found" {
		t.Fatalf("the refused plan is still held: %v", err)
	}
}

// A plan's removes are checked like its file paths, and a plan may hold
// only removes. The answer counts the removes it took.
func TestUploadPlanRemovesAreValidated(t *testing.T) {
	g, err := New(Config{Store: volimg.NewMemStore()})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	data := []byte("x")
	file := UploadFile{Path: "/a/x", Size: 1, Blocks: []string{volimg.Sum(data).String()}}
	cases := []struct {
		name    string
		req     PlanReq
		code    string
		removes int
	}{
		{"only removes", PlanReq{Removes: []string{"/old"}}, "", 1},
		{"no removes", PlanReq{Files: []UploadFile{file}}, "", 0},
		{"a folder and a path inside it", PlanReq{Removes: []string{"/d", "/d/e"}}, "", 2},
		{"removed and written", PlanReq{Files: []UploadFile{file}, Removes: []string{"/a/x"}}, "bad_request", 0},
		{"removed and made a folder", PlanReq{Dirs: []string{"/d"}, Removes: []string{"d/"}}, "bad_request", 0},
		{"the root", PlanReq{Removes: []string{"/"}}, "bad_request", 0},
		{"twice", PlanReq{Removes: []string{"/a", "a"}}, "bad_request", 0},
		{"a dot-dot path", PlanReq{Removes: []string{"/../a"}}, "bad_request", 0},
		{"over the bound", PlanReq{Removes: make([]string, MaxPlanFiles+1)}, "bad_request", 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := c.req
			req.Org, req.Volume, req.Overwrite = "org", "vol", true
			req.Base = volimg.CommitRef{CommitID: "vc_base", SizeBytes: 1 << 30}
			resp, err := g.UploadPlan(ctx, req)
			if got := codeOf(err); got != c.code || (c.code == "" && err != nil) {
				t.Fatalf("err = %v (code %q), want code %q", err, got, c.code)
			}
			if err == nil {
				if resp.Removes != c.removes {
					t.Fatalf("removes = %d, want %d", resp.Removes, c.removes)
				}
				g.uploads.remove(resp.UploadID)
			}
		})
	}
}

// Two commit calls of one upload reach the gateway while neither has
// finished (a client's retry of a call whose answer was lost). One builds
// the commit; the other waits for the volume's lock and is refused, saying
// the upload is committed. The commit's stored image and index are the ones
// the answer names: a second build replaced them under the same commit id
// (seen before this change: every read of the recorded hashes then failed
// with "sha mismatch" once the caches were cold).
func TestTwoCommitCallsOfOneUploadBuildOnce(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: func(string, ...any) {}})
	r.must(err)
	base := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("cfg", volimg.Attrs{Mode: 0o755})
		r.must(err)
	})
	resp, planned := uploadOf(r, g, base, nil, nil, map[string][]byte{"/cfg/kortix.yaml": []byte("name: probe\nversion: 2\n")})

	// Hold the volume's lock so both calls pass the plan lookup and the
	// first ended check, and queue on the lock.
	unlock, err := g.lockCtx(r.ctx, r.vol, "test_hold", 0)
	r.must(err)
	type answer struct {
		out *UploadCommitResult
		err error
	}
	res := make([]answer, 2)
	var wg sync.WaitGroup
	for i := range res {
		wg.Add(1)
		go func() {
			defer wg.Done()
			o, e := g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
			res[i] = answer{o, e}
		}()
	}
	time.Sleep(300 * time.Millisecond)
	unlock()
	wg.Wait()

	var ok *UploadCommitResult
	var refused error
	for _, a := range res {
		if a.err == nil {
			if ok != nil {
				t.Fatalf("both commit calls built the commit: image %s and %s", ok.Commit.ImageSha, a.out.Commit.ImageSha)
			}
			ok = a.out
		} else {
			refused = a.err
		}
	}
	if ok == nil {
		t.Fatalf("no commit call built the commit: %v / %v", res[0].err, res[1].err)
	}
	var ae *Error
	if !errors.As(refused, &ae) || ae.Status != 404 || ae.Code != "not_found" || ae.Extra["committed"] != true {
		t.Fatalf("the second call = %#v, want 404 not_found with committed", refused)
	}
	dir := volimg.CommitDir(r.org, r.vol, planned)
	img, err := r.st.GetFile(r.ctx, dir+"/image.json")
	r.must(err)
	idx, err := r.st.GetFile(r.ctx, dir+"/index.bin")
	r.must(err)
	if volimg.Sum(img).String() != ok.Commit.ImageSha || volimg.Sum(idx).String() != ok.Commit.IndexSha {
		t.Fatalf("the stored image or index is not the one the answer names")
	}
	wantBytes(r, g, ok.Commit, "cfg/kortix.yaml", "name: probe\nversion: 2\n")

	// A call after both returned finds the plan's slot freed, and still
	// hears that it was committed, not a bare not found that would make its
	// caller plan the upload again. Another org or volume hears not found.
	_, err = g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
	if !errors.As(err, &ae) || ae.Code != "not_found" || ae.Extra["committed"] != true {
		t.Fatalf("a third call = %#v, want 404 not_found with committed", err)
	}
	_, err = g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: "other"})
	if codeOf(err) != "not_found" || errors.As(err, &ae) && ae.Extra["committed"] == true {
		t.Fatalf("a call for another volume = %#v, want a bare not_found", err)
	}
}
