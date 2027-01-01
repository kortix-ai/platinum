package volimg

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// ext4Unhandled are the superblock bits of each feature the host does not
// handle: [compat, incompat].
var ext4Unhandled = map[string][2]uint32{
	"fast_commit": {0x400, 0},
	"inline_data": {0, 0x8000},
	"encrypt":     {0, 0x10000},
	"casefold":    {0, 0x20000},
}

// superImage is a 4 KiB image whose superblock carries has_journal,
// filetype, extent, 64bit and flex_bg plus the given bits.
func superImage(compat, incompat, ro uint32) []byte {
	img := make([]byte, 4096)
	sb := img[1024:]
	binary.LittleEndian.PutUint16(sb[0x38:], 0xEF53)
	binary.LittleEndian.PutUint32(sb[0x5C:], 0x4|compat)
	binary.LittleEndian.PutUint32(sb[0x60:], 0x2c2|incompat)
	binary.LittleEndian.PutUint32(sb[0x64:], ro)
	return img
}

// memIO serves an image held in memory.
type memIO []byte

func (b memIO) ReadAt(p []byte, off int64) (int, error)  { return copy(p, b[off:]), nil }
func (b memIO) WriteAt(p []byte, off int64) (int, error) { return copy(b[off:], p), nil }

// failIO fails every read.
type failIO struct{ memIO }

func (failIO) ReadAt(p []byte, off int64) (int, error) { return 0, errors.New("disk on fire") }

// The four features are named in the host's order and nothing else is (the
// orphan_file and metadata_csum_seed newer configs add, bigalloc and
// sparse_super2 of the largest volumes, needs_recovery); the files path
// refuses the three it cannot handle, by name, and not fast_commit.
func TestExt4UnhandledFeaturesAreNamedAndTheFilesPathRefusesThree(t *testing.T) {
	for name, img := range map[string][]byte{
		"plain":                      superImage(0, 0, 0),
		"orphan_file, csum_seed":     superImage(0x1000, 0x2000, 0x10000),
		"needs recovery":             superImage(0, 0x4, 0),
		"bigalloc and sparse_super2": superImage(0x200, 0, 0x200),
		"not ext4":                   make([]byte, 4096),
	} {
		if on := Ext4Unsupported(img[1024:2048]); on != nil {
			t.Errorf("%s: %v", name, on)
		}
	}
	all := superImage(0x400, 0x8000|0x10000|0x20000, 0)
	if on := strings.Join(Ext4Unsupported(all[1024:2048]), ","); on != "fast_commit,inline_data,encrypt,casefold" {
		t.Errorf("all four: %q", on)
	}
	if err := FilesRefusal([]string{"fast_commit"}); err != nil {
		t.Errorf("fast_commit: %v", err)
	}
	for _, f := range []string{"inline_data", "encrypt", "casefold"} {
		if err := FilesRefusal([]string{"fast_commit", f}); !errors.Is(err, ErrUnsupportedExt4) || !strings.Contains(err.Error(), f) {
			t.Errorf("%s: %v", f, err)
		}
	}
}

// Only a read-write open refuses, before any helper runs; read-only opens
// (the index, a commit's journal replay) go on as before, here to the helper,
// which does not exist. A read-write open of an unreadable superblock fails.
func TestStartVolfsRefusesOnlyReadWriteOpensOfWhatItCannotWrite(t *testing.T) {
	for name, f := range ext4Unhandled {
		img := memIO(superImage(f[0], f[1], 0))
		for _, o := range []VolfsOptions{{}, {ReplayJournal: true}, {RW: true}} {
			o.Helper = "/nonexistent/pt-volfs"
			_, err := StartVolfs(context.Background(), o, img)
			if want := o.RW && name != "fast_commit"; errors.Is(err, ErrUnsupportedExt4) != want || err == nil {
				t.Errorf("%s %+v: %v, refusal wanted %v", name, o, err, want)
			}
		}
	}
	for name, img := range map[string]ImageIO{"read error": failIO{}, "short": memIO(make([]byte, 1500))} {
		_, err := StartVolfs(context.Background(), VolfsOptions{Helper: "/nonexistent/pt-volfs", RW: true}, img)
		if err == nil || !strings.Contains(err.Error(), "read the superblock") {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// An image's features are read from its block 0 through the store, and kept
// by that block's sha.
func TestImageGuardReadsTheFeaturesFromBlock0(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	blk := make([]byte, BlockSize)
	copy(blk, superImage(0, 0x10000, 0))
	sha, _, err := st.Put(ctx, "org", blk)
	if err != nil {
		t.Fatal(err)
	}
	m, _ := NewEmptyMap(4*BlockSize, FSInfo{}).With(map[int64]string{0: sha})
	for i := 0; i < 2; i++ {
		g, err := ImageGuard(ctx, st, "org", m)
		if err != nil || strings.Join(g.Features(), ",") != "encrypt" {
			t.Fatalf("try %d: %v %v", i, g.Features(), err)
		}
	}
	if g, err := ImageGuard(ctx, st, "org", NewEmptyMap(4*BlockSize, FSInfo{})); err != nil || g.Features() != nil {
		t.Fatalf("an all-hole image: %v %v", g.Features(), err)
	}
}

// A real image a guest made with each of the four reads, indexes and replays
// as before; only its read-write open is refused, and fast_commit's is not.
// Needs a built pt-volfs and mke2fs: PT_VOLFS_TEST_HELPER=<path>.
func TestAnExistingImageWithAnUnhandledFeatureOpensOnlyForReads(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	ctx := context.Background()
	for name := range ext4Unhandled {
		t.Run(name, func(t *testing.T) {
			img := filepath.Join(t.TempDir(), "img")
			cmd := exec.Command("mke2fs", "-q", "-F", "-t", "ext4", "-b", "4096", "-O", name, img, "65536k")
			cmd.Env = append(os.Environ(), "MKE2FS_CONFIG=/nonexistent")
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("mke2fs -O %s: %v %s", name, err, out)
			}
			f, err := os.OpenFile(img, os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			io := fileIO{f}
			fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper}, io)
			if err != nil {
				t.Fatalf("read-only open: %v", err)
			}
			if _, err := FullIndex(ctx, fs, VidOf("vc_ext4")); err != nil {
				t.Fatalf("index: %v", err)
			}
			fs.Kill()
			if fs, err = StartVolfs(ctx, VolfsOptions{Helper: helper, ReplayJournal: true}, io); err != nil {
				t.Fatalf("replay: %v", err)
			}
			if err := fs.Close(); err != nil {
				t.Fatalf("replay: %v", err)
			}
			fs, err = StartVolfs(ctx, VolfsOptions{Helper: helper, RW: true}, io)
			if name == "fast_commit" {
				if err != nil {
					t.Fatalf("read-write open: %v", err)
				}
				fs.Kill()
				return
			}
			if !errors.Is(err, ErrUnsupportedExt4) {
				t.Fatalf("read-write open: %v, want ErrUnsupportedExt4", err)
			}
		})
	}
}
