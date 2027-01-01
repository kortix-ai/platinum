package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A sandbox.backup whose source rootfs was swept by a concurrent stop/archive
// must come back as the subject-gone race both benign-failure matchers silence,
// NOT as a reflink-capability page. Prod 2026-10-09: one org churning sandboxes
// enqueued backups that lost the race to archive, and each produced a
// "cp: cannot stat … No such file or directory" that paged on-call as if the
// host filesystem could not reflink.
func TestBackupCloneFailureSourceGoneIsBenign(t *testing.T) {
	gone := filepath.Join(t.TempDir(), "rootfs.ext4") // never created
	msg := backupCloneFailureMsg("sbx_01M3A4RG70NRGFJDX6S2S5Q1AE", gone,
		errors.New("exit status 1"),
		[]byte("cp: cannot stat '"+gone+"': No such file or directory"))

	if !isSubjectGoneFailure("sandbox.backup", msg) {
		t.Fatalf("gone-source backup failure must classify as subject-gone (so it stops paging), got %q", msg)
	}
	if strings.Contains(msg, "reflink-capable filesystem") {
		t.Fatalf("gone-source failure must not carry the misleading filesystem diagnosis, got %q", msg)
	}
}

// A cp failure with the source STILL PRESENT is a genuine reflink problem (full
// disk, non-reflink fs, permissions) and must keep its operator diagnosis and
// keep paging — the fix must not blanket-silence every cp failure.
func TestBackupCloneFailureRealReflinkStillPages(t *testing.T) {
	src := filepath.Join(t.TempDir(), "rootfs.ext4")
	if err := os.WriteFile(src, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	msg := backupCloneFailureMsg("sbx_x", src,
		errors.New("exit status 1"),
		[]byte("cp: failed to clone: Operation not supported"))

	if isSubjectGoneFailure("sandbox.backup", msg) {
		t.Fatalf("a real reflink failure must still page, got benign: %q", msg)
	}
	if !strings.Contains(msg, "reflink-capable filesystem (XFS reflink=1)") {
		t.Fatalf("real reflink failure lost its operator diagnosis: %q", msg)
	}
}
