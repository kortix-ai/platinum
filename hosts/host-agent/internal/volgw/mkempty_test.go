package volgw

import (
	"bytes"
	"context"
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The 250, 500 and 1024 GiB size classes (control plane VOL_SIZE_CLASSES_GIB) end
// to end on the real helper: the empty image is built sparse, a volume
// created from it saves a commit, and that commit reads back whole.
func TestMkEmptyLargeSizeClasses(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	ctx := r.ctx
	for _, gib := range []int{250, 500, 1024} {
		size := int64(gib) << 30
		res, err := g.MkEmpty(ctx, gib)
		if err != nil {
			t.Fatalf("mkempty %d GiB: %v", gib, err)
		}
		if res.SizeBytes != size {
			t.Fatalf("mkempty %d GiB: size %d", gib, res.SizeBytes)
		}
		// Idempotent: the second call returns the stored image.
		again, err := g.MkEmpty(ctx, gib)
		r.must(err)
		if *again != *res {
			t.Fatalf("mkempty %d GiB again: %+v, want %+v", gib, again, res)
		}
		em, err := volimg.LoadImageAt(ctx, r.st, volimg.PlatformOrg, volimg.EmptyDir(gib), res.ImageSha)
		r.must(err)
		// Only metadata is stored: the inode tables and the journal stay
		// holes, so a bigger class costs no more to build or to fork.
		if nz := em.Desc.NonZeroBlocks; nz <= 0 || nz > em.NumBlocks()/100 {
			t.Fatalf("mkempty %d GiB: %d of %d blocks stored", gib, nz, em.NumBlocks())
		}
		t.Logf("mkempty %d GiB: %d of %d blocks stored", gib, em.Desc.NonZeroBlocks, em.NumBlocks())

		// A create copies the empty image's files into the volume's first
		// commit (control plane vol/service.ts createVolume).
		r.vol = fmt.Sprintf("vol_big%d", gib)
		c0 := r.commitID()
		dir := volimg.CommitDir(r.org, r.vol, c0)
		for _, f := range []string{"/image.json", "/index.bin"} {
			b, err := r.st.GetFile(ctx, volimg.EmptyDir(gib)+f)
			r.must(err)
			r.must(r.st.PutFile(ctx, dir+f, b))
		}
		base := volimg.CommitRef{CommitID: c0, ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: size}

		bm, err := volimg.LoadImage(ctx, r.st, r.org, r.vol, base)
		r.must(err)
		bidx, err := volimg.LoadIndex(ctx, r.st, r.org, r.vol, base)
		r.must(err)
		img := volimg.NewLayered(ctx, r.st, r.org, bm, 4<<30)
		fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: r.helper, RW: true}, img)
		r.must(err)
		sf, err := fs.StatFS()
		r.must(err)
		if got := int64(sf.Blocks) * int64(sf.BlockSize); got != size {
			t.Fatalf("%d GiB: the filesystem is %d bytes", gib, got)
		}
		// mke2fs -i 16384: one inode per 16 KiB, well inside 32 bits.
		if want := uint64(size / 16384); sf.Inodes < want*99/100 || sf.Inodes > want {
			t.Fatalf("%d GiB: %d inodes, want about %d", gib, sf.Inodes, want)
		}
		_, err = fs.Mkdir("ci", volimg.Attrs{Mode: 0o755})
		r.must(err)
		data := benchBytes(gib, 3<<20)
		writeBench(r, fs, img, "ci/cache.bin", data)
		r.must(fs.Close())

		// The save: the dirty fs blocks of the dirty 1 MiB blocks, indexed
		// as a mount's commit is.
		orig := volimg.NewLayered(ctx, r.st, r.org, bm, 4<<30)
		var dirty []uint64
		a, b := make([]byte, volimg.BlockSize), make([]byte, volimg.BlockSize)
		for i := int64(0); i < bm.NumBlocks(); i++ {
			if sha, d := img.CurrentSHA(i); !d {
				if cur, _ := bm.BlockSHA(i); cur == sha {
					continue
				}
			}
			_, err := img.ReadAt(a, i*volimg.BlockSize)
			r.must(err)
			_, err = orig.ReadAt(b, i*volimg.BlockSize)
			r.must(err)
			for k := 0; k < volimg.BlockSize; k += 4096 {
				if !bytes.Equal(a[k:k+4096], b[k:k+4096]) {
					dirty = append(dirty, uint64((int(i)*volimg.BlockSize+k)/4096))
				}
			}
		}
		fs, err = volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: r.helper}, img)
		r.must(err)
		c1 := r.commitID()
		ops, _, err := volimg.BuildDelta(ctx, fs, bidx, dirty, c1)
		r.must(err)
		fs.Kill()
		idx, err := volimg.WriteIndex(ctx, r.st, r.org, bidx, ops)
		r.must(err)
		head := r.publish(img, c1, idx)
		if head.SizeBytes != size {
			t.Fatalf("%d GiB: the saved commit is %d bytes", gib, head.SizeBytes)
		}

		// The mount of the saved commit: the file reads back through its
		// extents, the index has it, and the filesystem checks clean.
		hm, err := volimg.LoadImage(ctx, r.st, r.org, r.vol, head)
		r.must(err)
		view := volimg.NewLayered(ctx, r.st, r.org, hm, 4<<30)
		fs, err = volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: r.helper}, view)
		r.must(err)
		r.must(fs.Fsck())
		e, err := fs.Stat("ci/cache.bin")
		r.must(err)
		fs.Kill()
		if e.Size != uint64(len(data)) {
			t.Fatalf("%d GiB: ci/cache.bin is %d bytes", gib, e.Size)
		}
		got := make([]byte, len(data))
		for _, x := range e.Extents {
			if _, err := view.ReadAt(got[x.FileOff:x.FileOff+x.Len], int64(x.ImageOff)); err != nil {
				t.Fatal(err)
			}
		}
		if !bytes.Equal(got, data) {
			t.Fatalf("%d GiB: ci/cache.bin reads back different bytes", gib)
		}
		hidx, err := volimg.LoadIndex(ctx, r.st, r.org, r.vol, head)
		r.must(err)
		ie, ok, err := hidx.Lookup(context.Background(), "ci/cache.bin")
		if err != nil || !ok || ie.Size != uint64(len(data)) {
			t.Fatalf("%d GiB: index entry for ci/cache.bin: %+v %v %v", gib, ie, ok, err)
		}
	}
}
