package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// requireGNUCp skips FS-touching clone tests unless we're on linux with a GNU cp
// that understands --reflink (the compat-mode mechanic).
func requireGNUCp(t *testing.T) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("clone FS tests need linux + GNU cp")
	}
	out, err := exec.Command("cp", "--help").CombinedOutput()
	if err != nil || !strings.Contains(string(out), "reflink") {
		t.Skip("GNU cp with --reflink not available")
	}
}

func withDataRoot(t *testing.T, root string) {
	t.Helper()
	orig := dataRoot
	dataRoot = root
	t.Cleanup(func() { dataRoot = orig })
}

// TestCloneRootfsFileCompatCopiesFile: compat mode is a real `cp --reflink=auto`
// that produces a byte-identical destination file.
func TestCloneRootfsFileCompatCopiesFile(t *testing.T) {
	requireGNUCp(t)
	dir := t.TempDir()
	src := filepath.Join(dir, "src")
	dst := filepath.Join(dir, "dst")
	want := []byte("hello-reflink-compat\x00payload")
	if err := os.WriteFile(src, want, 0600); err != nil {
		t.Fatal(err)
	}
	if err := cloneRootfsFile(src, dst, cloneOpts{kind: "unit"}); err != nil {
		t.Fatalf("cloneRootfsFile: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatalf("dst content = %q; want %q", got, want)
	}
}

// TestCloneRootfsFilePreserveAttrsCopiesDir: preserveAttrs adds `-a`, which
// recursively copies a directory tree (the same-host transfer site).
func TestCloneRootfsFilePreserveAttrsCopiesDir(t *testing.T) {
	requireGNUCp(t)
	dir := t.TempDir()
	src := filepath.Join(dir, "srcdir")
	if err := os.MkdirAll(filepath.Join(src, "sub"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "sub", "f"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "target")
	if err := os.MkdirAll(target, 0755); err != nil {
		t.Fatal(err)
	}
	if err := cloneRootfsFile(src, target, cloneOpts{preserveAttrs: true, kind: "transfer"}); err != nil {
		t.Fatalf("cloneRootfsFile -a: %v", err)
	}
	// cp -a src target → target/srcdir/sub/f
	if _, err := os.Stat(filepath.Join(target, "srcdir", "sub", "f")); err != nil {
		t.Fatalf("preserveAttrs dir copy missing nested file: %v", err)
	}
}

// TestCloneClassifyErrorCrossDevice: an EXDEV failure classifies to a
// *crossDeviceError with an operator-actionable message. Pure (no FS).
func TestCloneClassifyErrorCrossDevice(t *testing.T) {
	// Via cp's stderr text.
	err := classifyCloneError("/a/src", "/b/dst", cloneOpts{kind: "restore"}, exec.ErrNotFound,
		[]byte("cp: failed to clone '/b/dst': Invalid cross-device link"))
	var cde *crossDeviceError
	if !errors.As(err, &cde) {
		t.Fatalf("EXDEV output did not classify to *crossDeviceError: %v", err)
	}
	msg := strings.ToLower(cde.Error())
	if !strings.Contains(msg, "cross-device") || !strings.Contains(msg, "same filesystem") {
		t.Fatalf("crossDeviceError message not operator-actionable: %q", cde.Error())
	}
	// A non-EXDEV failure must NOT be a crossDeviceError.
	other := classifyCloneError("/a", "/b", cloneOpts{kind: "unit"}, exec.ErrNotFound, []byte("cp: some other error"))
	if errors.As(other, &cde) {
		t.Fatal("non-EXDEV error misclassified as cross-device")
	}
}

// TestCloneRootfsFileDstCleanupOnError: on failure the helper removes a single-file
// dst (a partial clone output) but NEVER a caller-owned directory dst.
func TestCloneRootfsFileDstCleanupOnError(t *testing.T) {
	requireGNUCp(t)
	dir := t.TempDir()
	missingSrc := filepath.Join(dir, "does-not-exist")

	// Regular-file dst (simulating a partial clone output) → removed on error.
	fileDst := filepath.Join(dir, "partial")
	if err := os.WriteFile(fileDst, []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := cloneRootfsFile(missingSrc, fileDst, cloneOpts{kind: "unit"}); err == nil {
		t.Fatal("clone from a missing src should fail")
	}
	if _, err := os.Stat(fileDst); !os.IsNotExist(err) {
		t.Fatalf("single-file dst was not cleaned up on error (stat err=%v)", err)
	}

	// Directory dst (caller-owned target) → left in place on error.
	dirDst := filepath.Join(dir, "targetdir")
	if err := os.MkdirAll(dirDst, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirDst, "keep"), []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := cloneRootfsFile(missingSrc, dirDst, cloneOpts{preserveAttrs: true, kind: "transfer"}); err == nil {
		t.Fatal("clone from a missing src should fail")
	}
	if _, err := os.Stat(filepath.Join(dirDst, "keep")); err != nil {
		t.Fatalf("caller-owned directory dst was wrongly removed on error: %v", err)
	}
}

// TestCloneSidecarWrittenForTemplateDst: a successful clone whose dst is under
// snapshot-templates/ stamps .last-used; a clone READING from a template stamps the
// template's .last-used (the hot-template use signal).
func TestCloneSidecarWrittenForTemplateDst(t *testing.T) {
	requireGNUCp(t)
	root := t.TempDir()
	withDataRoot(t, root)

	// (a) dst under snapshot-templates/<name>/ → sidecar written there.
	src := filepath.Join(root, "vms", "sbx", "rootfs.ext4")
	if err := os.MkdirAll(filepath.Dir(src), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src, []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	tplDstDir := filepath.Join(root, "snapshot-templates", "warm-base")
	if err := os.MkdirAll(tplDstDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := cloneRootfsFile(src, filepath.Join(tplDstDir, "rootfs-template.ext4"), cloneOpts{kind: "snapshot-template"}); err != nil {
		t.Fatal(err)
	}
	if ts, ok := readLastUsed(tplDstDir); !ok || time.Since(ts) > time.Hour {
		t.Fatalf("snapshot-template dst .last-used missing/stale (ok=%v ts=%v)", ok, ts)
	}

	// (b) src under templates/<name>/ → the SOURCE template's .last-used is stamped
	//     (marks a hot template as used so the reaper doesn't evict it).
	tplSrcDir := filepath.Join(root, "templates", "python")
	if err := os.MkdirAll(tplSrcDir, 0755); err != nil {
		t.Fatal(err)
	}
	tplSrc := filepath.Join(tplSrcDir, "rootfs.ext4")
	if err := os.WriteFile(tplSrc, []byte("tpl"), 0600); err != nil {
		t.Fatal(err)
	}
	overlay := filepath.Join(root, "vms", "sbx2", "rootfs.ext4")
	if err := os.MkdirAll(filepath.Dir(overlay), 0755); err != nil {
		t.Fatal(err)
	}
	if err := cloneRootfsFile(tplSrc, overlay, cloneOpts{kind: "startvm-overlay"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := readLastUsed(tplSrcDir); !ok {
		t.Fatal("reflinking FROM a template must stamp the template's .last-used (hot-use signal)")
	}
	// The overlay's dir (under vms/) must NOT get a sidecar.
	if _, ok := readLastUsed(filepath.Dir(overlay)); ok {
		t.Fatal("a non-template dst must NOT get a .last-used sidecar")
	}
}

// TestCloneSidecarNoOpOutsideTemplateDirs: a clone whose src AND dst are outside the
// template trees writes no sidecar anywhere (the filepath.Rel containment guarantee,
// including the sibling `templates-scratch` trap that raw HasPrefix would misfire on).
func TestCloneSidecarNoOpOutsideTemplateDirs(t *testing.T) {
	requireGNUCp(t)
	root := t.TempDir()
	withDataRoot(t, root)

	// A sibling dir that shares the "templates" PREFIX but is NOT the templates tree.
	trap := filepath.Join(root, "templates-scratch", "x")
	if err := os.MkdirAll(trap, 0755); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(trap, "src")
	dst := filepath.Join(trap, "dst")
	if err := os.WriteFile(src, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := cloneRootfsFile(src, dst, cloneOpts{kind: "unit"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := readLastUsed(trap); ok {
		t.Fatal("templates-scratch (sibling of templates) wrongly got a .last-used — filepath.Rel guard failed")
	}
	// Direct assertion on the path resolver.
	if _, ok := templateSidecarPath(dst); ok {
		t.Fatal("templateSidecarPath matched a path outside the template trees")
	}
	if _, ok := templateSidecarPath(filepath.Join(root, "templates", "real", "rootfs.ext4")); !ok {
		t.Fatal("templateSidecarPath must match a real templates/<name>/ path")
	}
}

// TestReaperResolveLastTouchedSidecarWins: the explicit sidecar overrides a frozen
// stat time (max semantics), and a missing sidecar falls back to the stat time —
// never epoch.
func TestReaperResolveLastTouchedSidecarWins(t *testing.T) {
	dir := t.TempDir()
	old := time.Now().Add(-100 * 24 * time.Hour)

	// Missing sidecar → returns statTouch exactly (never epoch/zero).
	if got := resolveLastTouched(dir, old); !got.Equal(old) {
		t.Fatalf("missing sidecar: got %v; want the stat fallback %v (never epoch)", got, old)
	}

	// Fresh sidecar + old stat → sidecar wins (the key regression: a hot template
	// with a frozen old atime under noatime is NOT treated as stale).
	fresh := time.Now().Add(-1 * time.Minute)
	if err := os.WriteFile(filepath.Join(dir, lastUsedName), []byte(fresh.UTC().Format(time.RFC3339)), 0644); err != nil {
		t.Fatal(err)
	}
	got := resolveLastTouched(dir, old)
	if got.Before(fresh.Add(-2 * time.Second)) {
		t.Fatalf("fresh sidecar did not win over old stat: got %v", got)
	}

	// Old sidecar + newer stat → the newer stat wins (max, so a real use still counts).
	oldTs := time.Now().Add(-200 * 24 * time.Hour)
	if err := os.WriteFile(filepath.Join(dir, lastUsedName), []byte(oldTs.UTC().Format(time.RFC3339)), 0644); err != nil {
		t.Fatal(err)
	}
	newerStat := time.Now().Add(-30 * time.Minute)
	if got := resolveLastTouched(dir, newerStat); !got.Equal(newerStat) {
		t.Fatalf("old sidecar should not shadow a newer stat: got %v; want %v", got, newerStat)
	}
}

// TestReaperHotTemplateNotEvictedFrozenMtime is the end-to-end key regression: the
// idle template sweep must NOT evict a template whose stat mtime/atime is frozen old
// (noatime) but whose explicit .last-used is fresh; a genuinely cold one (old
// sidecar) IS evicted.
func TestReaperHotTemplateNotEvictedFrozenMtime(t *testing.T) {
	requireGNUCp(t)
	root := t.TempDir()
	withDataRoot(t, root)
	t.Setenv("PT_TEMPLATE_EVICT_AFTER_HOURS", "72")

	old := time.Now().Add(-100 * 24 * time.Hour)
	mk := func(name string, sidecar time.Time) string {
		d := filepath.Join(root, "templates", name)
		if err := os.MkdirAll(d, 0755); err != nil {
			t.Fatal(err)
		}
		rootfs := filepath.Join(d, "rootfs.ext4")
		if err := os.WriteFile(rootfs, []byte("rootfs"), 0600); err != nil {
			t.Fatal(err)
		}
		// S3-backed proof so the cold one is actually eligible to evict.
		if err := os.WriteFile(rootfs+".manifest-etag", []byte("etag"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, lastUsedName), []byte(sidecar.UTC().Format(time.RFC3339)), 0644); err != nil {
			t.Fatal(err)
		}
		// Freeze stat times to 100 days ago (simulates a noatime hot template).
		if err := os.Chtimes(rootfs, old, old); err != nil {
			t.Fatal(err)
		}
		return rootfs
	}
	hot := mk("hot", time.Now())                          // fresh use → keep
	cold := mk("cold", time.Now().Add(-100*24*time.Hour)) // stale → evict

	sweepUnusedTemplateRootfs()

	if _, err := os.Stat(hot); err != nil {
		t.Fatalf("HOT template (fresh .last-used, frozen old mtime) was evicted — the key regression: %v", err)
	}
	if _, err := os.Stat(cold); !os.IsNotExist(err) {
		t.Fatalf("COLD template (old .last-used) should have been evicted (stat err=%v)", err)
	}
	// After a real rootfs eviction the sidecar is removed too.
	if _, err := os.Stat(filepath.Join(root, "templates", "cold", lastUsedName)); !os.IsNotExist(err) {
		t.Fatalf("cold .last-used sidecar should be removed after rootfs eviction (err=%v)", err)
	}
}

// TestReaperGrandfatherLastUsed: the startup one-shot stamps every pre-existing
// template / snapshot-template lacking a sidecar, is absence-guarded (never resets an
// existing one), and only stamps template dirs that actually hold a rootfs.
func TestReaperGrandfatherLastUsed(t *testing.T) {
	root := t.TempDir()
	withDataRoot(t, root)

	mkdir := func(parts ...string) string {
		p := filepath.Join(append([]string{root}, parts...)...)
		if err := os.MkdirAll(p, 0755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	// templates/a has a rootfs, no sidecar → should be stamped.
	a := mkdir("templates", "a")
	if err := os.WriteFile(filepath.Join(a, "rootfs.ext4"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	// templates/c has a rootfs AND an existing OLD sidecar → must be preserved.
	c := mkdir("templates", "c")
	if err := os.WriteFile(filepath.Join(c, "rootfs.ext4"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	oldStamp := time.Now().Add(-500 * time.Hour).UTC().Format(time.RFC3339)
	if err := os.WriteFile(filepath.Join(c, lastUsedName), []byte(oldStamp), 0644); err != nil {
		t.Fatal(err)
	}
	// templates/nofs has NO rootfs → must NOT be stamped.
	nofs := mkdir("templates", "nofs")
	// snapshot-templates/b → stamped unconditionally.
	b := mkdir("snapshot-templates", "b")

	grandfatherLastUsed()

	if _, ok := readLastUsed(a); !ok {
		t.Fatal("grandfather did not stamp templates/a (rootfs present, no sidecar)")
	}
	if _, ok := readLastUsed(b); !ok {
		t.Fatal("grandfather did not stamp snapshot-templates/b")
	}
	if got, _ := os.ReadFile(filepath.Join(c, lastUsedName)); strings.TrimSpace(string(got)) != oldStamp {
		t.Fatalf("grandfather RESET an existing sidecar (got %q; want %q) — must be absence-guarded", got, oldStamp)
	}
	if _, err := os.Stat(filepath.Join(nofs, lastUsedName)); !os.IsNotExist(err) {
		t.Fatalf("grandfather stamped a rootfs-less template dir (err=%v)", err)
	}
}
