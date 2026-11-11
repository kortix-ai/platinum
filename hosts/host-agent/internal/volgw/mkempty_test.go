package volgw

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// pt-volfs mkfs leaves the inode tables and the journal of a new image as
// holes of its scratch file, marked zeroed, so the kernel has no inode table
// to zero after the first mount. mke2fs zeroing them instead (an mke2fs
// before 1.47.0, which lacks assume_storage_prezeroed) took about 17 GiB of
// gateway scratch at 1024 GiB.
func TestMkEmptyScratchStaysSparse(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	for _, tool := range []string{"mke2fs", "dumpe2fs"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not installed", tool)
		}
	}
	probe := filepath.Join(t.TempDir(), "probe")
	if err := os.WriteFile(probe, make([]byte, 8<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("mke2fs", "-q", "-F", "-n", "-t", "ext4", "-E", "assume_storage_prezeroed=1", probe, "8192k").CombinedOutput(); err != nil {
		t.Skipf("this mke2fs predates assume_storage_prezeroed (pt-volfs mkfs zeroes the inode tables): %v %s", err, out)
	}
	for _, gib := range []int64{10, 100, 1024} {
		img := filepath.Join(t.TempDir(), "img")
		if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(gib<<30), "--out", img).CombinedOutput(); err != nil {
			t.Fatalf("mkfs %d GiB: %v %s", gib, err, out)
		}
		var st unix.Stat_t
		if err := unix.Stat(img, &st); err != nil {
			t.Fatal(err)
		}
		alloc := st.Blocks * 512
		t.Logf("mkfs %d GiB: %d MiB of scratch allocated", gib, alloc>>20)
		if alloc > 64<<20 {
			t.Fatalf("mkfs %d GiB: %d MiB of scratch allocated, want at most 64", gib, alloc>>20)
		}
		out, err := exec.Command("dumpe2fs", img).CombinedOutput()
		if err != nil {
			t.Fatalf("dumpe2fs: %v %s", err, out)
		}
		groups, zeroed := 0, 0
		for _, l := range strings.Split(string(out), "\n") {
			if strings.HasPrefix(l, "Group ") && strings.Contains(l, ": (Blocks ") {
				groups++
				if strings.Contains(l, "ITABLE_ZEROED") {
					zeroed++
				}
			}
			if strings.HasPrefix(l, "Flex block group size:") && strings.Fields(l)[4] != "4096" {
				t.Fatalf("mkfs %d GiB: %s", gib, l)
			}
		}
		if groups != int(gib*8) || zeroed != groups {
			t.Fatalf("mkfs %d GiB: %d of %d groups have their inode table marked zeroed", gib, zeroed, groups)
		}
	}
}

// The 250, 500 and 1024 GiB size classes (control plane VOL_SIZE_CLASSES_GIB) end
// to end on the real helper: the empty image is built sparse, a volume
// created from it saves a commit, and that commit reads back whole.
func TestMkEmptyLargeSizeClasses(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	ctx := r.ctx
	// 25, 28 and 29 blocks on Ubuntu 24.04's mke2fs 1.47.0; 29, 35 and 38
	// on Debian trixie's 1.47.2, whose default features add orphan_file.
	maxStored := map[int]int64{250: 64, 500: 64, 1024: 64}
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
		// holes, and flex groups of 4096 pack the bitmaps and the used
		// inode-table blocks of 16 GiB together (flex groups of 16 stored
		// 146, 274 and 537 blocks).
		if nz := em.Desc.NonZeroBlocks; nz <= 0 || nz > maxStored[gib] {
			t.Fatalf("mkempty %d GiB: %d of %d blocks stored, want at most %d", gib, nz, em.NumBlocks(), maxStored[gib])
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
