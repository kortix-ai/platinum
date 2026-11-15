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
// carries one is the same 409, charged to that job. A read of an encrypted
// filesystem's file, or of a small file inline_data may keep in its inode,
// is refused instead of answered with ciphertext or zeros.
func TestTheFilesPathRefusesWhatItCannotHandle(t *testing.T) {
	ctx := context.Background()
	st := volimg.NewMemStore()
	g, err := New(Config{Store: st, Helper: "/nonexistent/pt-volfs", ScratchDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	small := &volimg.Entry{Path: "/small", Size: 100}
	extents := &volimg.Entry{Path: "/data", Size: 100, Extents: []volimg.Extent{{FileOff: 0, ImageOff: 2 * volimg.BlockSize, Len: 4096}}}
	sparse := &volimg.Entry{Path: "/sparse", Size: 1 << 20}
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
		for _, e := range []*volimg.Entry{small, extents, sparse} {
			err := g.readRefusal(ctx, "org", img, e)
			if refused := feature == "encrypt" || feature == "inline_data" && e == small; refused {
				wantExt4Refused(t, feature+" read of "+e.Path, err, feature)
			} else if err != nil {
				t.Fatalf("%s read of %s: %v", feature, e.Path, err)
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

// A small file of a real inline_data filesystem is indexed without extents:
// read by extents it would be zeros. The read is refused instead.
func TestAnInlineFileIsRefusedNotReadAsZeros(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir()})
	r.must(err)
	dir := t.TempDir()
	r.must(os.MkdirAll(filepath.Join(dir, "root"), 0o755))
	r.must(os.WriteFile(filepath.Join(dir, "root", "small.txt"), []byte("kept inside the inode\n"), 0o644))
	raw := filepath.Join(dir, "img")
	cmd := exec.Command("mke2fs", "-q", "-F", "-t", "ext4", "-b", "4096", "-O", "inline_data", "-d", filepath.Join(dir, "root"), raw, "65536k")
	cmd.Env = append(os.Environ(), "MKE2FS_CONFIG=/nonexistent")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Skipf("mke2fs -O inline_data -d: %v %s", err, out)
	}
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
	ops, err := volimg.FullIndex(r.ctx, fs, volimg.VidOf("vc_inline"))
	r.must(err)
	fs.Kill()
	ref := r.publish(img, "vc_inline", mustIndex(r, ops))
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	var e *volimg.Entry
	for _, op := range ops {
		if op.Entry != nil && strings.HasSuffix(op.Entry.Path, "small.txt") {
			e = op.Entry
		}
	}
	if e == nil || len(e.Extents) != 0 || e.Size == 0 {
		t.Fatalf("small.txt indexed as %+v, want a size and no extents (inline)", e)
	}
	var got bytes.Buffer
	r.must(g.Read(r.ctx, r.org, m, e, 0, int64(e.Size), &got))
	if !bytes.Equal(got.Bytes(), make([]byte, e.Size)) {
		t.Fatalf("read by extents gave %q, expected the zeros this refusal exists for", got.Bytes())
	}
	wantExt4Refused(t, "read of the inline file", g.readRefusal(r.ctx, r.org, m, e), "inline_data")
}

func mustIndex(r *mergeRig, ops []volimg.EntryOp) *volimg.Index {
	idx, err := volimg.WriteIndex(r.ctx, r.st, r.org, nil, ops)
	r.must(err)
	return idx
}
