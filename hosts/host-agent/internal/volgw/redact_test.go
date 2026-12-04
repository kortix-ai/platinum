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
// is c1 (secret.env) with a copy of the secret's first unit in a journal log
// unit, as such a guest leaves it; the holder h is the genesis whose journal
// kept that copy (the file is not in h). A clean journal's copy is zeroed and
// h's files and fsck stay intact; a journal that still needs recovery is
// live and nothing is scrubbed.
func TestRedactJournalCopy(t *testing.T) {
	for _, clean := range []bool{true, false} {
		r := newRedactRig(t)
		withJournalCopy := func(from volimg.CommitRef, dirty bool) volimg.CommitRef {
			m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, from)
			r.must(err)
			img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
			off := journalLogUnit(t, r.helper, img)
			_, err = img.WriteAt(redactSecret()[:volimg.FSBlockSize], off)
			r.must(err)
			if dirty {
				super := journalSuper(t, r.helper, img)
				var b [4]byte
				binary.BigEndian.PutUint32(b[:], 1)
				_, err = img.WriteAt(b[:], super+28)
				r.must(err)
			}
			return r.publish(img, r.commitID(), redactIdx(r, from))
		}
		j1 := withJournalCopy(r.c1, false)
		h := withJournalCopy(r.g0, !clean)
		if r.markerUnits(h) == 0 {
			t.Fatalf("clean=%v: rig: the holder's journal has no copy", clean)
		}
		files := r.fileBytes(h)
		res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
			Redact: []RedactCommit{{Commit: j1, Base: r.g0}}, Holders: []volimg.CommitRef{r.g0, h}})
		r.must(err)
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
		if hh.Journal == 0 || res.JournalUnits == 0 || len(hh.Live) != 0 || !res.Applied {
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

// A data=journal guest logs file data in the journal, and a write it
// overwrote before the commit is then only there. jj writes notes2.txt and
// its journal holds two intact transactions: one logged the block bitmap of
// group 0 as c3 has it in place (metadata), one logged a block of notes2.txt
// with other bytes (journalSecret, overwritten since). h removes notes2.txt
// and keeps jj's clean journal. The logged file data is jj's content: h's
// journal copy is zeroed with its residue. The logged metadata is not
// content: c3 serves those bytes in place, is no holder, and the run
// applies.
func TestRedactFindsFileDataInItsJournal(t *testing.T) {
	r := newRedactRig(t)
	j := r.write(r.c3, "notes2.txt", benchBytes(11, volimg.FSBlockSize))
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, j)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	m3, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, r.c3)
	r.must(err)
	c3img := volimg.NewLayered(r.ctx, r.st, r.org, m3, 1<<30)
	bmOff := blockBitmap0(t, c3img)
	meta := make([]byte, volimg.FSBlockSize)
	_, err = c3img.ReadAt(meta, bmOff)
	r.must(err)
	if volimg.IsZero(meta) {
		t.Fatal("rig: c3's block bitmap is all zeros")
	}
	home := uint64(r.firstOff(j, "notes2.txt") / volimg.FSBlockSize)
	writeJbd2Txns(t, r.helper, img, [][]jbd2Logged{
		{{home: uint64(bmOff / volimg.FSBlockSize), data: meta}},
		{{home: home, data: journalSecret()}},
	})
	jj := r.publish(img, r.commitID(), redactIdx(r, j))
	h := r.mutate(jj, MutateOp{Op: "remove", Path: "/notes2.txt"})
	if unitsWith(r, h, journalMarker) == 0 {
		t.Fatal("rig: h's journal lost jj's transaction")
	}
	files := r.fileBytes(h)
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: jj, Base: r.c3}}, Holders: []volimg.CommitRef{r.g0, r.c3, h}})
	r.must(err)
	hh := holderOf(res, h.CommitID)
	if !res.Applied || hh == nil || hh.Journal == 0 || hh.Residue == 0 || len(hh.Live) != 0 {
		t.Fatalf("applied=%v units=%d holders=%+v, want h's journal copy and residue scrubbed", res.Applied, res.Units, res.Holders)
	}
	for _, x := range res.Holders {
		if x.CommitID != h.CommitID {
			t.Fatalf("%s holds jj's content: %+v", x.CommitID, x)
		}
	}
	ref := r.putImage(h, *hh)
	if n := unitsWith(r, ref, journalMarker); n != 0 {
		t.Fatalf("scrubbed h still holds %d units of the logged write", n)
	}
	after := r.fileBytes(ref)
	for p, b := range files {
		if !bytes.Equal(after[p], b) {
			t.Fatalf("%s changed", p)
		}
	}
	r.fsck(ref)
}

// A data=journal guest that overwrote a base file and then removed it, both
// before the commit: the new bytes are only in the journal, logged for a
// block that the base's after.txt used and jj freed. They are jj's content
// although no file of jj covers that block: h keeps jj's clean journal and
// gets that copy zeroed.
func TestRedactFindsALoggedWriteToAFileItRemoved(t *testing.T) {
	r := newRedactRig(t)
	home := uint64(r.firstOff(r.c3, "after.txt") / volimg.FSBlockSize)
	j := r.mutate(r.c3, MutateOp{Op: "remove", Path: "/after.txt"})
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, j)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	writeJbd2Txns(t, r.helper, img, [][]jbd2Logged{{{home: home, data: removedSecret()}}})
	jj := r.publish(img, r.commitID(), redactIdx(r, j))
	h := r.mutate(jj, MutateOp{Op: "remove", Path: "/keep/a"})
	if unitsWith(r, h, removedMarker) == 0 {
		t.Fatal("rig: h's journal lost jj's transaction")
	}
	files := r.fileBytes(h)
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: jj, Base: r.c3}}, Holders: []volimg.CommitRef{r.g0, r.c3, h}})
	r.must(err)
	hh := holderOf(res, h.CommitID)
	if !res.Applied || res.Units == 0 || hh == nil || hh.Journal == 0 || len(hh.Live) != 0 {
		t.Fatalf("applied=%v units=%d holders=%+v, want the logged write as jj's content and h's journal copy scrubbed", res.Applied, res.Units, res.Holders)
	}
	ref := r.putImage(h, *hh)
	if n := unitsWith(r, ref, removedMarker); n != 0 {
		t.Fatalf("scrubbed h still holds %d units of the logged write", n)
	}
	after := r.fileBytes(ref)
	for p, b := range files {
		if !bytes.Equal(after[p], b) {
			t.Fatalf("%s changed", p)
		}
	}
	r.fsck(ref)
}

// A transaction the base's journal already logged is not the version's
// content. jj logs a write to notes2.txt (journalSecret, overwritten since);
// k writes other.txt on jj and keeps jj's clean journal as it is. k's journal
// copy equals jj's at the same offset, where no file of jj lies: redacting k
// counts other.txt's one unit, and jj, whose journal logged the write, holds
// nothing of k's.
func TestRedactLeavesOutATransactionItsBaseLogged(t *testing.T) {
	r := newRedactRig(t)
	j := r.write(r.c3, "notes2.txt", benchBytes(11, volimg.FSBlockSize))
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, j)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	home := uint64(r.firstOff(j, "notes2.txt") / volimg.FSBlockSize)
	writeJbd2Txns(t, r.helper, img, [][]jbd2Logged{{{home: home, data: journalSecret()}}})
	jj := r.publish(img, r.commitID(), redactIdx(r, j))
	k := r.write(jj, "other.txt", benchBytes(12, 3000))
	if unitsWith(r, k, journalMarker) == 0 {
		t.Fatal("rig: k's journal lost jj's transaction")
	}
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: k, Base: jj}}, Holders: []volimg.CommitRef{r.g0, r.c3, jj}})
	r.must(err)
	if !res.Applied || res.Units != 1 || res.JournalUnits != 0 || len(res.Holders) != 0 || len(res.Nothing) != 0 {
		t.Fatalf("applied=%v units=%d journalUnits=%d holders=%+v nothing=%+v, want other.txt's one unit, held by no version", res.Applied, res.Units, res.JournalUnits, res.Holders, res.Nothing)
	}
}

var journalMarker = []byte("JOURNAL-ONLY-WRITE-41b7e2c9|")

func journalSecret() []byte {
	return bytes.Repeat(journalMarker, volimg.FSBlockSize/len(journalMarker)+1)[:volimg.FSBlockSize]
}

var removedMarker = []byte("LOGGED-THEN-REMOVED-5c0d9a13|")

func removedSecret() []byte {
	return bytes.Repeat(removedMarker, volimg.FSBlockSize/len(removedMarker)+1)[:volimg.FSBlockSize]
}

// unitsWith counts the 4 KiB units of a commit's image that hold marker.
func unitsWith(r *redactRig, ref volimg.CommitRef, marker []byte) int {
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
			if bytes.Contains(buf[k:k+volimg.FSBlockSize], marker[:16]) {
				n++
			}
		}
	}
	return n
}

// blockBitmap0 is the image offset of block group 0's block bitmap, read
// from the group descriptor table.
func blockBitmap0(t *testing.T, img *volimg.Layered) int64 {
	le := binary.LittleEndian
	sb := make([]byte, 1024)
	if _, err := img.ReadAt(sb, 1024); err != nil {
		t.Fatal(err)
	}
	bs := uint64(1024) << le.Uint32(sb[24:])
	desc := make([]byte, 64)
	if _, err := img.ReadAt(desc, int64((uint64(le.Uint32(sb[20:]))+1)*bs)); err != nil {
		t.Fatal(err)
	}
	blk := uint64(le.Uint32(desc[0:]))
	if le.Uint32(sb[0x60:])&0x80 != 0 && le.Uint16(sb[0xFE:]) >= 64 { // 64bit descriptors
		blk |= uint64(le.Uint32(desc[0x20:])) << 32
	}
	return int64(blk * bs)
}

type jbd2Logged struct {
	home uint64
	data []byte
}

// writeJbd2Txns writes transactions into img's journal log, one after the
// other from 8 blocks past s_first, in the on-disk format of
// include/linux/jbd2.h: per transaction a descriptor block (header, one tag
// per logged block: the first carries the journal uuid, the last
// JBD2_FLAG_LAST_TAG), the logged blocks, and a commit block of the same
// sequence. The journal superblock is not touched: the log stays clean.
func writeJbd2Txns(t *testing.T, helper string, img *volimg.Layered, txns [][]jbd2Logged) {
	at := map[uint64]int64{}
	for _, x := range journalExtents(t, helper, img) {
		for k := uint64(0); k*volimg.FSBlockSize < x.Len; k++ {
			at[x.FileOff/volimg.FSBlockSize+k] = int64(x.ImageOff + k*volimg.FSBlockSize)
		}
	}
	be := binary.BigEndian
	js := make([]byte, 1024)
	if _, err := img.ReadAt(js, at[0]); err != nil {
		t.Fatal(err)
	}
	if be.Uint32(js[0:]) != 0xC03B3998 || be.Uint32(js[12:]) != volimg.FSBlockSize {
		t.Fatalf("rig: journal superblock magic %x block size %d", be.Uint32(js[0:]), be.Uint32(js[12:]))
	}
	incompat := be.Uint32(js[40:])
	is64, csum2, csum3 := incompat&0x2 != 0, incompat&0x8 != 0, incompat&0x10 != 0
	t.Logf("journal: first %d maxlen %d incompat %#x", be.Uint32(js[20:]), be.Uint32(js[16:]), incompat)
	put := func(l uint64, b []byte) {
		off, ok := at[l]
		if !ok {
			t.Fatalf("rig: journal block %d is not mapped", l)
		}
		if _, err := img.WriteAt(b, off); err != nil {
			t.Fatal(err)
		}
	}
	l := uint64(be.Uint32(js[20:])) + 8
	seq := be.Uint32(js[24:]) + 100
	for _, txn := range txns {
		d := make([]byte, volimg.FSBlockSize)
		be.PutUint32(d[0:], 0xC03B3998)
		be.PutUint32(d[4:], 1)
		be.PutUint32(d[8:], seq)
		o := 12
		for i, x := range txn {
			flags := uint32(0)
			if i > 0 {
				flags |= 2 // JBD2_FLAG_SAME_UUID
			}
			if i == len(txn)-1 {
				flags |= 8 // JBD2_FLAG_LAST_TAG
			}
			be.PutUint32(d[o:], uint32(x.home))
			switch {
			case csum3: // journal_block_tag3_t
				be.PutUint32(d[o+4:], flags)
				be.PutUint32(d[o+8:], uint32(x.home>>32))
				o += 16
			default: // journal_block_tag_t
				be.PutUint16(d[o+6:], uint16(flags))
				n := 8
				if is64 {
					be.PutUint32(d[o+8:], uint32(x.home>>32))
					n = 12
				}
				if csum2 {
					n += 2
				}
				o += n
			}
			if i == 0 {
				copy(d[o:], js[48:64])
				o += 16
			}
		}
		put(l, d)
		for _, x := range txn {
			l++
			put(l, x.data)
		}
		l++
		c := make([]byte, volimg.FSBlockSize)
		be.PutUint32(c[0:], 0xC03B3998)
		be.PutUint32(c[4:], 2)
		be.PutUint32(c[8:], seq)
		put(l, c)
		l++
		seq++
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
