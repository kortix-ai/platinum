package volgw

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// ext4Bits are the superblock feature bits of each feature the host does not
// handle: [compat, incompat].
var ext4Bits = map[string][2]uint32{
	"fast_commit": {0x400, 0},
	"inline_data": {0, 0x8000},
	"encrypt":     {0, 0x10000},
	"casefold":    {0, 0x20000},
}

// superBlock0 is image block 0 holding an ext4 superblock with these extra
// feature bits (on top of has_journal, filetype, extent).
func superBlock0(compat, incompat uint32) []byte {
	b := make([]byte, volimg.BlockSize)
	sb := b[1024:]
	binary.LittleEndian.PutUint16(sb[0x38:], 0xEF53)
	binary.LittleEndian.PutUint32(sb[0x5C:], 0x4|compat)
	binary.LittleEndian.PutUint32(sb[0x60:], 0x2|0x40|incompat)
	return b
}

func ext4Image(t *testing.T, st volimg.BlockStore, feature string) *volimg.ImageMap {
	t.Helper()
	bits := ext4Bits[feature]
	sha, _, err := st.Put(context.Background(), "org", superBlock0(bits[0], bits[1]))
	if err != nil {
		t.Fatal(err)
	}
	m, _ := volimg.NewEmptyMap(4*volimg.BlockSize, volimg.FSInfo{Type: "ext4", BlockSize: 4096}).With(map[int64]string{0: sha})
	return m
}

func wantExt4Refused(t *testing.T, what string, err error, feature string) *Error {
	t.Helper()
	var ae *Error
	if !errors.As(err, &ae) || ae.Status != 409 || ae.Code != "ext4_feature_unsupported" || ae.Extra["retryable"] != false || !strings.Contains(ae.Msg, feature) {
		t.Fatalf("%s: %v, want a 409 ext4_feature_unsupported naming %s, not retryable", what, err, feature)
	}
	return ae
}

// A file write, an upload and a merge open the head read-write: on an image
// carrying inline_data, encrypt or casefold that is a 409 naming the feature,
// never retried; fast_commit opens as any other image. A merge whose side
// carries one is the same 409, charged to that job.
func TestTheFilesPathRefusesWhatItCannotHandle(t *testing.T) {
	ctx := context.Background()
	st := volimg.NewMemStore()
	g, err := New(Config{Store: st, Helper: "/nonexistent/pt-volfs", ScratchDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	for feature := range ext4Bits {
		img := ext4Image(t, st, feature)
		_, err := g.openOn(ctx, "org", "vol", volimg.CommitRef{CommitID: "vc_base"}, img, nil, "vc_new")
		if feature == "fast_commit" {
			var ae *Error
			if err == nil || errors.As(err, &ae) {
				t.Fatalf("fast_commit: %v, want the helper's own failure (it does not exist here)", err)
			}
		} else {
			wantExt4Refused(t, feature+" read-write open", err, feature)
			ae := wantExt4Refused(t, feature+" side", jobFailed("vj_side", fmt.Errorf("side image: %w", volimg.FilesRefusal([]string{feature}))), feature)
			if ae.Extra["failedJobId"] != "vj_side" {
				t.Fatalf("%s side: %v, want it charged to vj_side", feature, ae.Extra)
			}
		}
	}
}

// fixSuperCsum recomputes a metadata_csum superblock's checksum after an edit.
func fixSuperCsum(sb []byte) {
	sum := ^crc32.Checksum(sb[:0x3FC], crc32.MakeTable(crc32.Castagnoli))
	binary.LittleEndian.PutUint32(sb[0x3FC:], sum)
}

// turnOn sets a feature's bit in img's superblock, as a guest's tune2fs does.
func turnOn(r *mergeRig, img *volimg.Layered, feature string) {
	sb := make([]byte, 1024)
	_, err := img.ReadAt(sb, 1024)
	r.must(err)
	bits := ext4Bits[feature]
	binary.LittleEndian.PutUint32(sb[0x5C:], binary.LittleEndian.Uint32(sb[0x5C:])|bits[0])
	binary.LittleEndian.PutUint32(sb[0x60:], binary.LittleEndian.Uint32(sb[0x60:])|bits[1])
	if feature == "casefold" {
		binary.LittleEndian.PutUint16(sb[0x27C:], 1) // s_encoding: utf8
	}
	fixSuperCsum(sb)
	_, err = img.WriteAt(sb, 1024)
	r.must(err)
}

// A drive merge of a side whose guest turned on inline_data or casefold is
// refused (the head would get zeros for a file kept in its inode, a delete
// for a renamed case), as is any merge into a head that carries one: a 409
// naming it, the side's charged to its job. A side without them merges.
func TestAMergeOfAnUnhandledExt4IsRefusedAndCharged(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	head := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a.txt", []byte("head\n"))
	})
	for _, feature := range []string{"inline_data", "casefold", ""} {
		side := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
			writeBench(r, fs, img, "b.txt", benchBytes(1, 5000))
			if feature != "" {
				turnOn(r, img, feature)
			}
		})
		_, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
			Jobs: []MergeJob{{JobID: "vj_" + feature, Side: side, Base: head, KeepBoth: true}}})
		if feature == "" {
			r.must(err)
			continue
		}
		if ae := wantExt4Refused(t, feature+" side merge", err, feature); ae.Extra["failedJobId"] != "vj_"+feature {
			t.Fatalf("%s: %v, want it charged to its job", feature, ae.Extra)
		}
		// The same side as a head: the merge's read-write open refuses it.
		_, err = g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: side, NewCommitID: r.commitID(),
			Jobs: []MergeJob{{JobID: "vj_other", Side: head, Base: head, KeepBoth: true}}})
		wantExt4Refused(t, feature+" head merge", err, feature)
	}
}

// realImage is a commit of a real filesystem mke2fs made from root with these
// features; edit (debugfs -w commands) runs on it before it is indexed.
func realImage(t *testing.T, r *mergeRig, features string, files map[string]int, edit ...string) (volimg.CommitRef, map[string]*volimg.Entry) {
	t.Helper()
	return realImageOf(t, r, "65536k", features, files, edit...)
}

// realImageOf is realImage of a filesystem size big (mke2fs's size argument).
func realImageOf(t *testing.T, r *mergeRig, size, features string, files map[string]int, edit ...string) (volimg.CommitRef, map[string]*volimg.Entry) {
	t.Helper()
	dir := t.TempDir()
	root := filepath.Join(dir, "root")
	for p, n := range files {
		r.must(os.MkdirAll(filepath.Dir(filepath.Join(root, p)), 0o755))
		r.must(os.WriteFile(filepath.Join(root, p), benchBytes(n, n), 0o644))
	}
	raw := filepath.Join(dir, "img")
	cmd := exec.Command("mke2fs", "-q", "-F", "-t", "ext4", "-b", "4096", "-O", features, "-d", root, raw, size)
	cmd.Env = append(os.Environ(), "MKE2FS_CONFIG=/nonexistent")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mke2fs -O %s -d: %v %s", features, err, out)
	}
	for _, c := range edit {
		if out, err := exec.Command("debugfs", "-w", "-R", c, raw).CombinedOutput(); err != nil {
			t.Fatalf("debugfs %s: %v %s", c, err, out)
		}
	}
	return imageFile(r, raw)
}

// imageFile is a commit of the filesystem in the file raw.
func imageFile(r *mergeRig, raw string) (volimg.CommitRef, map[string]*volimg.Entry) {
	r.t.Helper()
	b, err := os.ReadFile(raw)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, volimg.NewEmptyMap(int64(len(b)), volimg.FSInfo{Type: "ext4", BlockSize: 4096}), 1<<30)
	zero := make([]byte, volimg.BlockSize)
	for off := 0; off < len(b); off += volimg.BlockSize {
		if blk := b[off : off+volimg.BlockSize]; !bytes.Equal(blk, zero) {
			_, err := img.WriteAt(blk, int64(off))
			r.must(err)
		}
	}
	fs, err := volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper}, img)
	r.must(err)
	id := r.commitID()
	ops, err := volimg.FullIndex(r.ctx, fs, volimg.VidOf(id))
	r.must(err)
	fs.Kill()
	ents := map[string]*volimg.Entry{}
	for _, op := range ops {
		if op.Entry != nil {
			ents[op.Entry.Path] = op.Entry
		}
	}
	return r.publish(img, id, mustIndex(r, ops)), ents
}

func readAll(r *mergeRig, g *Gateway, ref volimg.CommitRef, e *volimg.Entry) ([]byte, error) {
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	var b bytes.Buffer
	err = g.Read(r.ctx, r.org, m, e, 0, int64(e.Size), &b)
	return b.Bytes(), err
}

// A small file a real inline_data filesystem keeps inside its inode is
// indexed without extents: read by them it was zeros. Read refuses it, by
// name; a file with extents on the same filesystem reads as written, and an
// inline directory lists every entry (the index walks it in full).
func TestAnInlineFileIsRefusedNotReadAsZeros(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir()})
	r.must(err)
	ref, ents := realImage(t, r, "inline_data", map[string]int{"small/a": 22, "small/b": 9, "big": 20000})
	a, big := ents["small/a"], ents["big"]
	if a == nil || len(a.Extents) != 0 || a.Size != 22 || big == nil || len(big.Extents) == 0 {
		t.Fatalf("indexed as %+v and %+v, want small/a inline and big with extents", a, big)
	}
	_, err = readAll(r, g, ref, a)
	wantExt4Refused(t, "read of the inline file", err, "inline_data")
	got, err := readAll(r, g, ref, big)
	r.must(err)
	if !bytes.Equal(got, benchBytes(20000, 20000)) {
		t.Fatal("the file with extents read wrong")
	}
	l, err := g.List(r.ctx, r.org, r.vol, ref, "small", false, 100, "")
	r.must(err)
	if len(l.Entries) != 2 {
		t.Fatalf("the inline directory lists %d entries, want 2: %+v", len(l.Entries), l.Entries)
	}
}

// An encrypted file's bytes are ciphertext: a read of it is refused by name;
// a plain file of the same filesystem reads as written.
func TestAnEncryptedFileIsRefusedNotReadAsCiphertext(t *testing.T) {
	r := newMergeRig(t, 0)
	if _, err := exec.LookPath("debugfs"); err != nil {
		t.Skip("debugfs is not installed")
	}
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir()})
	r.must(err)
	ref, ents := realImage(t, r, "encrypt", map[string]int{"secret/f": 5000, "open/f": 5000},
		"sif /secret flags 0x80800", "sif /secret/f flags 0x80800")
	_, err = readAll(r, g, ref, ents["secret/f"])
	wantExt4Refused(t, "read of the encrypted file", err, "encrypt")
	got, err := readAll(r, g, ref, ents["open/f"])
	r.must(err)
	if !bytes.Equal(got, benchBytes(5000, 5000)) {
		t.Fatal("a plain file read wrong")
	}
}

func mustIndex(r *mergeRig, ops []volimg.EntryOp) *volimg.Index {
	idx, err := volimg.WriteIndex(r.ctx, r.st, r.org, nil, ops)
	r.must(err)
	return idx
}

// A sub_path image derived over a head that keeps one small file inside its
// inode builds: that file is left out (never zeros), the folder's other files
// are in it as written, and the derivation does not fail.
func TestASubPathImageOverAnInlineFileLeavesItOut(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	head, _ := realImageOf(t, r, "1048576k", "inline_data", map[string]int{"keep/small": 22, "keep/big": 20000, "other/x": 9000}) // a sub_path image is a whole GiB
	_, err = g.MkEmpty(r.ctx, 1)
	r.must(err)
	res, err := g.SubImage(r.ctx, SubImageReq{VolumeID: r.vol, OrgID: r.org, Commit: head, SubPath: "keep", MaxBytes: 1 << 30})
	if err != nil {
		t.Fatalf("the derivation failed on the inline file: %v", err)
	}
	ref := volimg.CommitRef{CommitID: head.CommitID, ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes, SubPath: "keep"}
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	if _, ok, err := idx.Lookup(r.ctx, "small"); err != nil || ok {
		t.Fatalf("the inline file is in the derived image (%v)", err)
	}
	e, ok, err := idx.Lookup(r.ctx, "big")
	if err != nil || !ok {
		t.Fatalf("big is not in the derived image (%v)", err)
	}
	got, err := readAll(r, g, ref, e)
	r.must(err)
	if !bytes.Equal(got, benchBytes(20000, 20000)) {
		t.Fatal("big differs in the derived image")
	}
}
