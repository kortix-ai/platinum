package volgw

import (
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// chown gives p another owner, as a sandbox's drive-owner daemon does at
// boot: the bytes stay, the inode's owner and ctime change.
func chown(r *mergeRig, fs *volimg.Volfs, p string, uid uint32) {
	e, err := fs.Stat(p)
	r.must(err)
	a := volimg.AttrsOf(e)
	a.UID, a.GID = uid, uid
	a.CtimeNs = e.CtimeNs + 1
	_, err = fs.SetAttr(p, a, false, nil)
	r.must(err)
}

// withSameBytesRead runs the test with a smaller compare budget, so a file
// of a few MiB is past it.
func withSameBytesRead(t *testing.T, n int64) {
	old := maxSameBytesRead
	maxSameBytesRead = n
	t.Cleanup(func() { maxSameBytesRead = old })
}

// Two mounts of a drive each give the same large file a new owner and no
// new byte (two sandboxes whose runtime users differ, booting at once).
// Their commits merge in one batch: the second finds head's version changed
// since its base, but both hold the base's bytes, so there is no conflict
// and no copy, however large the file. Before, a file past the compare cap
// was taken as different unread and kept as "(conflict …)".
func TestDriveOwnerChangesOfALargeFileMakeNoConflictCopy(t *testing.T) {
	withSameBytesRead(t, 1<<20)
	r := newMergeRig(t, 0)
	big := benchBytes(7, 6<<20+12345)
	head := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("me", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "me/archive.zip", big)
	})
	a := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) { chown(r, fs, "me/archive.zip", 1000) })
	b := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) { chown(r, fs, "me/archive.zip", 1001) })
	tree := mergeBoth(t, r, foldCase{head: head, jobs: []MergeJob{
		driveJob("a", "mA", a, head, false), driveJob("b", "mB", b, head, false)}})
	if strings.Contains(tree, "conflict") || !strings.Contains(lineOf(tree, "me/archive.zip"), sumOf(big)) {
		t.Fatalf("an owner change made a conflict copy:\n%s", tree)
	}
}

// Two mounts writing different bytes into the large file still conflict:
// the compare decides by content, and different content keeps both.
func TestDriveLargeFileWithDifferentBytesKeepsBoth(t *testing.T) {
	withSameBytesRead(t, 1<<20)
	r := newMergeRig(t, 0)
	big := benchBytes(7, 6<<20+12345)
	head := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("me", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "me/archive.zip", big)
	})
	edit := func(seed int) []byte {
		b := append([]byte(nil), big...)
		copy(b[3<<20:], benchBytes(seed, 100))
		return b
	}
	a := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "me/archive.zip", edit(1)) })
	b := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "me/archive.zip", edit(2)) })
	tree := mergeBoth(t, r, foldCase{head: head, jobs: []MergeJob{
		driveJob("a", "mA", a, head, false), driveJob("b", "mB", b, head, false)}})
	if !strings.Contains(tree, "me/archive (conflict ") {
		t.Fatalf("two different versions kept only one:\n%s", tree)
	}
}
