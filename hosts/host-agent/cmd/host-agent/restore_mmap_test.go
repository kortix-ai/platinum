package main

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func restoreMmapJail(t *testing.T) (string, string) {
	t.Helper()
	jail := t.TempDir()
	snap := filepath.Join(jail, "snap")
	if err := os.Mkdir(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	return jail, snap
}

func withCHRestoreMmap(t *testing.T, can bool) {
	t.Helper()
	old := chHasRestoreMmap
	chHasRestoreMmap = func() bool { return can }
	t.Cleanup(func() { chHasRestoreMmap = old })
}

// The agent's probe must be one string literal of CH 0017 (Rust splits a format string at every {}): a
// probe that spans two literals is never found in the binary, and every host would log off(ch cannot).
func TestRestoreMmapProbeIsOneLiteralOfPatch0017(t *testing.T) {
	matches, _ := filepath.Glob(filepath.Join("..", "..", "..", "..", "infra", "ch", "patches", "0017-*.patch"))
	if len(matches) != 1 {
		t.Fatalf("patch 0017: %v", matches)
	}
	b, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	var lit bool
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, "+") && strings.Contains(line, `"UFFD handler: prefault done in {}ms: guest RAM maps {} `+restoreMmapProbe+`"`) {
			lit = true
		}
	}
	if !lit {
		t.Fatalf("patch 0017 has no added line with the literal %q closing its format string", restoreMmapProbe)
	}
	if strings.ContainsAny(restoreMmapProbe, "{}") {
		t.Fatal("the probe may not contain a format placeholder")
	}
}

// On: the marker is left empty (1) or holding "populate"; off: an earlier session's marker is removed.
func TestRestoreMmapMarkerFollowsTheHostSetting(t *testing.T) {
	for _, c := range []struct {
		env, want string
		exists    bool
	}{
		{"1", "", true},
		{"populate", "populate\n", true},
		{"", "", false},
		{"0", "", false},
		{"junk", "", false},
	} {
		jail, snap := restoreMmapJail(t)
		if err := os.WriteFile(filepath.Join(snap, restoreMmapFile), []byte("stale"), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PT_CH_RESTORE_MMAP", c.env)
		restoreMmapPrepare("sbx_t", jail, "snap", "", false)
		got, err := os.ReadFile(filepath.Join(snap, restoreMmapFile))
		if c.exists != (err == nil) {
			t.Fatalf("PT_CH_RESTORE_MMAP=%q: marker exists=%v, want %v", c.env, err == nil, c.exists)
		}
		if c.exists && string(got) != c.want {
			t.Fatalf("PT_CH_RESTORE_MMAP=%q: marker %q, want %q", c.env, got, c.want)
		}
	}
}

// A blocked restore (restoreMmapImage's reason) or one that records the wake-up list never gets the marker.
func TestRestoreMmapNoMarkerWhenBlockedOrRecording(t *testing.T) {
	t.Setenv("PT_CH_RESTORE_MMAP", "1")
	jail, snap := restoreMmapJail(t)
	restoreMmapPrepare("sbx_t", jail, "snap", "off(not a template clone)", false)
	if _, err := os.Stat(filepath.Join(snap, restoreMmapFile)); err == nil {
		t.Fatal("marker left for a blocked restore")
	}
	restoreMmapPrepare("sbx_t", jail, "snap", "", true)
	if _, err := os.Stat(filepath.Join(snap, restoreMmapFile)); err == nil {
		t.Fatal("marker left for a recording restore")
	}
}

// The marker is never written through a symlink an earlier session left.
func TestRestoreMmapMarkerNeverFollowsASymlink(t *testing.T) {
	t.Setenv("PT_CH_RESTORE_MMAP", "1")
	jail, snap := restoreMmapJail(t)
	outside := filepath.Join(t.TempDir(), "victim")
	if err := os.WriteFile(outside, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(snap, restoreMmapFile)); err != nil {
		t.Fatal(err)
	}
	restoreMmapPrepare("sbx_t", jail, "snap", "", false)
	if b, _ := os.ReadFile(outside); string(b) != "keep" {
		t.Fatalf("the symlink's target was written: %q", b)
	}
	if fi, err := os.Lstat(filepath.Join(snap, restoreMmapFile)); err != nil || fi.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("marker not a fresh regular file: %v %v", fi, err)
	}
}

func templateDir(t *testing.T) string {
	t.Helper()
	d := filepath.Join(t.TempDir(), "snapshot-templates", "tpl_x")
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "memory-ranges"), []byte("image"), 0o600); err != nil {
		t.Fatal(err)
	}
	return d
}

// Template clones only, with CH 0017 and an org: each org links its own image; anything else links the
// template's image and says why the mapping is off.
func TestRestoreMmapImageIsPerOrgAndTemplateOnly(t *testing.T) {
	t.Setenv("PT_CH_RESTORE_MMAP", "1")
	withCHRestoreMmap(t, true)
	tpl := templateDir(t)
	oldIs, oldImg := isTemplateSnapDirFn, orgMemoryImage
	t.Cleanup(func() { isTemplateSnapDirFn, orgMemoryImage = oldIs, oldImg })
	isTemplateSnapDirFn = func(d string) bool { return d == tpl }
	made := map[string]int{}
	orgMemoryImage = func(snapDir, org string) (string, error) {
		made[org]++
		return filepath.Join(snapDir, orgImagePrefix+org), nil
	}
	a, why := restoreMmapImage(cloneImage{snapDir: tpl, orgID: "org_A"})
	b, _ := restoreMmapImage(cloneImage{snapDir: tpl, orgID: "org_B"})
	if why != "" || a == b || filepath.Base(a) != orgImagePrefix+"org_A" {
		t.Fatalf("org images %q %q (%q)", a, b, why)
	}
	stop := filepath.Join(t.TempDir(), "stop-snap")
	if got, why := restoreMmapImage(cloneImage{snapDir: stop, orgID: "org_A"}); why != "off(not a template clone)" || got != filepath.Join(stop, "memory-ranges") {
		t.Fatalf("a memory clone of a stopped sandbox: %q %q", got, why)
	}
	if _, why := restoreMmapImage(cloneImage{snapDir: tpl}); why != "off(no org)" {
		t.Fatalf("no org: %q", why)
	}
	withCHRestoreMmap(t, false)
	if _, why := restoreMmapImage(cloneImage{snapDir: tpl, orgID: "org_A"}); why != "off(ch cannot)" {
		t.Fatalf("CH without 0017: %q", why)
	}
	t.Setenv("PT_CH_RESTORE_MMAP", "")
	if got, why := restoreMmapImage(cloneImage{snapDir: tpl, orgID: "org_A"}); why != "" || got != filepath.Join(tpl, "memory-ranges") {
		t.Fatalf("off: %q %q", got, why)
	}
}

// orgMemoryImage refuses an org id that is not one safe path segment, and on a file system without
// reflink fails (the restore then copies) and leaves nothing behind.
func TestOrgMemoryImageRefusesBadIDsAndNeedsReflink(t *testing.T) {
	tpl := templateDir(t)
	for _, bad := range []string{"", "../x", "a/b", strings.Repeat("a", 65)} {
		if _, err := orgMemoryImage(tpl, bad); err == nil {
			t.Fatalf("org id %q accepted", bad)
		}
	}
	old := orgImageClone
	t.Cleanup(func() { orgImageClone = old })
	orgImageClone = func(dst, src *os.File) error { return errors.New("operation not supported") }
	if _, err := orgMemoryImage(tpl, "org_A"); err == nil {
		t.Fatal("a failed reflink made an image")
	}
	ents, _ := os.ReadDir(tpl)
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), orgImagePrefix) {
			t.Fatalf("left %s after a failed reflink", e.Name())
		}
	}
}

// copyClone stands in for FICLONE on any file system, counting its calls.
func copyClone(t *testing.T) *int {
	t.Helper()
	n := new(int)
	old, oldHook := orgImageClone, orgImageBeforeRename
	t.Cleanup(func() { orgImageClone, orgImageBeforeRename = old, oldHook })
	orgImageClone = func(dst, src *os.File) error {
		*n++
		_, err := io.Copy(dst, src)
		return err
	}
	return n
}

// An org's image is made once and reused while the template is the same file; a re-captured template
// (a new memory-ranges) gets a new image holding the new bytes.
func TestOrgMemoryImageIsReusedOnlyForTheSameTemplateFile(t *testing.T) {
	tpl := templateDir(t)
	n := copyClone(t)
	p, err := orgMemoryImage(tpl, "org_A")
	if err != nil {
		t.Fatal(err)
	}
	if p2, err := orgMemoryImage(tpl, "org_A"); err != nil || p2 != p || *n != 1 {
		t.Fatalf("reuse: %q %v, %d copies", p2, err, *n)
	}
	repl := filepath.Join(tpl, "memory-ranges.new")
	if err := os.WriteFile(repl, []byte("image-2"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(repl, filepath.Join(tpl, "memory-ranges")); err != nil {
		t.Fatal(err)
	}
	if _, err := orgMemoryImage(tpl, "org_A"); err != nil || *n != 2 {
		t.Fatalf("after a re-capture: %v, %d copies", err, *n)
	}
	if b, _ := os.ReadFile(p); string(b) != "image-2" {
		t.Fatalf("the org image holds %q after a re-capture", b)
	}
}

// A template replaced while its image is being copied: the copy fails, no image and no sidecar are left,
// and the next restore copies the new template.
func TestOrgMemoryImageFailsWhenTheTemplateIsSwappedDuringTheCopy(t *testing.T) {
	tpl := templateDir(t)
	n := copyClone(t)
	orgImageBeforeRename = func() {
		repl := filepath.Join(tpl, "memory-ranges.new")
		_ = os.WriteFile(repl, []byte("image-2"), 0o600)
		_ = os.Rename(repl, filepath.Join(tpl, "memory-ranges"))
	}
	if _, err := orgMemoryImage(tpl, "org_A"); err == nil || !strings.Contains(err.Error(), "changed during the copy") {
		t.Fatalf("a swapped template was copied: %v", err)
	}
	ents, _ := os.ReadDir(tpl)
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), orgImagePrefix) {
			t.Fatalf("left %s after a swap", e.Name())
		}
	}
	orgImageBeforeRename = nil
	p, err := orgMemoryImage(tpl, "org_A")
	if err != nil || *n != 2 {
		t.Fatalf("after the swap: %v, %d copies", err, *n)
	}
	if b, _ := os.ReadFile(p); string(b) != "image-2" {
		t.Fatalf("the org image holds %q", b)
	}
}

// A template's per-org images share its blocks: the disk report counts the template's image once.
func TestWalkSizeCountsATemplatesImageOnce(t *testing.T) {
	d := t.TempDir()
	for name, n := range map[string]int{"memory-ranges": 100, orgImagePrefix + "org_A": 100, orgImagePrefix + "org_B": 100, "state.json": 7} {
		if err := os.WriteFile(filepath.Join(d, name), make([]byte, n), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if b, n := walkSize(d); b != 107 || n != 2 {
		t.Fatalf("walkSize %d bytes in %d files, want 107 in 2", b, n)
	}
}
