package metad

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// TestLandDiedBeforeFlipIsSwept: a land stops between staging and flip (its
// metad died): the parent shows nothing of it, its staged rows exist and are
// marked. A different child forked afterwards allocates above them; its land
// sweeps the dead land's rows (none remain: inode, history, pointer, xattr,
// chunk rows, marks, record). A re-run of the dead land then lands it whole.
func TestLandDiedBeforeFlipIsSwept(t *testing.T) {
	for _, by := range []string{"land", "gc"} {
		t.Run(by, func(t *testing.T) { landDiedBeforeFlip(t, by) })
	}
}

func landDiedBeforeFlip(t *testing.T, by string) {
	e := newEnv(t, nil)
	p := e.dial("ls", "P", false, "")
	p.ok(mkdir(root, "base"))
	p.fork("ls-a", "")
	a := e.dial("ls-a", "A", false, "")
	d := a.ok(mkdir(root, "adir")).Inode.Ino
	for i := range 20 {
		r := create(d, fmt.Sprintf("f%02d", i))
		r.Data, r.Size = []byte("a-data"), 6
		a.ok(r)
	}
	x := a.ok(create(root, "ax")).Inode.Ino
	a.ok(wire2.Req{Op: wire2.OSetxattr, Ino: x, Name: "user.k", Data: []byte("v")})
	data := []byte(strings.Repeat("z", 3000))
	putChunk(t, e.http, data)
	cf := a.ok(create(root, "achunky")).Inode.Ino
	a.ok(wire2.Req{Op: wire2.OPublish, Ino: cf, Size: int64(len(data)), Chunks: []string{shaHex(data)}})

	k, err := volKeys(e.kv, e.prefix, "ls", false)
	if err != nil {
		t.Fatal(err)
	}
	var staged []uint64
	testLandAfterStage = func() error {
		mp := k.lstagePre("ls-a")
		b, en := prefixRange(mp)
		r, _ := e.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, en, 0)), nil })
		for _, m := range r.([]KVPair) {
			ino, _, _ := decodeInt(m.Key[len(mp):])
			staged = append(staged, ino)
		}
		if n, err := sweepLands(e.kv, k, ""); n != 0 || err != nil {
			t.Errorf("a sweep during the live land removed %d (%v)", n, err)
		}
		return errors.New("metad died between staging and flip")
	}
	ap := p.landOp("ls-a", wire2.LandApply, "")
	testLandAfterStage = nil
	if ap.Errno == 0 {
		t.Fatal("land should have stopped")
	}
	if len(staged) < 23 {
		t.Fatalf("staged %d inodes", len(staged))
	}
	if p.look(root, "adir") != nil || p.look(root, "ax") != nil {
		t.Fatal("the dead land is visible")
	}
	rows := func() (n int, marks int) {
		b, en := prefixRange(k.p)
		r, _ := e.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, en, 0)), nil })
		for _, kv := range r.([]KVPair) {
			rest := kv.Key[len(k.p):]
			tag, r2, err := decodeStr(rest)
			if err != nil {
				continue
			}
			if tag == "lstage" || tag == "lland" {
				marks++
				continue
			}
			for _, st := range stagedRowTags {
				if tag != st {
					continue
				}
				ino, _, err := decodeInt(r2)
				if err != nil {
					continue
				}
				for _, s := range staged {
					if ino == s {
						n++
					}
				}
			}
		}
		return
	}
	if n, m := rows(); n < len(staged) || m == 0 {
		t.Fatalf("before the sweep: %d staged rows, %d marks", n, m)
	}

	if by == "gc" {
		cut, err := StampAtAge(e.kv, 0)
		if err != nil {
			t.Fatal(err)
		}
		st, err := GC(e.kv, e.prefix, "ls", cut, false)
		if err != nil || st.LandSwept != len(staged) {
			t.Fatalf("gc swept %d of %d (%v)", st.LandSwept, len(staged), err)
		}
		if n, m := rows(); n != 0 || m != 0 {
			t.Fatalf("after gc: %d rows of the dead land, %d marks/records remain", n, m)
		}
	}
	// a different child, forked after the dead land began, lands
	p.fork("ls-b", "")
	b := e.dial("ls-b", "B", false, "")
	bi := b.ok(create(root, "fromb")).Inode.Ino
	for _, s := range staged {
		if bi <= s {
			t.Fatalf("fork after the dead land allocates %d, not above staged %d", bi, s)
		}
	}
	if ap := p.landOp("ls-b", wire2.LandApply, ""); ap.Errno != 0 {
		t.Fatalf("land b %d %s", ap.Errno, ap.Detail)
	}
	if n, m := rows(); n != 0 || m != 0 {
		t.Fatalf("after the sweep: %d rows of the dead land, %d marks/records remain", n, m)
	}
	if p.look(root, "fromb") == nil {
		t.Fatal("land b")
	}

	// the dead land re-run lands whole
	if ap := p.landOp("ls-a", wire2.LandApply, ""); ap.Errno != 0 || !ap.Land.Atomic {
		t.Fatalf("re-run %d %s %+v", ap.Errno, ap.Detail, ap.Land)
	}
	ad := p.look(root, "adir")
	if ad == nil || string(p.look(ad.Ino, "f07").Inline) != "a-data" {
		t.Fatal("re-run content")
	}
	gc := p.ok(wire2.Req{Op: wire2.OGetChunks, Ino: cf})
	if len(gc.Chunks) != 1 || gc.Chunks[0] != shaHex(data) {
		t.Fatalf("chunks after re-run %v", gc.Chunks)
	}
	xs := p.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: x})
	if len(xs.Xattrs) != 1 || !bytes.Equal(xs.Xattrs[0].Value, []byte("v")) {
		t.Fatalf("xattrs after re-run %+v", xs.Xattrs)
	}
	if _, m := rows(); m != 0 {
		t.Fatalf("records after the re-run: %d", m)
	}
}
