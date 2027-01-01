package volimg

import (
	"encoding/binary"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// guardImage is a small 1 KiB-block ext4 image with one group: superblock
// at 1024 (features as given), descriptor at 2048 (inode table at block 5),
// and inode 12 at 5*1024 + 11*128 with flags fl.
func guardImage(incompat, fl uint32) []byte {
	img := make([]byte, 64*1024)
	sb := img[1024:]
	le32 := binary.LittleEndian.PutUint32
	le32(sb[0x00:], 256)  // inodes
	le32(sb[0x04:], 64)   // blocks
	le32(sb[0x14:], 1)    // first data block
	le32(sb[0x18:], 0)    // 1 KiB blocks
	le32(sb[0x20:], 8192) // blocks per group
	le32(sb[0x28:], 256)  // inodes per group
	binary.LittleEndian.PutUint16(sb[0x38:], 0xEF53)
	binary.LittleEndian.PutUint16(sb[0x58:], 128) // inode size
	le32(sb[0x60:], 0x2|0x40|incompat)
	le32(img[2048+0x8:], 5) // group 0's inode table
	le32(img[5*1024+11*128+0x20:], fl)
	return img
}

func guardOf(img []byte) *Ext4Guard {
	return NewExt4Guard(func(off int64, p []byte) error {
		if off < 0 || off+int64(len(p)) > int64(len(img)) {
			return errors.New("past the image")
		}
		copy(p, img[off:])
		return nil
	}, int64(len(img)))
}

const inlineFeature, encryptFeature = 0x8000, 0x10000

// Per inode: a non-empty file without extents has its flags read whatever
// the superblock says, and is refused when it is kept inside its inode; an
// encrypted file is refused on a filesystem with encrypt. Everything else is
// allowed.
func TestExt4GuardRefusesByTheInodesOwnFlags(t *testing.T) {
	bare := &Entry{Path: "/f", Type: TypeFile, Ino: 12, Size: 100}
	withExtents := &Entry{Path: "/g", Type: TypeFile, Ino: 12, Size: 100, Extents: []Extent{{Len: 100}}}
	dir := &Entry{Path: "/d", Type: TypeDir, Ino: 12}
	cases := []struct {
		name          string
		incompat, fl  uint32
		bare, extents string // "" allowed, else a word the refusal names
	}{
		{"no feature bit, inline flag on a file without extents", 0, ext4FlagInlineData, "inline_data", ""},
		{"inline_data, an inline inode", inlineFeature, ext4FlagInlineData, "inline_data", ""},
		{"inline_data, an extents inode", inlineFeature, 0x80000, "", ""},
		{"encrypt, an encrypted inode", encryptFeature, ext4FlagEncrypt | 0x80000, "encrypt", "encrypt"},
		{"encrypt, a plain inode", encryptFeature, 0x80000, "", ""},
		{"no feature bit, encrypt flag", 0, ext4FlagEncrypt | 0x80000, "", ""},
	}
	for _, c := range cases {
		g := guardOf(guardImage(c.incompat, c.fl))
		for _, x := range []struct {
			what string
			got  error
			want string
		}{{"bare", g.Content(bare), c.bare}, {"extents", g.Content(withExtents), c.extents}, {"dir", g.Content(dir), ""}} {
			if (x.got == nil) != (x.want == "") || x.got != nil && (!errors.Is(x.got, ErrUnsupportedExt4) || !strings.Contains(x.got.Error(), x.want)) {
				t.Errorf("%s, %s: %v, want %q", c.name, x.what, x.got, x.want)
			}
		}
	}
	var none *Ext4Guard
	if none.Content(bare) != nil {
		t.Error("a nil guard refused")
	}
}

// The image is the guest's: every field the lookup uses is bounded, and an
// inode it cannot place is refused (fail closed), never allowed.
func TestExt4GuardFailsClosedOnHostileGeometry(t *testing.T) {
	le32 := binary.LittleEndian.PutUint32
	file := &Entry{Path: "/f", Type: TypeFile, Ino: 12, Size: 100} // no extents: its inode is always read
	for name, edit := range map[string]func(img []byte) []byte{
		"revision 2":                       func(img []byte) []byte { le32(img[1024+0x4C:], 2); return img },
		"1 KiB blocks, first data block 0": func(img []byte) []byte { le32(img[1024+0x14:], 0); return img },
		"4 KiB blocks, first data block 1": func(img []byte) []byte { le32(img[1024+0x18:], 2); return img },
		"block size 2^20":                  func(img []byte) []byte { le32(img[1024+0x18:], 10); return img },
		"absurd inodes per group":          func(img []byte) []byte { le32(img[1024+0x28:], 1<<31); return img },
		"inode count does not add up":      func(img []byte) []byte { le32(img[1024+0x00:], 7); return img },
		"inode size not a power of 2": func(img []byte) []byte {
			le32(img[1024+0x4C:], 1)
			binary.LittleEndian.PutUint16(img[1024+0x58:], 300)
			return img
		},
		"absurd block count":       func(img []byte) []byte { le32(img[1024+0x04:], 1<<31); return img },
		"too few blocks per group": func(img []byte) []byte { le32(img[1024+0x20:], 3); return img },
		"64bit with a 48-byte desc": func(img []byte) []byte {
			le32(img[1024+0x60:], 0x2|0x40|0x80|inlineFeature)
			binary.LittleEndian.PutUint16(img[1024+0xFE:], 48)
			return img
		},
		"64bit table high bits": func(img []byte) []byte {
			le32(img[1024+0x60:], 0x2|0x40|0x80|inlineFeature)
			binary.LittleEndian.PutUint16(img[1024+0xFE:], 64)
			le32(img[2048+0x28:], 1)
			return img
		},
		"inode table past the end": func(img []byte) []byte { le32(img[2048+0x8:], 1<<30); return img },
		"inode table at block 0":   func(img []byte) []byte { le32(img[2048+0x8:], 0); return img },
	} {
		g := guardOf(edit(guardImage(inlineFeature, 0x80000)))
		if err := g.Content(file); !Refused(err) {
			t.Errorf("%s: %v, want a named refusal", name, err)
		}
	}
	// Revision 0: the inode size is 128 whatever s_inode_size holds, as the
	// library reads it (the inline flag sits at the 128-byte stride).
	rev0 := guardImage(0, ext4FlagInlineData)
	binary.LittleEndian.PutUint16(rev0[1024+0x58:], 256)
	if err := guardOf(rev0).Content(file); !errors.Is(err, ErrUnsupportedExt4) {
		t.Errorf("revision 0 with s_inode_size 256: %v, want the inline refusal at the 128-byte stride", err)
	}
	g := guardOf(guardImage(inlineFeature, 0x80000))
	for _, ino := range []uint64{0, 257, 1 << 62} {
		if err := g.Content(&Entry{Path: "/x", Type: TypeFile, Ino: ino, Size: 1}); !errors.Is(err, ErrExt4Unrecognised) {
			t.Errorf("inode %d: %v, want ErrExt4Unrecognised", ino, err)
		}
	}
	if err := g.Content(file); err != nil {
		t.Errorf("the well-formed image: %v", err)
	}
	// An I/O error is not a refusal: the caller retries.
	io := NewExt4Guard(func(off int64, p []byte) error {
		if off >= 2048 {
			return errors.New("store hiccup")
		}
		copy(p, guardImage(inlineFeature, 0x80000)[off:])
		return nil
	}, 64*1024)
	if err := io.Content(file); err == nil || Refused(err) {
		t.Errorf("a read error: %v, want a plain (retryable) error", err)
	}
	// An image too small to hold a superblock carries no inline_data bit:
	// its extent-less files answer as on main.
	if err := guardOf(guardImage(inlineFeature, 0x80000)[:1500]).Content(file); err != nil {
		t.Errorf("a truncated image: %v", err)
	}
	// An empty file has no bytes to get wrong, encrypted or not.
	if err := guardOf(guardImage(encryptFeature, ext4FlagEncrypt)).Content(&Entry{Path: "/e", Type: TypeFile, Ino: 12}); err != nil {
		t.Errorf("an empty encrypted file: %v", err)
	}
}

// On a real inline_data filesystem the guard finds the inline inodes the
// library made and only those. Needs mke2fs and debugfs.
func TestExt4GuardOnARealInlineFilesystem(t *testing.T) {
	if _, err := exec.LookPath("debugfs"); err != nil {
		t.Skip("debugfs is not installed")
	}
	dir := t.TempDir()
	root := filepath.Join(dir, "root")
	if err := os.MkdirAll(filepath.Join(root, "small"), 0o755); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(root, "small", "a"), []byte("inline"), 0o644)
	big := make([]byte, 20000)
	for i := range big {
		big[i] = byte(i%251 + 1) // not all zeros: mke2fs -d keeps a zero file sparse
	}
	os.WriteFile(filepath.Join(root, "big"), big, 0o644)
	img := filepath.Join(dir, "img")
	cmd := exec.Command("mke2fs", "-q", "-F", "-t", "ext4", "-b", "4096", "-O", "inline_data", "-d", root, img, "65536k")
	cmd.Env = append(os.Environ(), "MKE2FS_CONFIG=/nonexistent")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mke2fs: %v %s", err, out)
	}
	raw, err := os.ReadFile(img)
	if err != nil {
		t.Fatal(err)
	}
	g := guardOf(raw)
	for p, inline := range map[string]bool{"/small/a": true, "/big": false} {
		out, err := exec.Command("debugfs", "-R", "stat "+p, img).CombinedOutput()
		if err != nil {
			t.Fatalf("debugfs: %v %s", err, out)
		}
		var ino uint64
		fields := strings.Fields(string(out))
		for i := 0; i+1 < len(fields); i++ {
			if fields[i] == "Inode:" {
				ino, _ = parseUint(fields[i+1])
				break
			}
		}
		if ino == 0 {
			t.Fatalf("debugfs stat %s: no inode in %q", p, out)
		}
		e := &Entry{Path: p, Type: TypeFile, Ino: ino, Size: 1} // as the index lists an inline file: no extents
		if !inline {
			e.Extents = []Extent{{Len: 1}}
		}
		if err := g.Content(e); (err != nil) != inline {
			t.Errorf("%s (inode %d): %v, want refused=%v", p, ino, err, inline)
		}
	}
}

func parseUint(s string) (uint64, error) {
	var n uint64
	if s == "" {
		return 0, errors.New("empty")
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0, errors.New("not a number")
		}
		n = n*10 + uint64(c-'0')
	}
	return n, nil
}

// On a layout the guard cannot place an inode in, a filesystem without the
// inline_data bit answers an extent-less file as main does (holes): an honest
// filesystem never has an inline file without the bit. With the bit, it is
// refused by name.
func TestAnUnrecognisedLayoutRefusesOnlyWithTheInlineBit(t *testing.T) {
	le32 := binary.LittleEndian.PutUint32
	file := &Entry{Path: "/f", Type: TypeFile, Ino: 12, Size: 100}
	for bit, want := range map[uint32]bool{0: false, inlineFeature: true} {
		img := guardImage(bit, ext4FlagInlineData)
		le32(img[1024+0x4C:], 2) // a revision the guard does not know
		if err := guardOf(img).Content(file); Refused(err) != want {
			t.Errorf("inline bit %#x: %v, want refused=%v", bit, err, want)
		}
	}
}

// meta_bg (what the kernel's online grow switches to once the reserved
// descriptor blocks run out, and what mke2fs makes when asked): an inode in
// the last group, past the first meta group, is found where the library
// puts its descriptor; so is one of a filesystem resize2fs grew far past its
// reserved blocks. Needs mke2fs, resize2fs and debugfs.
func TestExt4GuardFindsInodesOnGrownAndMetaBGFilesystems(t *testing.T) {
	for _, tool := range []string{"mke2fs", "resize2fs", "debugfs", "dumpe2fs"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not installed", tool)
		}
	}
	run := func(t *testing.T, name string, args ...string) string {
		t.Helper()
		out, err := exec.Command(name, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s %v: %v %s", name, args, err, out)
		}
		return string(out)
	}
	field := func(t *testing.T, dump, key string) int64 {
		for _, l := range strings.Split(dump, "\n") {
			if strings.HasPrefix(l, key) {
				n, _ := parseUint(strings.TrimSpace(strings.TrimPrefix(l, key)))
				return int64(n)
			}
		}
		t.Fatalf("no %q in dumpe2fs", key)
		return 0
	}
	dir := t.TempDir()
	cases := map[string]func(t *testing.T, img string){
		"mke2fs -O meta_bg, 20 GiB": func(t *testing.T, img string) {
			run(t, "truncate", "-s", "20G", img)
			run(t, "mke2fs", "-q", "-F", "-t", "ext4", "-O", "meta_bg,^resize_inode,inline_data", "-E", "lazy_itable_init=1", img)
		},
		"300 MiB grown to 1 TiB by resize2fs": func(t *testing.T, img string) {
			run(t, "truncate", "-s", "300M", img)
			run(t, "mke2fs", "-q", "-F", "-t", "ext4", "-b", "4096", "-O", "inline_data", "-E", "lazy_itable_init=1", img)
			_ = exec.Command("e2fsck", "-fy", img).Run() // resize2fs wants a checked filesystem
			run(t, "truncate", "-s", "1T", img)
			run(t, "resize2fs", img)
		},
	}
	for name, mk := range cases {
		t.Run(name, func(t *testing.T) {
			img := filepath.Join(dir, strings.Fields(name)[0]+".img")
			mk(t, img)
			dump := run(t, "dumpe2fs", "-h", img)
			ipg, count := field(t, dump, "Inodes per group:"), field(t, dump, "Inode count:")
			ino := uint64(count - ipg + 5) // an inode of the last group
			run(t, "debugfs", "-w", "-R", "sif <"+strconv.FormatUint(ino, 10)+"> flags 0x10000000", img)
			f, err := os.Open(img)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			st, _ := f.Stat()
			g := NewExt4Guard(func(off int64, p []byte) error { _, err := f.ReadAt(p, off); return err }, st.Size())
			if err := g.Content(&Entry{Path: "/x", Type: TypeFile, Ino: ino, Size: 10}); !errors.Is(err, ErrUnsupportedExt4) {
				t.Fatalf("inode %d of the last group: %v, want the inline refusal (found where the library put it)", ino, err)
			}
			if err := g.Content(&Entry{Path: "/root", Type: TypeFile, Ino: 2, Size: 10}); err != nil {
				t.Fatalf("the root inode: %v", err)
			}
		})
	}
}
