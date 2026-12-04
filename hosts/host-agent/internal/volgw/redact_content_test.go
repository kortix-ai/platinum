package volgw

import (
	"encoding/json"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The content of a redacted version is matched by its bytes, at any offset:
// a copy of it that a later save made elsewhere (a copy, a merge of a mount's
// side version) is found as a live file, and the residue such a copy leaves
// once it is removed is zeroed.

// firstOff is the image offset of a file's first extent in a commit.
func (r *redactRig) firstOff(ref volimg.CommitRef, p string) int64 {
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	off := int64(-1)
	r.must(idx.Walk(r.ctx, "", func(e *volimg.Entry) bool {
		if e.Path == p && e.Type == volimg.TypeFile && len(e.Extents) > 0 {
			off = int64(e.Extents[0].ImageOff)
			return false
		}
		return true
	}))
	if off < 0 {
		r.t.Fatalf("rig: %s has no file %s", ref.CommitID, p)
	}
	return off
}

func (r *redactRig) mutate(base volimg.CommitRef, ops ...MutateOp) volimg.CommitRef {
	out, err := r.g.Mutate(r.ctx, MutateReq{Org: r.org, Volume: r.vol, Base: base, CommitID: r.commitID(), Ops: ops})
	r.must(err)
	return out.Commit
}

func liveAt(h *RedactHolder, path string) bool {
	for _, l := range h.Live {
		if l.Owner == "file" && l.Path == path {
			return true
		}
	}
	return false
}

// (a) One save copies /secret.env to /backup.env and removes /secret.env:
// the copy is at other offsets. Redacting c1 is refused, backup.env is named,
// and nothing is scrubbed.
func TestRedactFindsAMovedCopy(t *testing.T) {
	r := newRedactRig(t)
	m := r.mutate(r.c1, MutateOp{Op: "copy", Src: "/secret.env", Dst: "/backup.env"}, MutateOp{Op: "remove", Path: "/secret.env"})
	if r.firstOff(m, "backup.env") == r.firstOff(r.c1, "secret.env") {
		t.Fatal("rig: the copy landed where the original was; the test proves nothing")
	}
	before := map[string]int{r.g0.CommitID: r.markerUnits(r.g0), m.CommitID: r.markerUnits(m)}
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: r.c1, Base: r.g0}}, Holders: []volimg.CommitRef{r.g0, m}})
	r.must(err)
	h := holderOf(res, m.CommitID)
	if res.Applied || h == nil || !liveAt(h, "backup.env") {
		t.Fatalf("applied=%v units=%d holder %+v, want backup.env live in %s and nothing applied", res.Applied, res.Units, h, m.CommitID)
	}
	for _, x := range res.Holders {
		if x.ImageSha != "" {
			t.Fatalf("holder %s got a scrubbed image in a refused run", x.CommitID)
		}
	}
	for _, c := range []volimg.CommitRef{r.g0, m} {
		if n := r.markerUnits(c); n != before[c.CommitID] {
			t.Fatalf("%s: %d marker units after a refused run, %d before", c.CommitID, n, before[c.CommitID])
		}
	}
}

// (b) A mount's side version writes the secret; the head moved on, so the
// merge lays it at other offsets in the merged head. Redacting the side
// version is refused and names the merged version's file.
func TestRedactFindsAMergedCopy(t *testing.T) {
	r := newRedactRig(t)
	side := r.side(r.g0, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r.mergeRig, fs, img, "secret.env", redactSecret())
	})
	h1 := r.write(r.g0, "filler.bin", benchBytes(7, 64<<10))
	out, err := r.g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: h1, NewCommitID: r.commitID(),
		Jobs: []MergeJob{driveJob("j1", "m1", side, r.g0, false)}})
	r.must(err)
	merged := volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
	if r.firstOff(merged, "secret.env") == r.firstOff(side, "secret.env") {
		t.Fatal("rig: the merge laid the file where the side version had it; the test proves nothing")
	}
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: side, Base: r.g0}}, Holders: []volimg.CommitRef{r.g0, h1, merged}})
	r.must(err)
	h := holderOf(res, merged.CommitID)
	if res.Applied || h == nil || !liveAt(h, "secret.env") {
		t.Fatalf("applied=%v units=%d holder %+v, want secret.env live in the merged %s", res.Applied, res.Units, h, merged.CommitID)
	}
}

// (c) The copy is removed in a later version, and the version that held it
// live is gone (purged): no holder serves the content, the run applies, and
// no holder's whole image keeps a single unit of it, at either offset.
func TestRedactScrubsACopyAtAnotherOffset(t *testing.T) {
	r := newRedactRig(t)
	m := r.mutate(r.c1, MutateOp{Op: "copy", Src: "/secret.env", Dst: "/backup.env"}, MutateOp{Op: "remove", Path: "/secret.env"})
	d := r.mutate(m, MutateOp{Op: "remove", Path: "/backup.env"})
	e := r.write(d, "after.txt", benchBytes(5, 3000))
	holders := []volimg.CommitRef{r.g0, d, e}
	files := map[string]map[string][]byte{}
	for _, c := range holders {
		files[c.CommitID] = r.fileBytes(c)
	}
	if r.markerUnits(d) == 0 {
		t.Fatal("rig: d keeps no residue")
	}
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: r.c1, Base: r.g0}}, Holders: holders})
	r.must(err)
	if !res.Applied {
		t.Fatalf("not applied: %+v", res.Holders)
	}
	for _, c := range holders {
		ref := c
		if h := holderOf(res, c.CommitID); h != nil {
			ref = r.putImage(c, *h)
		}
		if n := r.markerUnits(ref); n != 0 {
			t.Fatalf("%s still holds %d units of the content after the redaction", c.CommitID, n)
		}
		after := r.fileBytes(ref)
		if len(after) != len(files[c.CommitID]) {
			t.Fatalf("%s: %d files after, %d before", c.CommitID, len(after), len(files[c.CommitID]))
		}
		for p, b := range files[c.CommitID] {
			if string(after[p]) != string(b) {
				t.Fatalf("%s: %s changed", c.CommitID, p)
			}
		}
		if ref.ImageSha != c.ImageSha {
			r.fsck(ref)
		}
	}
}

// nothingOf reads the result's nothing list the way the control plane
// reads it: from the JSON.
func nothingOf(t *testing.T, res *RedactResult) []struct {
	CommitID string `json:"commitId"`
	BaseID   string `json:"baseId"`
	AddedBy  string `json:"addedBy"`
	Units    int    `json:"units"`
} {
	b, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Nothing []struct {
			CommitID string `json:"commitId"`
			BaseID   string `json:"baseId"`
			AddedBy  string `json:"addedBy"`
			Units    int    `json:"units"`
		} `json:"nothing"`
	}
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out.Nothing
}

// The review's probe: c1 writes secret.env, c2 removes it (its units are
// residue), c3 writes the same bytes to secret.env again and pt-volfs lays
// them on the same blocks, c4 writes another file. c3's units equal c2's at
// the same offsets, but c2 holds them as residue, not in a file: they are c3's
// content. Redacting c3 is refused, c1 and c4 are named live, and nothing is
// scrubbed.
func TestRedactFindsContentWrittenAgainOverItsResidue(t *testing.T) {
	r := newRedactRig(t)
	c3 := r.write(r.c2, "secret.env", redactSecret())
	c4 := r.write(c3, "x.txt", benchBytes(9, 3000))
	if r.firstOff(c3, "secret.env") != r.firstOff(r.c1, "secret.env") {
		t.Fatal("rig: the second write did not reuse the first one's blocks; the test proves nothing")
	}
	holders := []volimg.CommitRef{r.g0, r.c1, r.c2, c4}
	before := map[string]int{}
	for _, c := range holders {
		before[c.CommitID] = r.markerUnits(c)
	}
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: c3, Base: r.c2}}, Holders: holders})
	r.must(err)
	t.Logf("marker units %v; units=%d applied=%v holders=%+v", before, res.Units, res.Applied, res.Holders)
	if res.Units == 0 || res.Applied {
		t.Fatalf("units=%d applied=%v, want c3's units found and nothing applied", res.Units, res.Applied)
	}
	for _, c := range []volimg.CommitRef{r.c1, c4} {
		if h := holderOf(res, c.CommitID); h == nil || !liveAt(h, "secret.env") {
			t.Fatalf("holder %s: %+v, want secret.env live", c.CommitID, h)
		}
	}
	if h := holderOf(res, r.c2.CommitID); h == nil || h.Residue == 0 || len(h.Live) != 0 {
		t.Fatalf("c2: %+v, want residue only", h)
	}
	for _, h := range res.Holders {
		if h.ImageSha != "" {
			t.Fatalf("holder %s got a scrubbed image in a refused run", h.CommitID)
		}
	}
	for _, c := range holders {
		if n := r.markerUnits(c); n != before[c.CommitID] {
			t.Fatalf("%s: %d marker units after a refused run, %d before", c.CommitID, n, before[c.CommitID])
		}
	}
}

// A version whose only file data is a copy of what its base serves in a file
// has nothing to redact: the run names it, its base and the oldest holder
// that serves the content in a file (holders come oldest first), and applies
// nothing. A version that copies content another named version wrote is
// covered by that version: it is no such case.
func TestRedactRefusesAVersionWithNothingToRedact(t *testing.T) {
	r := newRedactRig(t)
	cp := r.mutate(r.g0, MutateOp{Op: "copy", Src: "/keep/a", Dst: "/keep/a.bak"})
	gone := r.mutate(cp, MutateOp{Op: "remove", Path: "/keep/a.bak"})
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: cp, Base: r.g0}}, Holders: []volimg.CommitRef{r.g0, gone}})
	r.must(err)
	no := nothingOf(t, res)
	if res.Applied || res.Units != 0 || len(no) != 1 || no[0].CommitID != cp.CommitID || no[0].BaseID != r.g0.CommitID || no[0].AddedBy != r.g0.CommitID || no[0].Units == 0 {
		t.Fatalf("applied=%v units=%d nothing=%+v, want %s named with base and adder %s and nothing applied", res.Applied, res.Units, no, cp.CommitID, r.g0.CommitID)
	}
	for _, h := range res.Holders {
		if h.ImageSha != "" {
			t.Fatalf("holder %s got a scrubbed image in a refused run", h.CommitID)
		}
	}

	// c1 wrote the secret; cs copies it. cs alone wrote nothing its base does
	// not serve, but its copy is c1's content, which the run redacts.
	cs := r.mutate(r.c1, MutateOp{Op: "copy", Src: "/secret.env", Dst: "/b.env"})
	res, err = r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact:  []RedactCommit{{Commit: r.c1, Base: r.g0}, {Commit: cs, Base: r.c1}},
		Holders: []volimg.CommitRef{r.g0, r.c2, r.c3}})
	r.must(err)
	if no := nothingOf(t, res); len(no) != 0 || !res.Applied || res.Units == 0 {
		t.Fatalf("applied=%v units=%d nothing=%+v, want the pair redacted", res.Applied, res.Units, no)
	}
}

// A version that changed only names (a rename keeps the file's blocks) or
// nothing at all (its message only) has no content: the run finds no unit,
// names no holder, refuses nothing and applies.
func TestRedactNamesOnlyVersionsFindNothing(t *testing.T) {
	r := newRedactRig(t)
	mv := r.mutate(r.c3, MutateOp{Op: "move", Src: "/after.txt", Dst: "/renamed.txt"})
	if r.firstOff(mv, "renamed.txt") != r.firstOff(r.c3, "after.txt") {
		t.Fatal("rig: the rename moved the file's blocks; the test proves nothing")
	}
	// A version with its base's image and index (a message-only save).
	id := r.commitID()
	for _, f := range []string{"image.json", "index.bin"} {
		b, err := r.st.GetFile(r.ctx, volimg.CommitDir(r.org, r.vol, r.c3.CommitID)+"/"+f)
		r.must(err)
		r.must(r.st.PutFile(r.ctx, volimg.CommitDir(r.org, r.vol, id)+"/"+f, b))
	}
	same := volimg.CommitRef{CommitID: id, ImageSha: r.c3.ImageSha, IndexSha: r.c3.IndexSha, SizeBytes: r.c3.SizeBytes}
	for _, c := range []RedactCommit{{Commit: mv, Base: r.c3}, {Commit: same, Base: r.c3}} {
		res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
			Redact: []RedactCommit{c}, Holders: []volimg.CommitRef{r.g0, r.c2, r.c3}})
		r.must(err)
		if no := nothingOf(t, res); len(no) != 0 || !res.Applied || res.Units != 0 || len(res.Holders) != 0 {
			t.Fatalf("%s: applied=%v units=%d holders=%+v nothing=%+v, want no content and the run applied", c.Commit.CommitID, res.Applied, res.Units, res.Holders, no)
		}
	}
}
