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

// The ext4 feature words pt-volfs mkfs pins (PT_VOLFS_FEATURES).
const (
	pinnedCompat   = 0x3C  // has_journal ext_attr resize_inode dir_index
	pinnedIncompat = 0x2C2 // filetype extent 64bit flex_bg
	pinnedROCompat = 0x46B // sparse_super large_file huge_file dir_nlink extra_isize metadata_csum
)

// bytesIO serves an image held in memory.
type bytesIO []byte

func (b bytesIO) ReadAt(p []byte, off int64) (int, error)  { return copy(p, b[off:]), nil }
func (b bytesIO) WriteAt(p []byte, off int64) (int, error) { return copy(b[off:], p), nil }

func craftedExt4(compat, incompat, ro uint32) []byte {
	img := make([]byte, 4096)
	sb := img[1024:]
	binary.LittleEndian.PutUint16(sb[0x38:], 0xEF53)
	binary.LittleEndian.PutUint32(sb[0x5C:], compat)
	binary.LittleEndian.PutUint32(sb[0x60:], incompat)
	binary.LittleEndian.PutUint32(sb[0x64:], ro)
	return img
}

// Ext4Unsupported names what an image carries of the four features the host
// does not read; what images already carry (the pinned set, plus the
// orphan_file and metadata_csum_seed newer mke2fs.conf defaults add) and
// bigalloc, which the delta reads as an unmapped layout, are none of them.
func TestExt4UnsupportedNamesWhatTheHostDoesNotRead(t *testing.T) {
	const orphanFile, orphanPresent, csumSeed = 0x1000, 0x10000, 0x2000
	for name, img := range map[string][]byte{
		"pinned":                    craftedExt4(pinnedCompat, pinnedIncompat, pinnedROCompat),
		"orphan_file, csum_seed":    craftedExt4(pinnedCompat|orphanFile, pinnedIncompat|csumSeed, pinnedROCompat|orphanPresent),
		"needs recovery":            craftedExt4(pinnedCompat, pinnedIncompat|0x4, pinnedROCompat),
		"bigalloc":                  craftedExt4(pinnedCompat, pinnedIncompat, pinnedROCompat|0x200),
		"bigalloc, sparse_super2":   craftedExt4(pinnedCompat|0x200, pinnedIncompat, pinnedROCompat|0x200),
		"not ext4 (left to the fs)": make([]byte, 4096),
	} {
		if on := Ext4Unsupported(img[1024:2048]); on != nil {
			t.Errorf("%s: %v", name, on)
		}
		if err := volfsRefusal(img[1024:2048], true); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	all := craftedExt4(pinnedCompat|0x400, pinnedIncompat|0x8000|0x10000|0x20000, pinnedROCompat)
	if on := strings.Join(Ext4Unsupported(all[1024:2048]), ","); on != "fast_commit,inline_data,encrypt,casefold" {
		t.Errorf("all four: %q", on)
	}
}

// unreadImages are an existing image that carries each feature the host does
// not read, as a guest's tune2fs leaves it.
var unreadImages = map[string][3]uint32{ // compat, incompat, ro_compat on top of the pinned set
	"fast_commit": {0x400, 0, 0},
	"inline_data": {0, 0x8000, 0},
	"encrypt":     {0, 0x10000, 0},
	"casefold":    {0, 0x20000, 0},
}

// Only a read-write open (the files gateway's) refuses one, and only the
// three the host's library cannot write: a write through it would corrupt
// what the guest reads. Reads, the index and the journal replay go on as
// before (the volume is saved block for block), so here they reach the
// helper, which does not exist.
func TestStartVolfsRefusesOnlyReadWriteOpensOfWhatItCannotWrite(t *testing.T) {
	for name, f := range unreadImages {
		img := craftedExt4(pinnedCompat|f[0], pinnedIncompat|f[1], pinnedROCompat|f[2])
		for _, o := range []VolfsOptions{{}, {ReplayJournal: true}, {RW: true}} {
			o.Helper = "/nonexistent/pt-volfs"
			_, err := StartVolfs(context.Background(), o, bytesIO(img))
			refused := errors.Is(err, ErrUnsupportedExt4)
			if want := o.RW && name != "fast_commit"; refused != want {
				t.Errorf("%s, %+v: %v (refused %v, want %v)", name, o, err, refused, want)
			}
			if refused && !strings.Contains(err.Error(), name) || refused && !strings.Contains(err.Error(), "writes through the files API are refused") {
				t.Errorf("%s: the refusal does not name the feature and what is refused: %v", name, err)
			}
			if err == nil {
				t.Errorf("%s, %+v: started a helper that does not exist", name, o)
			}
		}
	}
}

// failingIO fails every read.
type failingIO struct{ bytesIO }

func (failingIO) ReadAt(p []byte, off int64) (int, error) { return 0, errors.New("disk on fire") }

// A superblock that cannot be read is an error, never an image without
// features: the start fails on it before any helper runs.
func TestStartVolfsFailsOnAnUnreadableSuperblock(t *testing.T) {
	for name, img := range map[string]ImageIO{
		"read error":  failingIO{},
		"short image": bytesIO(make([]byte, 1500)),
	} {
		_, err := StartVolfs(context.Background(), VolfsOptions{Helper: "/nonexistent/pt-volfs", ReplayJournal: true}, img)
		if err == nil || !strings.Contains(err.Error(), "read the superblock") {
			t.Errorf("%s: %v, want the superblock read's error", name, err)
		}
	}
}

// An existing volume whose guest turned one of the four on still opens for
// reads and the index, and its journal replays; a read-write open is refused
// by name for the three the host cannot write, and goes on for fast_commit.
// Real images made by mke2fs with the feature.
// Needs a built pt-volfs and mke2fs: PT_VOLFS_TEST_HELPER=<path>.
func TestAnExistingImageWithAnUnreadFeatureStillOpens(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	ctx := context.Background()
	for name := range unreadImages {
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
			sb := make([]byte, 1024)
			if _, err := f.ReadAt(sb, 1024); err != nil {
				t.Fatal(err)
			}
			if on := Ext4Unsupported(sb); len(on) != 1 || on[0] != name {
				t.Fatalf("mke2fs -O %s made an image carrying %v", name, on)
			}
			fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper}, fileIO{f})
			if err != nil {
				t.Fatalf("open for reads and the index: %v", err)
			}
			if _, err := FullIndex(ctx, fs, VidOf("vc_ext4features")); err != nil {
				t.Fatalf("index: %v", err)
			}
			fs.Kill()
			fs, err = StartVolfs(ctx, VolfsOptions{Helper: helper, ReplayJournal: true}, fileIO{f})
			if err != nil {
				t.Fatalf("replay: %v", err)
			}
			if err := fs.Close(); err != nil {
				t.Fatalf("replay: %v", err)
			}
			fs, err = StartVolfs(ctx, VolfsOptions{Helper: helper, RW: true}, fileIO{f})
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

// pt-volfs mkfs makes exactly the pinned features, default mount options
// and inode size whatever mke2fs.conf asks for. Needs a built pt-volfs and
// mke2fs: PT_VOLFS_TEST_HELPER=<path>.
func TestVolfsMkfsPinsExt4Features(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	dir := t.TempDir()
	conf := filepath.Join(dir, "mke2fs.conf")
	hostile := `[defaults]
	base_features = sparse_super,large_file,filetype,resize_inode,dir_index,ext_attr
	default_mntopts = acl,user_xattr,journal_data

[fs_types]
	ext4 = {
		features = has_journal,extent,huge_file,flex_bg,metadata_csum,64bit,dir_nlink,extra_isize,fast_commit,inline_data,orphan_file,metadata_csum_seed
	}
`
	if err := os.WriteFile(conf, []byte(hostile), 0o644); err != nil {
		t.Fatal(err)
	}
	img := filepath.Join(dir, "img")
	cmd := exec.Command(helper, "mkfs", "--size", "67108864", "--out", img)
	cmd.Env = append(os.Environ(), "MKE2FS_CONFIG="+conf)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	sb := make([]byte, 1024)
	if _, err := f.ReadAt(sb, 1024); err != nil {
		t.Fatal(err)
	}
	le := binary.LittleEndian
	if c, i, r := le.Uint32(sb[0x5C:]), le.Uint32(sb[0x60:]), le.Uint32(sb[0x64:]); c != pinnedCompat || i != pinnedIncompat || r != pinnedROCompat {
		t.Errorf("features compat %#x incompat %#x ro_compat %#x, want %#x %#x %#x", c, i, r, pinnedCompat, pinnedIncompat, pinnedROCompat)
	}
	if is := le.Uint16(sb[0x58:]); is != 256 {
		t.Errorf("inode size %d, want 256", is)
	}
	// s_default_mount_opts: user_xattr|acl, data=ordered (no JMODE bits).
	if mo := le.Uint32(sb[0x100:]); mo != 0x0C {
		t.Errorf("default mount options %#x, want 0xc", mo)
	}
	ctx := context.Background()
	fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper}, fileIO{f})
	if err != nil {
		t.Fatalf("the pinned image: %v", err)
	}
	fs.Kill()
}
