package volimg

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"testing"
)

// An image taken without a freeze carries old free totals: Linux keeps them
// in memory and writes them at a freeze or an unmount. An open counts them
// from the groups, so the usage it tells is right; a session that only reads
// leaves the image as it was, and one that writes puts them right with its
// flush. Needs PT_VOLFS_TEST_HELPER and e2fsprogs.
func TestAnOpenCountsTheFreeTotals(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("e2fsck"); err != nil {
		t.Skip("e2fsck is not installed")
	}
	img := gunzipCut(t, "wrap")
	replayCut(t, helper, img)
	// It exits 0 over a wrong total: its words count, not its exit code.
	e2fsck := func() string {
		out, _ := exec.Command("e2fsck", "-fn", img).CombinedOutput()
		return string(out)
	}
	counted := regexp.MustCompile(`Free (?:blocks|inodes) count wrong \(\d+, counted=(\d+)\)`).FindAllStringSubmatch(e2fsck(), -1)
	if len(counted) != 2 {
		t.Fatalf("the cut does not carry two old totals:\n%s", e2fsck())
	}
	before, err := os.ReadFile(img)
	if err != nil {
		t.Fatal(err)
	}
	session := func(rw bool) FSOpenInfo {
		t.Helper()
		f, err := os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, RW: rw}, fileIO{f})
		if err != nil {
			t.Fatal(err)
		}
		defer fs.Kill()
		if rw {
			err = fs.Flush()
		}
		if err == nil {
			err = fs.Close()
		}
		if err != nil {
			t.Fatal(err)
		}
		return fs.Info
	}
	if got := session(false); fmt.Sprint(got.FreeBlocks, got.FreeInodes) != counted[0][1]+" "+counted[1][1] {
		t.Fatalf("the open tells %d free blocks and %d free inodes, e2fsck counts %s and %s", got.FreeBlocks, got.FreeInodes, counted[0][1], counted[1][1])
	}
	after, err := os.ReadFile(img)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("a session that only reads changed the image")
	}
	session(true)
	if out := e2fsck(); strings.Contains(out, "wrong") {
		t.Fatalf("after a session that writes:\n%s", out)
	}
}

// A thaw sets the recovery flag again at once, so a save cut just after one
// carries it over an empty log. Linux recovers nothing from that and mounts
// it, and so an open for writing takes it, the flag gone with its flush. Over
// a log that holds something the image is not whole: that open is refused.
// Needs PT_VOLFS_TEST_HELPER and debugfs.
func TestAnOpenForWritingAsksTheLogNotTheFlag(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("debugfs"); err != nil {
		t.Skip("debugfs is not installed")
	}
	img := gunzipCut(t, "wrap")
	open := func() error {
		f, err := os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, RW: true}, fileIO{f})
		if err != nil {
			return err
		}
		defer fs.Kill()
		if err := fs.Flush(); err != nil {
			return err
		}
		return fs.Close()
	}
	flagged := func() bool {
		out, err := exec.Command("debugfs", "-R", "stats -h", img).Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.Contains(string(out), "needs_recovery")
	}
	if err := open(); err == nil || !strings.Contains(err.Error(), "needs recovery") {
		t.Fatalf("an open over a log that holds something: %v, want it refused", err)
	}
	replayCut(t, helper, img)
	if out, err := exec.Command("debugfs", "-w", "-R", "feature needs_recovery", img).CombinedOutput(); err != nil || !flagged() {
		t.Fatalf("debugfs: %v %s", err, out)
	}
	if err := open(); err != nil {
		t.Fatalf("an open over an empty log: %v", err)
	}
	if flagged() {
		t.Fatal("the flag is still there after a session that wrote")
	}
}
