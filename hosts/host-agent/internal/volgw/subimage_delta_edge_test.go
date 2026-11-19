package volgw

import (
	"errors"
	"strings"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func xa(kv ...string) []byte {
	var b []byte
	for i := 0; i+1 < len(kv); i += 2 {
		b = append(b, kv[i]...)
		b = append(b, 0)
		b = append(b, byte(len(kv[i+1])), byte(len(kv[i+1])>>8))
		b = append(b, kv[i+1]...)
	}
	return b
}

type deltaStep struct {
	name   string
	change func(r *subRig, fs *volimg.Volfs, img *volimg.Layered)
}

func runDeltaChain(t *testing.T, steps []deltaStep) {
	r := newSubRig(t, 0)
	r.g.subDeltaCheckEvery = 1
	p := subGenesis(r.mergeRig, true)
	pSub := r.derive(r.g, p, nil)
	for i, st := range steps {
		h := r.side(p, func(fs *volimg.Volfs, img *volimg.Layered) { st.change(r, fs, img) })
		mark := r.mark()
		got, err := r.g.SubImage(r.ctx, subReq(r.mergeRig, h, fromOf(p, pSub)))
		if err != nil {
			t.Fatalf("step %d %s: %v", i, st.name, err)
		}
		delta := r.logged(mark, " delta from="+p.CommitID)
		gotDesc := describeTree(r.mergeRig, h, got)
		dir := volimg.SubDir(r.org, r.vol, h.CommitID, "a")
		imgB, err := r.st.GetFile(r.ctx, dir+"/image.json")
		r.must(err)
		ixB, err := r.st.GetFile(r.ctx, dir+"/index.bin")
		r.must(err)
		r.forget(h)
		plain := r.derive(r.g, h, nil)
		want := describeTree(r.mergeRig, h, plain)
		if want != gotDesc {
			t.Errorf("step %d %s (delta=%v): differs from a build:\n%s", i, st.name, delta, lineDiff(want, gotDesc))
		}
		if r.logged(mark, "diverged") {
			t.Errorf("step %d %s: a correct delta was reported diverged", i, st.name)
		}
		if got.ContentBytes != plain.ContentBytes {
			t.Errorf("step %d %s: content %d vs build %d", i, st.name, got.ContentBytes, plain.ContentBytes)
		}
		r.must(r.st.PutFile(r.ctx, dir+"/index.bin", ixB))
		r.must(r.st.PutFile(r.ctx, dir+"/image.json", imgB))
		p, pSub = h, got
	}
}

func at(n int64) volimg.Attrs {
	return volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000 + n, CtimeNs: 1_700_000_000_000_000_000 + n}
}

// Delta derivations of edits the random chain does not make: xattrs on files,
// folders and the root, fifos, long names, deep paths, type swaps both ways,
// a folder replaced by a symlink to itself, rename then re-create, zero-filled
// and emptied files, whole deep trees removed.
func TestSubImageDeltaEdgeCases(t *testing.T) {
	long := strings.Repeat("L", 255)
	runDeltaChain(t, []deltaStep{
		{"xattr added to a file and a dir", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			a := at(1)
			_, err := fs.SetAttr("a/f001", a, true, xa("user.k", "v1", "user.z", "zz"))
			r.must(err)
			a.Mode = 0o755
			_, err = fs.SetAttr("a/d", a, true, xa("user.dir", "D"))
			r.must(err)
		}},
		{"xattr changed on file, removed on dir", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			a := at(2)
			_, err := fs.SetAttr("a/f001", a, true, xa("user.k", "v2"))
			r.must(err)
			a.Mode = 0o755
			_, err = fs.SetAttr("a/d", a, true, nil)
			r.must(err)
		}},
		{"root folder xattr and mode", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			a := at(3)
			a.Mode = 0o700
			_, err := fs.SetAttr("a", a, true, xa("user.root", "R"))
			r.must(err)
		}},
		{"fifo created, long name, deep path", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			a := at(4)
			a.Mode = syscall.S_IFIFO | 0o640
			_, err := fs.Mknod("a/pipe", a)
			r.must(err)
			writeBench(r.mergeRig, fs, img, "a/"+long, benchBytes(11, 777))
		}},
		{"deep path", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			p := "a"
			for i := 0; i < 12; i++ {
				p += "/n"
				mkdirT(r.mergeRig, fs, p)
			}
			writeBench(r.mergeRig, fs, img, p+"/leaf", benchBytes(12, 999))
		}},
		{"fifo replaced by file, file by fifo", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			r.must(fs.Remove("a/pipe", false))
			writeBench(r.mergeRig, fs, img, "a/pipe", benchBytes(13, 100))
			r.must(fs.Remove("a/f002", false))
			a := at(5)
			a.Mode = syscall.S_IFIFO | 0o600
			_, err := fs.Mknod("a/f002", a)
			r.must(err)
		}},
		{"dir replaced by a symlink to itself", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			r.must(fs.Remove("a/d", true))
			_, err := fs.Symlink("a/d", "d", at(6))
			r.must(err)
		}},
		{"symlink replaced by a dir with contents", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			r.must(fs.Remove("a/d", false))
			mkdirT(r.mergeRig, fs, "a/d")
			writeBench(r.mergeRig, fs, img, "a/d/again", benchBytes(14, 4321))
		}},
		{"rename then re-create at the old path", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			r.must(fs.Rename("a/f003", "a/f003.moved"))
			writeBench(r.mergeRig, fs, img, "a/f003", benchBytes(15, 1234))
		}},
		{"zero-filled (sparse-looking) file and truncate to 0", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			writeBench(r.mergeRig, fs, img, "a/zeros", make([]byte, 3<<20+5))
			r.must(fs.Remove("a/f004", false))
			writeBench(r.mergeRig, fs, img, "a/f004", nil)
		}},
		{"deep tree removed whole", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			r.must(fs.Remove("a/n", true))
		}},
		{"dir turned to file with same name as removed tree's sibling", func(r *subRig, fs *volimg.Volfs, img *volimg.Layered) {
			r.must(fs.Remove("a/d", true))
			writeBench(r.mergeRig, fs, img, "a/d", benchBytes(16, 50))
			mkdirT(r.mergeRig, fs, "a/d-x")
			writeBench(r.mergeRig, fs, img, "a/d-x/k", benchBytes(17, 60))
		}},
	})
}

// The size cap at its exact boundary: a delta allows content == max (as a
// build does) and refuses content == max+1 the way a build does.
func TestSubImageDeltaCapBoundary(t *testing.T) {
	r := newSubRig(t, 0)
	p := subGenesis(r.mergeRig, true)
	pSub := r.derive(r.g, p, nil)
	h := r.side(p, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r.mergeRig, fs, img, "a/f005", benchBytes(21, 10_000))
	})
	plain := r.derive(r.g, h, nil)
	r.forget(h)
	for _, c := range []struct {
		max  int64
		fail bool
	}{{plain.ContentBytes, false}, {plain.ContentBytes - 1, true}} {
		req := subReq(r.mergeRig, h, fromOf(p, pSub))
		req.MaxBytes = c.max
		res, err := r.g.SubImage(r.ctx, req)
		var ae *Error
		isTooLarge := errors.As(err, &ae) && ae.Code == "sub_path_too_large"
		if c.fail != isTooLarge {
			t.Errorf("max=%d (content %d): err=%v res=%v", c.max, plain.ContentBytes, err, res)
		}
		r.forget(h)
		// The build agrees.
		_, berr := r.g.SubImage(r.ctx, subReq2(r, h, c.max))
		bTooLarge := errors.As(berr, &ae) && ae.Code == "sub_path_too_large"
		if bTooLarge != isTooLarge {
			t.Errorf("max=%d: delta tooLarge=%v, build tooLarge=%v", c.max, isTooLarge, bTooLarge)
		}
		r.forget(h)
	}
}

func subReq2(r *subRig, c volimg.CommitRef, max int64) SubImageReq {
	q := subReq(r.mergeRig, c, nil)
	q.MaxBytes = max
	return q
}

// A wrong earlier image (From names commit p, its image is of an older
// commit q: any image that does not hold what its commit holds) would carry
// its difference into every delta derived from it. The sampled check (here
// every delta) compares the delta with its commit and builds it whole
// instead.
func TestSubImageDeltaCatchesAWrongEarlierImage(t *testing.T) {
	r := newSubRig(t, 0)
	r.g.subDeltaCheckEvery = 1
	q := subGenesis(r.mergeRig, true)
	qSub := r.derive(r.g, q, nil)
	p := r.side(q, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r.mergeRig, fs, img, "a/only-in-p", benchBytes(31, 2000))
	})
	h := r.side(p, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r.mergeRig, fs, img, "a/f006", benchBytes(32, 3000))
	})
	bad := *qSub // q's image presented as p's
	mark := r.mark()
	got, err := r.g.SubImage(r.ctx, subReq(r.mergeRig, h, fromOf(p, &bad)))
	r.must(err)
	if !r.logged(mark, "diverged from its commit") {
		t.Fatalf("the wrong earlier image went unnoticed: %v", r.logs[mark:])
	}
	gotDesc := describeTree(r.mergeRig, h, got)
	r.forget(h)
	if want := describeTree(r.mergeRig, h, r.derive(r.g, h, nil)); want != gotDesc {
		t.Fatalf("differs from a build:\n%s", lineDiff(want, gotDesc))
	}
}

// A delta the check refuses is never published at the commit's key: when the
// whole build that replaces it fails too (here the cap: the delta, missing a
// file, fits; the commit's folder does not), the next request finds nothing
// cached there and builds the folder, instead of serving the diverged image.
func TestSubImageDivergedDeltaIsNeverCached(t *testing.T) {
	r := newSubRig(t, 0)
	r.g.subDeltaCheckEvery = 1
	q := subGenesis(r.mergeRig, true)
	qSub := r.derive(r.g, q, nil)
	p := r.side(q, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r.mergeRig, fs, img, "a/only-in-p", benchBytes(31, 2000))
	})
	h := r.side(p, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r.mergeRig, fs, img, "a/f006", benchBytes(32, 3000))
	})
	plain := r.derive(r.g, h, nil)
	want := describeTree(r.mergeRig, h, plain)
	r.forget(h)
	bad := *qSub // q's image presented as p's
	req := subReq(r.mergeRig, h, fromOf(p, &bad))
	req.MaxBytes = plain.ContentBytes - 1000
	mark := r.mark()
	if _, err := r.g.SubImage(r.ctx, req); err == nil {
		t.Fatal("the whole build over the cap succeeded")
	}
	if !r.logged(mark, "diverged from its commit") {
		t.Fatalf("the wrong earlier image went unnoticed: %v", r.logs[mark:])
	}
	if res, err := r.g.cachedSub(r.ctx, volimg.SubDir(r.org, r.vol, h.CommitID, "a"), r.org); err == nil {
		t.Fatalf("the diverged delta is cached at the commit's key: %+v", res)
	}
	res, err := r.g.SubImage(r.ctx, subReq(r.mergeRig, h, nil))
	r.must(err)
	if got := describeTree(r.mergeRig, h, res); got != want {
		t.Fatalf("the retry served a diverged image:\n%s", lineDiff(want, got))
	}
}
