//go:build linux

package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The tools a root volume's seed is made with do their work in the jail: a
// template's image without a journal is checked, grown, read and given one.
func TestVolImageToolGrowsARealImage(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root for the jail")
	}
	if os.Getenv("PT_SKIP_JAIL") != "" {
		t.Skip("PT_SKIP_JAIL")
	}
	img := filepath.Join(t.TempDir(), "seed.img")
	if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-b", "4096", "-O", "^has_journal", img, "32M").CombinedOutput(); err != nil {
		t.Skipf("mkfs.ext4: %v: %s", err, out)
	}
	if err := os.Truncate(img, 128<<20); err != nil {
		t.Fatal(err)
	}
	run := func(argv ...string) string {
		t.Helper()
		out, err := volImageTool(context.Background(), img, append(argv, img)...)
		if err != nil {
			t.Fatalf("%v: %v: %s", argv, err, out)
		}
		return string(out)
	}
	run("e2fsck", "-fy")
	run("resize2fs")
	if head := run("dumpe2fs", "-h"); strings.Contains(head, "has_journal") || !strings.Contains(head, "Block count:              32768") {
		t.Fatalf("after the grow:\n%s", head)
	}
	run("tune2fs", "-O", "has_journal")
	if head := run("dumpe2fs", "-h"); !strings.Contains(head, "has_journal") {
		t.Fatalf("no journal:\n%s", head)
	}
	run("e2fsck", "-fn")
}
