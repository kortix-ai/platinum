package main

// Tests for the guest convenience symlink added by PT-814: attachVolume
// best-effort links a human-readable path (e.g. /mnt/project-data) beside a
// volume's real, id-based mount point. See volumes.go for the design notes.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unicode"
)

// --- slug rule -----------------------------------------------------------

func TestVolumeNameSlug(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"simple", "project-data", "project-data"},
		{"already lowercase with spaces", "project data", "project-data"},
		{"mixed case with spaces", "Project Data", "project-data"},
		{"issue example", "grumpy man rajan", "grumpy-man-rajan"},
		{"unicode + emoji mixed", "claudetest-共有ボリューム🚀", "claudetest-共有ボリューム"},
		{"emoji only", "🚀🔥🎉", ""},
		{"punctuation only", "!!!???...", ""},
		{"empty", "", ""},
		{"whitespace only", "   ", ""},
		{"repeated separators collapse", "a   --  __ b", "a-b"},
		{"leading and trailing separators trimmed", "  -_.hello.-_  ", "hello"},
		{"single word", "Volume1", "volume1"},
		{"numbers and letters", "backup_2024_v2", "backup-2024-v2"},
		{"traversal-looking name is still just letters", "..", ""},
		{"slash in name never survives", "a/b/c", "a-b-c"},
		{"injection-looking name has no shell syntax left", "$(reboot)", "reboot"},
		{"backticks stripped to letters", "`touch pwned`", "touch-pwned"},
		{"semicolon command stripped", "; rm -rf /", "rm-rf"},
		{"embedded newline stripped", "foo\nbar", "foo-bar"},
		{"quotes stripped", `foo"bar'baz`, "foo-bar-baz"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := volumeNameSlug(tc.in)
			if got != tc.want {
				t.Fatalf("volumeNameSlug(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestVolumeNameSlugVeryLong(t *testing.T) {
	// A name long enough that the naive (unbounded) slug would blow past a
	// normal filesystem component length. The slug must be capped so
	// "/mnt/<slug>" stays within the 255-ish component budget mount_path is
	// already held to, and capping must not split a multi-byte rune or
	// leave a trailing separator.
	long := strings.Repeat("a", 400)
	slug := volumeNameSlug(long)
	if len(slug) > maxVolumeNameSlugLen {
		t.Fatalf("slug length %d exceeds cap %d", len(slug), maxVolumeNameSlugLen)
	}
	if slug == "" {
		t.Fatal("expected a non-empty slug for a long all-letter name")
	}
	if strings.HasSuffix(slug, "-") {
		t.Fatalf("slug %q must not end in a trailing separator after truncation", slug)
	}

	// A long name built from multi-byte runes must truncate on a rune
	// boundary — cutting mid-rune would produce invalid UTF-8 in a guest
	// path.
	longUnicode := strings.Repeat("共有ボリューム-", 60)
	slugUnicode := volumeNameSlug(longUnicode)
	if len(slugUnicode) > maxVolumeNameSlugLen {
		t.Fatalf("unicode slug length %d exceeds cap %d", len(slugUnicode), maxVolumeNameSlugLen)
	}
	if !isValidUTF8(slugUnicode) {
		t.Fatalf("truncated unicode slug is not valid UTF-8: %q", slugUnicode)
	}
}

func isValidUTF8(s string) bool {
	for _, r := range s {
		if r == '�' {
			// Only actually invalid if the source bytes were bad — since we
			// build via WriteRune from valid runes, any replacement char here
			// signals a truncation bug, not real input.
			return false
		}
	}
	return true
}

// --- shape guarantee -------------------------------------------------------

func TestGuestVolumeSymlinkPathShape(t *testing.T) {
	// Every non-empty slug volumeNameSlug can produce must resolve to
	// exactly "/mnt/<slug>": one component, never "/", never "." or "..",
	// never anything that escapes /mnt.
	names := []string{
		"project-data", "grumpy man rajan", "claudetest-共有ボリューム🚀",
		"Project_Data", "..", ".", "a/b", "///", "$(reboot)", "`id`",
		strings.Repeat("x", 500),
	}
	for _, name := range names {
		slug := volumeNameSlug(name)
		if slug == "" {
			continue // no symlink attempted; nothing to check
		}
		if strings.ContainsRune(slug, '/') {
			t.Fatalf("slug %q (from name %q) contains a path separator", slug, name)
		}
		if slug == "." || slug == ".." {
			t.Fatalf("slug %q (from name %q) is a traversal segment", slug, name)
		}
		path, err := guestVolumeSymlinkPath(slug)
		if err != nil {
			t.Fatalf("guestVolumeSymlinkPath(%q) unexpected error: %v", slug, err)
		}
		if path != guestMountRoot+slug {
			t.Fatalf("path = %q, want %q", path, guestMountRoot+slug)
		}
		if filepath.Dir(path) != "/mnt" {
			t.Fatalf("path %q escaped /mnt", path)
		}
	}
}

func TestGuestVolumeSymlinkPathRejectsBadShapes(t *testing.T) {
	// These slugs could never actually come out of volumeNameSlug (its
	// charset excludes "/" entirely), but guestVolumeSymlinkPath is the
	// last line of defense before a path reaches the guest, so it must
	// reject them anyway rather than trust the caller.
	bad := []string{"", ".", "..", "a/b", "/etc/passwd", "../../etc/passwd", "a/../../b"}
	for _, slug := range bad {
		if _, err := guestVolumeSymlinkPath(slug); err == nil {
			t.Fatalf("guestVolumeSymlinkPath(%q) should have been rejected", slug)
		}
	}
}

// --- injection cannot execute ----------------------------------------------

// TestGuestVolumeSymlinkCreateScriptRejectsInjection runs the ACTUAL script
// createGuestVolumeNameSymlink hands to guestExec, through the exact argv
// shape the in-VM agent uses (exec.Command(argv[0], argv[1:]...) — see
// hosts/invm-agent/cmd/invm-agent/main.go's exec handler), with a slug
// argument built from classic shell-injection payloads. It asserts the
// payload's embedded command never actually runs: the slug reaches the
// script only as $1, a positional parameter, never as text the shell
// re-parses, so "$(...)", backticks, ";", a literal newline, and quote
// characters are all inert data.
func TestGuestVolumeSymlinkCreateScriptRejectsInjection(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no /bin/sh available to exercise the guest script locally")
	}
	dir := t.TempDir()
	mountPath := filepath.Join(dir, "vol_mount") // never needs to exist for this test

	payloads := []string{
		"$(touch " + filepath.Join(dir, "marker-subshell") + ")",
		"`touch " + filepath.Join(dir, "marker-backtick") + "`",
		"; touch " + filepath.Join(dir, "marker-semicolon"),
		"a\ntouch " + filepath.Join(dir, "marker-newline"),
		`' ; touch ` + filepath.Join(dir, "marker-squote") + ` #`,
		`" ; touch ` + filepath.Join(dir, "marker-dquote") + ` #`,
		"$(reboot)",
		"a && touch " + filepath.Join(dir, "marker-and"),
		"a || touch " + filepath.Join(dir, "marker-or"),
		"a | touch " + filepath.Join(dir, "marker-pipe"),
	}

	script := guestVolumeSymlinkCreateScript(mountPath)
	for _, payload := range payloads {
		// This is exactly the argv createGuestVolumeNameSymlink passes to
		// guestExec, run the way the in-VM agent actually executes it:
		// exec.Command(argv[0], argv[1:]...) with NO extra shell layer.
		cmd := exec.Command("sh", "-c", script, "sh", payload)
		out, _ := cmd.CombinedOutput()
		_ = out // failure/success of ln -s under a weird path is not the point

		matches, _ := filepath.Glob(filepath.Join(dir, "marker-*"))
		if len(matches) > 0 {
			t.Fatalf("payload %q executed as shell code (found %v); output: %s", payload, matches, out)
		}
	}
}

// TestVolumeNameSlugNeutralizesInjectionBeforeItReachesTheShell is the
// belt to TestGuestVolumeSymlinkCreateScriptRejectsInjection's suspenders:
// even before considering how the shell treats $1, the slug charset itself
// (unicode letters/marks/numbers and "-" only) cannot contain any character
// a shell would treat as syntax.
func TestVolumeNameSlugNeutralizesInjectionBeforeItReachesTheShell(t *testing.T) {
	dangerous := []string{
		"$(reboot)", "`id`", "; rm -rf /", "a\nb", `"; touch x; "`, "$(", "${PATH}",
		"a&&b", "a||b", "a|b", "a>b", "a<b", "a\\b", "a\tb",
	}
	for _, name := range dangerous {
		slug := volumeNameSlug(name)
		for _, r := range slug {
			if r == '-' {
				continue
			}
			if !isLetterMarkOrNumber(r) {
				t.Fatalf("slug %q (from %q) contains non letter/mark/number/hyphen rune %q", slug, name, r)
			}
		}
	}
}

// --- detach cleanup: unlink only the exact symlink ------------------------

func TestShouldRemoveGuestVolumeSymlink(t *testing.T) {
	const mountPath = "/mnt/vol_01M1MHD4YPYDRTMFX5A5BQ22TA"
	cases := []struct {
		name     string
		isSymlnk bool
		target   string
		want     bool
	}{
		{"not a symlink at all (regular file/dir)", false, "", false},
		{"not a symlink, but coincidentally named like the target", false, mountPath, false},
		{"symlink to a completely different target", true, "/mnt/some-other-volume", false},
		{"symlink to a path that merely shares a prefix", true, mountPath + "-extra", false},
		{"symlink to a parent of the mount path", true, "/mnt", false},
		{"symlink pointing at exactly the mount path", true, mountPath, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := shouldRemoveGuestVolumeSymlink(tc.isSymlnk, tc.target, mountPath)
			if got != tc.want {
				t.Fatalf("shouldRemoveGuestVolumeSymlink(%v, %q, %q) = %v, want %v", tc.isSymlnk, tc.target, mountPath, got, tc.want)
			}
		})
	}
}

// TestGuestVolumeSymlinkCleanupScriptOnRealFilesystem exercises the actual
// cleanup script end-to-end against a real directory standing in for /mnt,
// proving the in-guest scan-and-compare behaviour matches
// shouldRemoveGuestVolumeSymlink: only a symlink whose target is exactly
// the mount path is removed.
func TestGuestVolumeSymlinkCleanupScriptOnRealFilesystem(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no /bin/sh available")
	}
	mntDir := t.TempDir()
	realMount := filepath.Join(mntDir, "vol_target")
	if err := os.Mkdir(realMount, 0755); err != nil {
		t.Fatal(err)
	}

	otherTarget := filepath.Join(mntDir, "vol_other")
	if err := os.Mkdir(otherTarget, 0755); err != nil {
		t.Fatal(err)
	}

	// A plain directory that happens to be named like something — must be
	// left alone (it is not a symlink).
	plainDir := filepath.Join(mntDir, "plain-dir")
	if err := os.Mkdir(plainDir, 0755); err != nil {
		t.Fatal(err)
	}
	// A symlink pointing elsewhere — must be left alone.
	elsewhereLink := filepath.Join(mntDir, "elsewhere")
	if err := os.Symlink(otherTarget, elsewhereLink); err != nil {
		t.Fatal(err)
	}
	// The correct convenience symlink — must be removed.
	correctLink := filepath.Join(mntDir, "project-data")
	if err := os.Symlink(realMount, correctLink); err != nil {
		t.Fatal(err)
	}

	script := replaceMountRootForTest(t, guestVolumeSymlinkCleanupScript(realMount), mntDir)
	cmd := exec.Command("sh", "-c", script)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("cleanup script failed: %v: %s", err, out)
	}

	if _, err := os.Lstat(correctLink); !os.IsNotExist(err) {
		t.Fatalf("expected the correct symlink to be removed, lstat err = %v", err)
	}
	if _, err := os.Lstat(elsewhereLink); err != nil {
		t.Fatalf("symlink pointing elsewhere must survive cleanup: %v", err)
	}
	if _, err := os.Lstat(plainDir); err != nil {
		t.Fatalf("plain directory must survive cleanup: %v", err)
	}
}

// replaceMountRootForTest substitutes the script's hardcoded /mnt scan root
// with a temp directory standing in for it, so the cleanup script can be
// exercised against a real, disposable filesystem tree instead of the
// guest's actual /mnt.
func replaceMountRootForTest(t *testing.T, script, root string) string {
	t.Helper()
	replaced := strings.Replace(script, "/mnt/*", root+"/*", 1)
	if replaced == script {
		t.Fatal("expected the cleanup script to scan /mnt/*")
	}
	return replaced
}

func isLetterMarkOrNumber(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsMark(r) || unicode.IsNumber(r)
}
