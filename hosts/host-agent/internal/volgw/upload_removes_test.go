package volgw

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// filesOf is a plan's files (path -> bytes), and the bytes of each block
// they name.
func filesOf(files map[string][]byte) ([]UploadFile, map[string][]byte) {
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
	return plan, byShaData
}

// uploadOf plans files (path -> bytes) and removes on base, stores every
// missing block and returns the upload id.
func uploadOf(r *mergeRig, g *Gateway, base volimg.CommitRef, removes []string, dirs []string, files map[string][]byte) (*PlanResp, string) {
	r.t.Helper()
	plan, byShaData := filesOf(files)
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
		{"over the bound", PlanReq{Removes: manyPaths(MaxPlanFiles + 1)}, "bad_request", 0},
		{"at the bound", PlanReq{Removes: manyPaths(MaxPlanFiles)}, "", MaxPlanFiles},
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

// manyPaths is n distinct valid remove paths.
func manyPaths(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("/r/%05d", i)
	}
	return out
}

// nestedRig is a base holding the folder cfg with cfg/x.yaml, and a sibling
// cfg.bak whose name sorts between "cfg" and "cfg/x.yaml" ('.' < '/').
func nestedRig(t *testing.T) (*mergeRig, *Gateway, volimg.CommitRef) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: func(string, ...any) {}})
	r.must(err)
	base := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("cfg", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "cfg/x.yaml", []byte("x\n"))
		writeBench(r, fs, img, "cfg.bak", []byte("bak\n"))
	})
	return r, g, base
}

// A folder, a sibling that sorts between it and its contents, and a path
// inside the folder, all present at the base: one commit removes all three.
// (Before: the path inside was compared only with the sibling, kept, and
// removed after its folder was gone: 404 path_not_found, every time.)
func TestUploadNestedRemoveWithASiblingSortedBetween(t *testing.T) {
	for _, c := range []struct {
		name    string
		removes []string
		kept    bool
	}{
		{"with the sibling", []string{"/cfg", "/cfg.bak", "/cfg/x.yaml"}, false},
		{"without the sibling", []string{"/cfg", "/cfg/x.yaml"}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			r, g, base := nestedRig(t)
			resp, _ := uploadOf(r, g, base, c.removes, nil, map[string][]byte{"/n.txt": []byte("n\n")})
			out, err := g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
			if err != nil {
				t.Fatalf("commit = %#v, want it to land", err)
			}
			wantGone(r, g, out.Commit, "cfg")
			wantGone(r, g, out.Commit, "cfg/x.yaml")
			if c.kept {
				wantBytes(r, g, out.Commit, "cfg.bak", "bak\n")
			} else {
				wantGone(r, g, out.Commit, "cfg.bak")
			}
			wantBytes(r, g, out.Commit, "n.txt", "n\n")
		})
	}
}

// A path inside a removed folder that the base does not hold refuses the
// whole commit with 409 path_not_found, like any other missing remove.
func TestUploadNestedRemoveOfMissingPathRefusesCommit(t *testing.T) {
	r, g, base := nestedRig(t)
	resp, _ := uploadOf(r, g, base, []string{"/cfg", "/cfg/missing.yaml"}, nil, map[string][]byte{"/n.txt": []byte("n\n")})
	_, err := g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
	var ae *Error
	if !errors.As(err, &ae) || ae.Status != 409 || ae.Code != "path_not_found" || ae.Extra["path"] != "/cfg/missing.yaml" {
		t.Fatalf("commit = %#v, want 409 path_not_found naming /cfg/missing.yaml", err)
	}
}

// A second commit call that runs between the first call marking the plan
// committed and the end of that call is refused as committed and never
// releases the plan: a released answer would make the control plane end the
// intent released and drop the first call's commit.
func TestUploadCommittedPlanIsNeverReleased(t *testing.T) {
	r, g, base := nestedRig(t)
	resp, _ := uploadOf(r, g, base, nil, nil, map[string][]byte{"/n.txt": []byte("n\n")})
	st, err := g.uploads.get(resp.UploadID, r.org, r.vol)
	r.must(err)
	st.mu.Lock()
	st.committed = true // the first call, between building and freeing the slot
	st.mu.Unlock()
	_, err = g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
	var ae *Error
	if !errors.As(err, &ae) || ae.Extra["committed"] != true || ae.Extra["uploadReleased"] != nil {
		t.Fatalf("second call = %#v, want committed and no uploadReleased", err)
	}
	if _, err := g.uploads.get(resp.UploadID, r.org, r.vol); err != nil {
		t.Fatalf("the plan was released: %v", err)
	}
}

// A plan without overwrite counts the bytes its removes free at its base
// (the control plane's size check subtracts them); with overwrite it does
// not count.
func TestUploadPlanCountsBytesItsRemovesFree(t *testing.T) {
	r, g, base := nestedRig(t)
	plan := func(overwrite bool) *PlanResp {
		resp, err := g.UploadPlan(r.ctx, PlanReq{Org: r.org, Volume: r.vol, Base: base, CommitID: r.commitID(),
			Overwrite: overwrite, Removes: []string{"/cfg", "/cfg.bak"}})
		r.must(err)
		g.uploads.remove(resp.UploadID)
		return resp
	}
	if got := plan(false).RemovedBytes; got != int64(len("x\n")+len("bak\n")) {
		t.Fatalf("removedBytes = %d, want %d", got, len("x\n")+len("bak\n"))
	}
	if got := plan(true).RemovedBytes; got != 0 {
		t.Fatalf("removedBytes with overwrite = %d, want 0", got)
	}
}

// usedBytesAt is the used bytes of the volume's filesystem at ref: what a
// commit answers as its logical bytes, which the control plane records.
func usedBytesAt(r *mergeRig, ref volimg.CommitRef) int64 {
	r.t.Helper()
	bm, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	fs, err := volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper}, volimg.NewLayered(r.ctx, r.st, r.org, bm, 4<<30))
	r.must(err)
	defer fs.Kill()
	s, err := fs.StatFS()
	r.must(err)
	return s.UsedBytes()
}

// planKeep plans files and removes on base without overwrite (the plan
// whose size the control plane checks) and sends no block: it returns the
// bytes of each block the plan names.
func planKeep(r *mergeRig, g *Gateway, base volimg.CommitRef, removes []string, files map[string][]byte) (*PlanResp, map[string][]byte) {
	r.t.Helper()
	plan, byShaData := filesOf(files)
	resp, err := g.UploadPlan(r.ctx, PlanReq{Org: r.org, Volume: r.vol, Base: base, CommitID: r.commitID(), Files: plan, Removes: removes})
	r.must(err)
	return resp, byShaData
}

// A sparse file frees only the blocks it holds. A 64 MiB volume holds a
// 36 MiB file, a 1 GiB file without a block and a 1 GiB file with 1 MiB of
// blocks. A plan without overwrite that removes either sparse file counts
// the blocks the file holds, never its size, and no more than its commit
// frees. So the control plane's check (held - freed + written <= size)
// refuses, before any block is sent, the plan that also writes 36 MiB,
// which the volume cannot hold: sent anyway, its commit fails with 403
// quota_exceeded. (Before: the count was the file's size, 1 GiB; the check
// admitted that plan, every block was sent, and the commit failed.)
func TestUploadPlanSparseRemoveCountsOnlyItsBlocks(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: func(string, ...any) {}})
	r.must(err)
	const size = 64 << 20 // the volume's size: the control plane's limit
	base := r.genesis(size, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "fill.bin", benchBytes(1, 36<<20))
		_, err := fs.Create("sparse.bin", volimg.Attrs{Mode: 0o644}, 1<<30, nil)
		r.must(err)
		_, err = fs.Create("holey.bin", volimg.Attrs{Mode: 0o644}, 1<<30, []volimg.AllocRun{{LBlk: 0, NBlk: 256, Phase: volimg.NoPhase}})
		r.must(err)
	})
	held := usedBytesAt(r, base)
	data := benchBytes(2, 36<<20)
	for _, c := range []struct {
		path string
		want int64
	}{{"/sparse.bin", 0}, {"/holey.bin", 1 << 20}} {
		resp, _ := planKeep(r, g, base, []string{c.path}, nil)
		if resp.RemovedBytes != c.want || resp.RemovedBytesPartial {
			t.Fatalf("%s: removedBytes = %d (partial %v), want %d", c.path, resp.RemovedBytes, resp.RemovedBytesPartial, c.want)
		}
		out, err := g.UploadCommit(r.ctx, resp.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
		r.must(err)
		freed := held - out.LogicalBytes
		if resp.RemovedBytes > freed {
			t.Fatalf("%s: counted %d freed, the commit frees %d", c.path, resp.RemovedBytes, freed)
		}

		plan, blocks := planKeep(r, g, base, []string{c.path}, map[string][]byte{"/new.bin": data})
		est := max(0, held-plan.RemovedBytes) + int64(len(data))
		t.Logf("%s: held %d, counted %d, the commit frees %d; with 36 MiB written: %d of %d", c.path, held, plan.RemovedBytes, freed, est, size)
		if est <= size {
			t.Fatalf("%s: the control plane's check admits the plan: %d - %d + %d <= %d", c.path, held, plan.RemovedBytes, len(data), size)
		}
		for _, s := range plan.Missing {
			r.must(g.UploadBlock(r.ctx, r.org, r.vol, plan.UploadID, s, "", bytes.NewReader(blocks[s])))
		}
		if _, err := g.UploadCommit(r.ctx, plan.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol}); codeOf(err) != "quota_exceeded" {
			t.Fatalf("%s: the refused plan's commit = %#v, want 403 quota_exceeded: the volume cannot hold it", c.path, err)
		}
	}
}

// freedIndex is an index in st of the folder d holding files, beside the
// siblings "d-old/f" and "d.bak" (they sort between "d" and "d/…" and hold
// blocks of their own) and the rows of more.
func freedIndex(t *testing.T, st volimg.BlockStore, files []volimg.Entry, more ...volimg.Entry) *volimg.Index {
	t.Helper()
	ops := []volimg.EntryOp{
		{Entry: &volimg.Entry{Path: "d", Type: volimg.TypeDir, Ino: 2, Igen: 1, Nlink: 2}},
		{Entry: &volimg.Entry{Path: "d-old", Type: volimg.TypeDir, Ino: 3, Igen: 1, Nlink: 2}},
		{Entry: &volimg.Entry{Path: "d-old/f", Type: volimg.TypeFile, Ino: 4, Igen: 1, Nlink: 1, Size: 4096,
			Extents: []volimg.Extent{{ImageOff: 900 << 20, Len: 4096}}}},
		{Entry: &volimg.Entry{Path: "d.bak", Type: volimg.TypeFile, Ino: 5, Igen: 1, Nlink: 1, Size: 4096,
			Extents: []volimg.Extent{{ImageOff: 901 << 20, Len: 4096}}}},
	}
	for i := range files {
		e := files[i]
		e.Path = "d/" + e.Path
		ops = append(ops, volimg.EntryOp{Entry: &e})
	}
	for i := range more {
		ops = append(ops, volimg.EntryOp{Entry: &more[i]})
	}
	x, err := volimg.WriteIndex(context.Background(), st, "org", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	return x
}

// indexBase is a commit of r's volume that holds the index x and no image:
// enough for a plan without files, which reads only its base's index.
func indexBase(r *mergeRig, x *volimg.Index) volimg.CommitRef {
	id := r.commitID()
	r.must(r.st.PutFile(r.ctx, volimg.CommitDir(r.org, r.vol, id)+"/index.bin", x.Raw))
	return volimg.CommitRef{CommitID: id, IndexSha: x.Sha}
}

// fileRow is an index row of a regular file.
func fileRow(path string, ino uint64, nlink uint32, size uint64, extents ...volimg.Extent) volimg.Entry {
	return volimg.Entry{Path: path, Type: volimg.TypeFile, Mode: 0o100644, Ino: ino, Igen: 1, Nlink: nlink, Size: size, Extents: extents}
}

// What a remove of d counts as freed, one case per way a file's blocks can
// differ from its size or be shared: the bytes its extents map (whole
// blocks), at most its size, for a file with one link, and no image byte
// twice. The siblings that sort between d and its files count nothing.
func TestFreedBytesCountsEachBlockOnce(t *testing.T) {
	const mib = 1 << 20
	at := func(fileOff, imageOff, n uint64) volimg.Extent {
		return volimg.Extent{FileOff: fileOff, ImageOff: imageOff, Len: n}
	}
	for _, c := range []struct {
		name  string
		files []volimg.Entry
		more  []volimg.Entry
		want  int64
	}{
		{name: "a file counts the blocks it maps, at most its size",
			files: []volimg.Entry{fileRow("a", 20, 1, 10000, at(0, 1*mib, 12288)), fileRow("b", 21, 1, 6, at(0, 2*mib, 4096))},
			want:  10000 + 6},
		{name: "a sparse file counts the blocks it holds, never its size",
			files: []volimg.Entry{fileRow("s", 20, 1, 1<<30, at(0, 1*mib, 4096), at(512*mib, 2*mib, 8192)), fileRow("none", 21, 1, 1<<30)},
			want:  4096 + 8192},
		{name: "a file kept inside its inode counts nothing",
			files: []volimg.Entry{fileRow("i", 20, 1, 50)},
			want:  0},
		{name: "a file with two links counts nothing, a file with one link counts",
			files: []volimg.Entry{fileRow("two", 20, 2, 4096, at(0, 1*mib, 4096)), fileRow("one", 21, 1, 4096, at(0, 2*mib, 4096))},
			more:  []volimg.Entry{fileRow("z", 20, 2, 4096, at(0, 1*mib, 4096))},
			want:  4096},
		{name: "one inode at two paths counts once",
			files: []volimg.Entry{fileRow("p", 20, 1, 8192, at(0, 1*mib, 8192)), fileRow("q", 20, 1, 8192, at(0, 1*mib, 8192))},
			want:  8192},
		{name: "blocks two inodes claim count once",
			files: []volimg.Entry{fileRow("u", 20, 1, 8192, at(0, 1*mib, 8192)), fileRow("v", 21, 1, 8192, at(0, 1*mib+4096, 8192))},
			want:  8192},
		{name: "a file whose own extents overlap counts nothing",
			files: []volimg.Entry{fileRow("w", 20, 1, 16384, at(0, 1*mib, 8192), at(8192, 1*mib+4096, 8192))},
			want:  0},
	} {
		t.Run(c.name, func(t *testing.T) {
			n, partial, err := freedBytes(context.Background(), freedIndex(t, volimg.NewMemStore(), c.files, c.more...), []string{"d"})
			if err != nil {
				t.Fatal(err)
			}
			if n != c.want || partial {
				t.Fatalf("freed = %d (partial %v), want %d", n, partial, c.want)
			}
		})
	}
}

// The count stops at its bounds, and the plan's answer says so:
// maxRemovedRows index rows read, or maxRemovedExtents extents held. Under
// both it is whole. (The base holds an index only: a plan without files reads
// nothing else.)
func TestUploadPlanFreedBytesStopAtTheirBounds(t *testing.T) {
	for _, c := range []struct {
		name       string
		n, extents int
		want       int64
		partial    bool
	}{
		{"under both bounds", 1000, 4, 1000 * 4 * 4096, false},
		// d's own row is the first of the maxRemovedRows read.
		{"past the row bound", maxRemovedRows + 10, 1, (maxRemovedRows - 1) * 4096, true},
		{"past the extent bound", maxRemovedExtents/4 + 10, 4, maxRemovedExtents * 4096, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newMergeRig(t, 0)
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: func(string, ...any) {}})
			r.must(err)
			files := make([]volimg.Entry, c.n)
			for i := range files {
				x := make([]volimg.Extent, c.extents)
				for j := range x {
					x[j] = volimg.Extent{FileOff: uint64(j) * 4096, ImageOff: uint64(i*c.extents+j) * 8192, Len: 4096}
				}
				files[i] = fileRow(fmt.Sprintf("f%06d", i), uint64(100+i), 1, uint64(c.extents)*4096, x...)
			}
			resp, _ := planKeep(r, g, indexBase(r, freedIndex(t, r.st, files)), []string{"/d"}, nil)
			g.uploads.remove(resp.UploadID)
			if resp.RemovedBytes != c.want || resp.RemovedBytesPartial != c.partial {
				t.Fatalf("removedBytes = %d (partial %v), want %d (partial %v)", resp.RemovedBytes, resp.RemovedBytesPartial, c.want, c.partial)
			}
		})
	}
}

// The marks of built plans are bounded: past maxDoneUploads the oldest is
// dropped first, and an expired one is dropped on the next lookup.
func TestUploadDoneMarksAreBounded(t *testing.T) {
	tb := newUploadTable("")
	for i := 0; i <= maxDoneUploads; i++ {
		tb.committed(&uploadState{id: fmt.Sprintf("vu_%05d", i), org: "org", vol: "vol"})
	}
	if len(tb.done) != maxDoneUploads || len(tb.doneQ) != maxDoneUploads {
		t.Fatalf("marks = %d (queue %d), want %d", len(tb.done), len(tb.doneQ), maxDoneUploads)
	}
	if _, err := tb.get("vu_00000", "org", "vol"); err == nil || errors.As(err, new(*Error)) && err.(*Error).Extra["committed"] == true {
		t.Fatalf("the oldest mark = %#v, want it dropped (a bare not_found)", err)
	}
	last := fmt.Sprintf("vu_%05d", maxDoneUploads)
	if _, err := tb.get(last, "org", "vol"); codeOf(err) != "not_found" || err.(*Error).Extra["committed"] != true {
		t.Fatalf("the newest mark = %#v, want committed", err)
	}
	tb.mu.Lock()
	first := tb.doneQ[0]
	d := tb.done[first]
	d.at = time.Now().Add(-uploadTTL - time.Second)
	tb.done[first] = d
	tb.mu.Unlock()
	if _, err := tb.get(first, "org", "vol"); err.(*Error).Extra["committed"] == true {
		t.Fatalf("an expired mark still answers committed")
	}
	if len(tb.done) != maxDoneUploads-1 {
		t.Fatalf("marks after expiry = %d, want %d", len(tb.done), maxDoneUploads-1)
	}
}

// A conversion uploads files first, then restores links and directory
// attributes. Verify the published ext4 index rather than the request.
func TestConversionRestoresMetadata(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: func(string, ...any) {}})
	r.must(err)
	base := r.genesis(64<<20, func(*volimg.Volfs, *volimg.Layered) {})
	plan, err := g.UploadPlan(r.ctx, PlanReq{Org: r.org, Volume: r.vol, Base: base, CommitID: r.commitID(), Files: []UploadFile{{Path: "/d/private", ModeSet: true}}, Dirs: []string{"/d"}})
	r.must(err)
	up, err := g.UploadCommit(r.ctx, plan.UploadID, UploadCommitReq{Org: r.org, Volume: r.vol})
	r.must(err)
	out, err := g.Mutate(r.ctx, MutateReq{Org: r.org, Volume: r.vol, Base: up.Commit, CommitID: r.commitID(), Ops: []MutateOp{
		{Op: "restore_symlink", Path: "/d/link", Target: "private", Mtime: 1700000000123},
		{Op: "restore_attrs", Path: "/d", Mode: 0o700, Mtime: 1700000000456},
	}})
	r.must(err)
	for _, p := range []string{"d", "d/private", "d/link"} {
		f, err := g.Stat(r.ctx, r.org, r.vol, out.Commit, p)
		r.must(err)
		if p == "d" && (f.Mode != 0o700 || f.Mtime != 1700000000456) ||
			p == "d/link" && (f.SymlinkTarget == nil || *f.SymlinkTarget != "private" || f.Mtime != 1700000000123) ||
			p == "d/private" && (f.Mode != 0 || f.Nlink != 1) {
			t.Fatalf("%s: %+v", p, f)
		}
	}
}
