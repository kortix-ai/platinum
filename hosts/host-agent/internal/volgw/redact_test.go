package volgw

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The redaction against real pt-volfs images, written the way the files API
// writes them (Gateway.Write and Mutate):
//
//	g0     genesis: keep/a, keep/b (one over a whole 1 MiB block)
//	c1     writes secret.env (the redacted content)
//	c2     removes secret.env: its units are free and keep the bytes (residue)
//	c3     writes after.txt (residue stays where after.txt did not land)
//	rest   a restore of c1 on c3: its image is c1's (live)
//	carry  writes notes.txt on c1: secret.env is unchanged (live)
//
// It proves: the plan names every live holder and its path and scrubs
// nothing; a set that covers the live holders scrubs the rest; no image the
// redaction left (the scrubbed holders and the untouched ones) holds a single
// unit of the secret; every file of a scrubbed holder reads byte for byte as
// before, and the scrubbed image passes fsck.

var redactMarker = []byte("SECRET-MARKER-9f3c1e7a-do-not-keep|")

func redactSecret() []byte {
	return bytes.Repeat(redactMarker, 9000/len(redactMarker)+1)[:9000]
}

type redactRig struct {
	*subRig
	g0, c1, c2, c3, rest, carry volimg.CommitRef
}

func newRedactRig(t *testing.T) *redactRig {
	r := &redactRig{subRig: newSubRig(t, 0)}
	r.g0 = r.genesis(1<<30, func(fs *volimg.Volfs, img *volimg.Layered) {
		mkdirT(r.mergeRig, fs, "keep")
		writeBench(r.mergeRig, fs, img, "keep/a", benchBytes(1, 20000))
		writeBench(r.mergeRig, fs, img, "keep/b", benchBytes(2, 1<<20+5000))
	})
	r.c1 = r.write(r.g0, "secret.env", redactSecret())
	out, err := r.g.Mutate(r.ctx, MutateReq{Org: r.org, Volume: r.vol, Base: r.c1, CommitID: r.commitID(), Ops: []MutateOp{{Op: "remove", Path: "/secret.env"}}})
	r.must(err)
	r.c2 = out.Commit
	r.c3 = r.write(r.c2, "after.txt", benchBytes(3, 3000))
	// A restore: the control plane copies the source commit's image.json and
	// index.bin into the new commit's dir.
	id := r.commitID()
	for _, f := range []string{"image.json", "index.bin"} {
		b, err := r.st.GetFile(r.ctx, volimg.CommitDir(r.org, r.vol, r.c1.CommitID)+"/"+f)
		r.must(err)
		r.must(r.st.PutFile(r.ctx, volimg.CommitDir(r.org, r.vol, id)+"/"+f, b))
	}
	r.rest = volimg.CommitRef{CommitID: id, ImageSha: r.c1.ImageSha, IndexSha: r.c1.IndexSha, SizeBytes: r.c1.SizeBytes}
	r.carry = r.write(r.c1, "notes.txt", []byte("meeting at noon\n"))
	return r
}

func (r *redactRig) write(base volimg.CommitRef, p string, data []byte) volimg.CommitRef {
	out, err := r.g.Write(r.ctx, WriteReq{Org: r.org, Volume: r.vol, Base: base, CommitID: r.commitID(), Path: p, Overwrite: true}, bytes.NewReader(data))
	r.must(err)
	return out.Commit
}

// markerUnits counts the 4 KiB units of a commit's image that hold the marker.
func (r *redactRig) markerUnits(ref volimg.CommitRef) int {
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	l := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	buf := make([]byte, volimg.BlockSize)
	n := 0
	for i := int64(0); i < m.NumBlocks(); i++ {
		if _, hole := m.Block(i); hole {
			continue
		}
		_, err := l.ReadAt(buf, i*volimg.BlockSize)
		r.must(err)
		for k := 0; k < volimg.BlockSize; k += volimg.FSBlockSize {
			if bytes.Contains(buf[k:k+volimg.FSBlockSize], redactMarker[:16]) {
				n++
			}
		}
	}
	return n
}

// fileBytes reads every regular file of a commit by its index extents.
func (r *redactRig) fileBytes(ref volimg.CommitRef) map[string][]byte {
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	l := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	out := map[string][]byte{}
	r.must(idx.Walk(r.ctx, "", func(e *volimg.Entry) bool {
		if e.Type != volimg.TypeFile {
			return true
		}
		b := make([]byte, e.Size)
		for _, x := range e.Extents {
			end := min(x.FileOff+x.Len, e.Size)
			if x.FileOff >= end {
				continue
			}
			_, err := l.ReadAt(b[x.FileOff:end], int64(x.ImageOff))
			r.must(err)
		}
		out[e.Path] = b
		return true
	}))
	return out
}

// putImage puts a scrubbed image.json in place, as the control plane does,
// and returns the commit's new ref.
func (r *redactRig) putImage(ref volimg.CommitRef, h RedactHolder) volimg.CommitRef {
	raw, err := base64.StdEncoding.DecodeString(h.ImageJSON)
	r.must(err)
	if got := volimg.Sum(raw).String(); got != h.ImageSha {
		r.t.Fatalf("image.json of %s hashes to %s, result says %s", h.CommitID, got, h.ImageSha)
	}
	r.must(r.st.PutFile(r.ctx, volimg.CommitDir(r.org, r.vol, ref.CommitID)+"/image.json", raw))
	ref.ImageSha = h.ImageSha
	return ref
}

func (r *redactRig) fsck(ref volimg.CommitRef) {
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	fs, err := volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper, RW: true}, volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30))
	r.must(err)
	defer fs.Kill()
	if err := fs.Fsck(); err != nil {
		r.t.Fatalf("fsck of scrubbed %s: %v", ref.CommitID, err)
	}
}

func holderOf(res *RedactResult, id string) *RedactHolder {
	for i := range res.Holders {
		if res.Holders[i].CommitID == id {
			return &res.Holders[i]
		}
	}
	return nil
}

func TestRedactPlanNamesLiveHoldersAndScrubsNothing(t *testing.T) {
	r := newRedactRig(t)
	all := []volimg.CommitRef{r.g0, r.c2, r.c3, r.rest, r.carry}
	before := map[string]int{}
	for _, c := range all {
		before[c.CommitID] = r.markerUnits(c)
	}
	if before[r.g0.CommitID] != 0 || before[r.c2.CommitID] == 0 || before[r.rest.CommitID] == 0 || before[r.carry.CommitID] == 0 {
		t.Fatalf("rig: marker units %v", before)
	}
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: r.c1, Base: r.g0}}, Holders: all})
	r.must(err)
	if res.Applied || res.Units == 0 {
		t.Fatalf("applied=%v units=%d, want a plan with units and nothing applied", res.Applied, res.Units)
	}
	if len(res.Paths) != 1 || strings.Join(res.Paths[0].Paths, ",") != "secret.env" {
		t.Fatalf("paths %+v, want secret.env", res.Paths)
	}
	for _, id := range []string{r.rest.CommitID, r.carry.CommitID} {
		h := holderOf(res, id)
		if h == nil || len(h.Live) != 1 || h.Live[0].Path != "secret.env" || h.Live[0].Owner != "file" {
			t.Fatalf("holder %s: %+v, want secret.env live", id, h)
		}
		if h.ImageSha != "" {
			t.Fatalf("holder %s was scrubbed in a refused run", id)
		}
	}
	if h := holderOf(res, r.c2.CommitID); h == nil || len(h.Live) != 0 || h.Residue == 0 {
		t.Fatalf("c2 (secret removed): %+v, want residue only", h)
	}
	if holderOf(res, r.g0.CommitID) != nil {
		t.Fatal("the genesis holds nothing of c1's content")
	}
	for _, c := range all {
		if n := r.markerUnits(c); n != before[c.CommitID] {
			t.Fatalf("%s: %d marker units after a refused run, %d before", c.CommitID, n, before[c.CommitID])
		}
	}
}

func TestRedactScrubsResidueAndKeepsEveryFile(t *testing.T) {
	r := newRedactRig(t)
	if n := r.markerUnits(r.c2); n == 0 {
		t.Fatal("rig: c2 (secret.env removed) keeps no residue; the test proves nothing")
	}
	files := map[string]map[string][]byte{}
	before := map[string]int{}
	for _, c := range []volimg.CommitRef{r.g0, r.c2, r.c3} {
		files[c.CommitID] = r.fileBytes(c)
		before[c.CommitID] = r.markerUnits(c)
	}
	// The set: c1 and the commits that serve its content live (the restore
	// and the carrier). The carrier's own change (notes.txt) is redacted with
	// it; no holder outside the set has it.
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact:  []RedactCommit{{Commit: r.c1, Base: r.g0}, {Commit: r.rest, Base: r.c3}, {Commit: r.carry, Base: r.c1}},
		Holders: []volimg.CommitRef{r.g0, r.c2, r.c3}})
	r.must(err)
	if !res.Applied {
		t.Fatalf("not applied: %+v", res.Holders)
	}
	scrubbed := map[string]volimg.CommitRef{}
	for _, c := range []volimg.CommitRef{r.c2, r.c3} {
		h := holderOf(res, c.CommitID)
		if h == nil || h.Residue == 0 || len(h.Live) != 0 || h.ImageSha == "" || h.ImageSha == c.ImageSha {
			t.Fatalf("holder %s: %+v, want residue scrubbed into a new image", c.CommitID, h)
		}
		scrubbed[c.CommitID] = r.putImage(c, *h)
	}
	if holderOf(res, r.g0.CommitID) != nil {
		t.Fatal("the genesis was scrubbed")
	}
	for id, ref := range scrubbed {
		if n := r.markerUnits(ref); n != 0 {
			t.Fatalf("scrubbed %s still holds %d marker units", id, n)
		}
		after := r.fileBytes(ref)
		if len(after) != len(files[id]) {
			t.Fatalf("%s: %d files after, %d before", id, len(after), len(files[id]))
		}
		for p, b := range files[id] {
			if !bytes.Equal(after[p], b) {
				t.Fatalf("%s: %s changed", id, p)
			}
		}
		r.fsck(ref)
		t.Logf("holder %s: marker units %d before, 0 after; %d of %d files byte-equal; fsck clean", id, before[id], len(files[id]), len(after))
	}
	if n := r.markerUnits(r.g0); n != 0 {
		t.Fatalf("genesis holds %d marker units", n)
	}
}

// A guest that mounts with data=journal logs file data in the journal. j1
// is the genesis with a copy of the secret in a journal log unit, as such a
// guest leaves it; the holder h keeps that journal. A clean journal's copy is
// zeroed and h's files and fsck stay intact; a journal that still needs
// recovery is live and nothing is scrubbed.
func TestRedactJournalCopy(t *testing.T) {
	for _, clean := range []bool{true, false} {
		r := newRedactRig(t)
		m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, r.g0)
		r.must(err)
		img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
		off := journalLogUnit(t, r.helper, img)
		_, err = img.WriteAt(redactSecret()[:volimg.FSBlockSize], off)
		r.must(err)
		j1 := r.publish(img, r.commitID(), redactIdx(r, r.g0))
		hm, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, j1)
		r.must(err)
		himg := volimg.NewLayered(r.ctx, r.st, r.org, hm, 1<<30)
		if !clean {
			super := journalSuper(t, r.helper, himg)
			var b [4]byte
			binary.BigEndian.PutUint32(b[:], 1)
			_, err = himg.WriteAt(b[:], super+28)
			r.must(err)
		}
		h := r.publish(himg, r.commitID(), redactIdx(r, r.g0))
		if r.markerUnits(h) == 0 {
			t.Fatalf("clean=%v: rig: the holder's journal has no copy", clean)
		}
		files := r.fileBytes(h)
		res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
			Redact: []RedactCommit{{Commit: j1, Base: r.g0}}, Holders: []volimg.CommitRef{r.g0, h}})
		r.must(err)
		if res.JournalUnits == 0 {
			t.Fatalf("clean=%v: no journal unit in the redacted content", clean)
		}
		if holderOf(res, r.g0.CommitID) != nil {
			t.Fatalf("clean=%v: the genesis holds the journal copy", clean)
		}
		hh := holderOf(res, h.CommitID)
		if hh == nil {
			t.Fatalf("clean=%v: the holder holds nothing", clean)
		}
		var journalLive bool
		for _, l := range hh.Live {
			journalLive = journalLive || l.Owner == "journal"
		}
		if !clean {
			if !journalLive || res.Applied || hh.ImageSha != "" {
				t.Fatalf("journal needing recovery: %+v applied=%v, want it live and nothing applied", hh, res.Applied)
			}
			continue
		}
		if hh.Journal == 0 || len(hh.Live) != 0 || !res.Applied {
			t.Fatalf("clean journal: %+v applied=%v, want its copy zeroed", hh, res.Applied)
		}
		ref := r.putImage(h, *hh)
		if n := r.markerUnits(ref); n != 0 {
			t.Fatalf("scrubbed holder still holds %d marker units", n)
		}
		after := r.fileBytes(ref)
		for p, b := range files {
			if !bytes.Equal(after[p], b) {
				t.Fatalf("%s changed", p)
			}
		}
		r.fsck(ref)
	}
}

func TestRedactRefusesInlineData(t *testing.T) {
	r := newRedactRig(t)
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, r.c1)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	sb := make([]byte, 1024)
	_, err = img.ReadAt(sb, 1024)
	r.must(err)
	binary.LittleEndian.PutUint32(sb[0x60:], binary.LittleEndian.Uint32(sb[0x60:])|0x8000)
	_, err = img.WriteAt(sb, 1024)
	r.must(err)
	c := r.publish(img, r.commitID(), redactIdx(r, r.c1))
	_, err = r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Redact: []RedactCommit{{Commit: c, Base: r.g0}}})
	var ae *Error
	if !errors.As(err, &ae) || ae.Code != "ext4_feature_unsupported" {
		t.Fatalf("err %v, want ext4_feature_unsupported", err)
	}
}

func redactIdx(r *redactRig, ref volimg.CommitRef) *volimg.Index {
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	return idx
}

// journalSuper and journalLogUnit find the journal through pt-volfs (the
// journal inode's extents), independently of the code under test.
func journalSuper(t *testing.T, helper string, img *volimg.Layered) int64 {
	ext := journalExtents(t, helper, img)
	for _, x := range ext {
		if x.FileOff == 0 {
			return int64(x.ImageOff)
		}
	}
	t.Fatal("no journal superblock")
	return 0
}

func journalLogUnit(t *testing.T, helper string, img *volimg.Layered) int64 {
	ext := journalExtents(t, helper, img)
	for _, x := range ext {
		if x.Len >= 3*volimg.FSBlockSize {
			return int64(x.ImageOff) + 2*volimg.FSBlockSize
		}
	}
	t.Fatal("no journal log unit")
	return 0
}

func journalExtents(t *testing.T, helper string, img *volimg.Layered) []volimg.Extent {
	sb := make([]byte, 1024)
	if _, err := img.ReadAt(sb, 1024); err != nil {
		t.Fatal(err)
	}
	ino := binary.LittleEndian.Uint32(sb[224:])
	fs, err := volimg.StartVolfs(t.Context(), volimg.VolfsOptions{Helper: helper}, img)
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Kill()
	es, err := fs.IGetN([]uint32{ino})
	if err != nil || len(es) != 1 || es[0] == nil {
		t.Fatalf("journal inode %d: %v", ino, err)
	}
	return es[0].Extents
}
