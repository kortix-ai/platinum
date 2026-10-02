package volimg

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A crash-consistent commit (the VM gone without a freeze: a delete, a stop
// after the agent was killed) replays the guest's journal before it is
// published. The replay must leave a filesystem the kernel mounts: it marked
// the log empty but left the journal superblock's checksum stale, and every
// such commit with a checksummed journal failed to mount (EBADMSG).
// Needs root, a loop device, e2fsprogs and PT_VOLFS_TEST_HELPER.
func TestJournalReplayLeavesAMountableImage(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" || os.Geteuid() != 0 {
		t.Skip("needs root and PT_VOLFS_TEST_HELPER")
	}
	run := func(name string, args ...string) string {
		t.Helper()
		out, err := exec.Command(name, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s %v: %v\n%s", name, args, err, out)
		}
		return string(out)
	}
	dir := t.TempDir()
	img, dirty, mnt := filepath.Join(dir, "img"), filepath.Join(dir, "dirty"), filepath.Join(dir, "mnt")
	run(helper, "mkfs", "--size", fmt.Sprint(128<<20), "--out", img)
	if err := os.Mkdir(mnt, 0o755); err != nil {
		t.Fatal(err)
	}
	run("mount", "-o", "loop", img, mnt)
	mounted := true
	defer func() {
		if mounted {
			_ = exec.Command("umount", mnt).Run()
		}
	}()
	// Committed transactions the journal has not checkpointed yet: the state
	// an epoch taken without a freeze captures.
	for i := 0; i < 200; i++ {
		d := filepath.Join(mnt, fmt.Sprintf("d%d", i%10))
		_ = os.MkdirAll(d, 0o755)
		if err := os.WriteFile(filepath.Join(d, fmt.Sprintf("f%d", i)), []byte(strings.Repeat("x", 3000)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 200; i += 3 {
		_ = os.Remove(filepath.Join(mnt, fmt.Sprintf("d%d", i%10), fmt.Sprintf("f%d", i)))
	}
	run("sync")
	run("cp", "--sparse=always", img, dirty)
	run("umount", mnt)
	mounted = false
	if h := run("dumpe2fs", "-h", dirty); !strings.Contains(h, "needs_recovery") {
		t.Fatalf("the copy has no journal to replay:\n%s", h)
	}

	f, err := os.OpenFile(dirty, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, ReplayJournal: true}, fileIO{f})
	if err != nil {
		t.Fatal(err)
	}
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	f.Close()

	if out, err := exec.Command("e2fsck", "-fn", dirty).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck after the replay: %v\n%s", err, out)
	}
	run("mount", "-o", "loop", dirty, mnt)
	mounted = true
	if _, err := os.Stat(filepath.Join(mnt, "d1", "f1")); err != nil {
		t.Fatalf("a committed file is missing after the replay: %v", err)
	}
}
