package volgw

import (
	"fmt"
	"math/rand"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// describeTree lists every entry of a derived image as a mount sees it:
// path, type, attributes, link count, vid, link target and, for a file, its
// bytes. A directory's size is left out, with inode numbers and block
// placement: an ext4 directory keeps the room its removed entries took, so
// it is a matter of layout, not of what the folder holds.
func describeTree(r *mergeRig, c volimg.CommitRef, res *SubImageResult) string {
	r.t.Helper()
	ref := volimg.CommitRef{CommitID: c.CommitID, ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes, SubPath: "a"}
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	var sb strings.Builder
	r.must(idx.Walk(r.ctx, "", func(e *volimg.Entry) bool {
		fmt.Fprintf(&sb, "%q t=%d m=%o uid=%d gid=%d mt=%d ct=%d nl=%d vid=%x x=%x l=%q", e.Path, e.Type, e.Mode, e.UID, e.GID, e.MtimeNs, e.CtimeNs, e.Nlink, e.Vid, e.Xattrs, e.Target)
		if e.Type == volimg.TypeFile {
			f := &volimg.ImageFile{Img: img, Entry: e}
			buf := make([]byte, e.Size)
			_, err := f.ReadAt(buf, 0)
			r.must(err)
			fmt.Fprintf(&sb, " size=%d sum=%x", e.Size, volimg.Sum(buf))
		}
		sb.WriteByte('\n')
		return true
	}))
	return sb.String()
}

// subtreeOf lists the files and dirs under a in commit c.
func subtreeOf(r *mergeRig, c volimg.CommitRef) (files, dirs []string) {
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, c)
	r.must(err)
	r.must(idx.Walk(r.ctx, "a", func(e *volimg.Entry) bool {
		switch e.Type {
		case volimg.TypeDir:
			dirs = append(dirs, e.Path)
		case volimg.TypeFile:
			files = append(files, e.Path)
		}
		return true
	}))
	return files, dirs
}

// randomChange is one head move: a few random edits, mostly inside the
// folder, some beside it.
func randomChange(r *mergeRig, rng *rand.Rand, base volimg.CommitRef, round int) func(fs *volimg.Volfs, img *volimg.Layered) {
	files, dirs := subtreeOf(r, base)
	return func(fs *volimg.Volfs, img *volimg.Layered) {
		attrs := func(mode uint32) volimg.Attrs {
			t := 1_700_000_000_000_000_000 + rng.Int63n(1e15)
			return volimg.Attrs{Mode: mode, MtimeNs: t, CtimeNs: t + rng.Int63n(1e9)}
		}
		exists := func(p string) bool { _, err := fs.Stat(p); return err == nil }
		isDir := func(p string) bool { e, err := fs.Stat(p); return err == nil && e.Type == volimg.TypeDir }
		pick := func(xs []string) string { return xs[rng.Intn(len(xs))] }
		fresh := func() string {
			return fmt.Sprintf("%s/n%d_%d", pick(dirs), round, rng.Intn(1e6))
		}
		write := func(p string) {
			if e, err := fs.Stat(p); err == nil {
				r.must(fs.Remove(p, e.Type == volimg.TypeDir))
			}
			size := rng.Intn(40_000)
			if rng.Intn(12) == 0 {
				size = 1<<20 + rng.Intn(3<<20)
			}
			_, err := volimg.WriteFile(fs, img, p, attrs(0o644), &volimg.BytesFile{Data: benchBytes(round*1000+rng.Intn(1000), size)}, nil)
			r.must(err)
		}
		for n := 1 + rng.Intn(6); n > 0; n-- {
			switch op := rng.Intn(12); {
			case op <= 2: // a new file
				if p := fresh(); !exists(p) && isDir(volimg.ParentOf(p)) {
					write(p)
				}
			case op == 3 && len(files) > 0: // a file rewritten
				if p := pick(files); exists(p) {
					write(p)
				}
			case op == 4 && len(files) > 0: // a file removed
				if p := pick(files); exists(p) {
					r.must(fs.Remove(p, false))
				}
			case op == 5: // a new folder
				if p := fresh(); !exists(p) && isDir(volimg.ParentOf(p)) {
					_, err := fs.Mkdir(p, attrs(0o755))
					r.must(err)
				}
			case op == 6 && len(dirs) > 1: // a folder removed whole
				if p := pick(dirs[1:]); exists(p) {
					r.must(fs.Remove(p, true))
				}
			case op == 7: // a chmod or a new mtime, on a file or a folder
				xs := append(append([]string(nil), files...), dirs...)
				if p := pick(xs); exists(p) {
					e, err := fs.Stat(p)
					r.must(err)
					a := attrs(e.Mode&^0o777 | uint32(0o600+rng.Intn(0o177)))
					_, err = fs.SetAttr(p, a, false, nil)
					r.must(err)
				}
			case op == 8: // a symlink
				if p := fresh(); !exists(p) && isDir(volimg.ParentOf(p)) {
					_, err := fs.Symlink(p, fmt.Sprintf("../t%d", rng.Intn(100)), attrs(0o777))
					r.must(err)
				}
			case op == 9 && len(files) > 0: // a file turned into a folder
				if p := pick(files); exists(p) {
					r.must(fs.Remove(p, false))
					_, err := fs.Mkdir(p, attrs(0o755))
					r.must(err)
					write(p + "/inside")
				}
			case op == 10 && len(dirs) > 1: // a folder turned into a file
				if p := pick(dirs[1:]); exists(p) {
					write(p)
				}
			case op == 11 && len(files) > 0: // a rename inside the folder, or out of it
				if p := pick(files); exists(p) {
					dst := fresh()
					if rng.Intn(3) == 0 {
						dst = fmt.Sprintf("b/moved%d_%d", round, rng.Intn(1e6))
					}
					if !exists(dst) && isDir(volimg.ParentOf(dst)) {
						r.must(fs.Rename(p, dst))
					}
				}
			default: // beside the folder
				writeBench(r, fs, img, "b/x", benchBytes(round, 5000+rng.Intn(5000)))
			}
		}
	}
}

// A delta derivation makes the same folder a build of the same commit
// makes, entry for entry and byte for byte, over random runs of head moves;
// each image is derived from the one before, as a stream of head moves
// derives them, so a difference would carry and grow.
func TestSubImageDeltaEqualsBuild(t *testing.T) {
	for _, seed := range []int64{1, 2, 3} {
		t.Run(fmt.Sprint("seed", seed), func(t *testing.T) {
			r := newSubRig(t, 0)
			r.g.subDeltaCheckEvery = 1 // and no correct delta is reported diverged
			rng := rand.New(rand.NewSource(seed))
			p := subGenesis(r.mergeRig, true)
			pSub := r.derive(r.g, p, nil)
			deltas := 0
			for round := 1; round <= 20; round++ {
				h := r.side(p, randomChange(r.mergeRig, rng, p, round))
				mark := r.mark()
				got, err := r.g.SubImage(r.ctx, subReq(r.mergeRig, h, fromOf(p, pSub)))
				r.must(err)
				if r.logged(mark, " delta from="+p.CommitID) {
					deltas++
				}
				if r.logged(mark, "diverged") {
					t.Fatalf("round %d: a correct delta was reported diverged", round)
				}
				gotDesc := describeTree(r.mergeRig, h, got)
				// The index the delta published is what its image holds.
				ref := volimg.CommitRef{CommitID: h.CommitID, ImageSha: got.ImageSha, IndexSha: got.IndexSha, SizeBytes: got.SizeBytes, SubPath: "a"}
				m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
				r.must(err)
				idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
				r.must(err)
				if err := r.g.diffImage(r.ctx, r.org, m, idx); err != nil {
					t.Fatalf("round %d: the delta's index is not its image: %v", round, err)
				}

				// A build of the same commit, then the delta's image back in
				// place: the next round derives from it.
				dir := volimg.SubDir(r.org, r.vol, h.CommitID, "a")
				img, err := r.st.GetFile(r.ctx, dir+"/image.json")
				r.must(err)
				ix, err := r.st.GetFile(r.ctx, dir+"/index.bin")
				r.must(err)
				r.forget(h)
				plain := r.derive(r.g, h, nil)
				if want := describeTree(r.mergeRig, h, plain); want != gotDesc {
					t.Fatalf("round %d: the delta differs from a build:\n%s", round, lineDiff(want, gotDesc))
				}
				if got.ContentBytes != plain.ContentBytes {
					t.Fatalf("round %d: content bytes %d, a build counts %d", round, got.ContentBytes, plain.ContentBytes)
				}
				r.must(r.st.PutFile(r.ctx, dir+"/index.bin", ix))
				r.must(r.st.PutFile(r.ctx, dir+"/image.json", img))
				p, pSub = h, got
			}
			t.Logf("%d of 20 head moves derived as a delta", deltas)
			if deltas < 10 {
				t.Fatalf("only %d of 20 head moves were derived as a delta", deltas)
			}
		})
	}
}

// lineDiff names the lines only one of a and b has.
func lineDiff(a, b string) string {
	in := func(s string) map[string]bool {
		m := map[string]bool{}
		for _, l := range strings.Split(s, "\n") {
			m[l] = true
		}
		return m
	}
	ma, mb := in(a), in(b)
	var sb strings.Builder
	for _, l := range strings.Split(a, "\n") {
		if !mb[l] {
			sb.WriteString("build: " + l + "\n")
		}
	}
	for _, l := range strings.Split(b, "\n") {
		if !ma[l] {
			sb.WriteString("delta: " + l + "\n")
		}
	}
	return sb.String()
}
