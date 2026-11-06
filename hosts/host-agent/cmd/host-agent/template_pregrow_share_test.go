//go:build linux

package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	fiemapExtentLast   = 0x0001
	fiemapExtentShared = 0x2000
)

// unsharedBytes is what p alone pays for on disk: every allocated extent
// FIEMAP does not flag shared. Holes cost nothing and are not extents.
func unsharedBytes(t *testing.T, p string) int64 {
	t.Helper()
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var own int64
	for start := uint64(0); ; {
		req := &fiemapReq{hdr: fiemapHdr{Start: start, Length: ^uint64(0) - start, Flags: fiemapFlagSync, ExtentCount: fiemapMaxExtents}}
		if _, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), uintptr(fsIocFiemap), uintptr(unsafe.Pointer(req))); errno != 0 {
			t.Skipf("FIEMAP unsupported for %s (%v)", p, errno)
		}
		n := int(req.hdr.MappedExtents)
		if n == 0 {
			return own
		}
		for _, e := range req.extents[:n] {
			if e.Flags&fiemapExtentShared == 0 {
				own += int64(e.Length)
			}
			if e.Flags&fiemapExtentLast != 0 {
				return own
			}
			start = e.Logical + e.Length
		}
	}
}

// The copy a variant is grown in is made by the template cloner, from the
// template, and by nothing else; and the production cloner is a reflink that
// refuses to degrade to a byte copy.
func TestPregrowCopiesTheTemplateThroughTheCloner(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	plain := templateJournalCopy
	var calls [][2]string
	templateJournalCopy = func(src, dst string) error {
		calls = append(calls, [2]string{src, dst})
		return plain(src, dst)
	}
	v := mustVariant(t, tpl, 1)
	if len(calls) != 1 || calls[0][0] != tpl || calls[0][1] != v+".tmp" {
		t.Fatalf("cloner calls %v, want exactly one %s -> %s.tmp", calls, tpl, v)
	}
	src, err := os.ReadFile("template_journal.go")
	if err != nil {
		t.Fatal(err)
	}
	i := strings.Index(string(src), "var templateJournalCopy = func")
	if i < 0 || !strings.Contains(string(src)[i:i+300], `"cp", "--reflink=always"`) {
		t.Fatal("the production template cloner is no longer `cp --reflink=always`")
	}
}

// resize2fs "zeroes" the new groups' inode tables with FALLOC_FL_ZERO_RANGE,
// which allocates them (1/16 of the added size at this image's inode ratio).
// The variant must hold them as holes: it allocates what the template does,
// plus the metadata the grow genuinely writes. Any filesystem that can punch.
func TestPregrownVariantAllocatesOnlyWhatTheGrowWrites(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	if err := prepareTemplateJournal(tpl); err != nil { // so the variant adds none
		t.Fatal(err)
	}
	v := mustVariant(t, tpl, 2)
	if extra := allocatedOnDisk(t, v) - allocatedOnDisk(t, tpl); extra > 4<<20 {
		t.Fatalf("the 2G variant allocates %d MiB more than its 256 MiB template; its zeroed inode tables were not returned to holes", extra>>20)
	}
	if out, err := exec.Command("e2fsck", "-fn", v).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck on the variant: %v: %s", err, out)
	}
}

// The real thing, on a filesystem that reflinks (prod: XFS reflink=1): the
// variant shares every block of the template and owns only what the grow
// wrote. Skips where FICLONE is unsupported (overlayfs, tmpfs); run it with
// TMPDIR on a loop-mounted XFS (see the PR for the docker recipe).
func TestPregrownVariantSharesTheTemplatesExtents(t *testing.T) {
	root, tpl := templateJournalFixture(t)
	needResize2fs(t)
	ficloneOrSkip(t, root)
	templateJournalCopy = func(src, dst string) error { return exec.Command("cp", "--reflink=always", src, dst).Run() }
	if err := prepareTemplateJournal(tpl); err != nil {
		t.Fatal(err)
	}
	// Some data for the variant to share.
	if out, err := exec.Command("sh", "-c", "head -c 64M /dev/urandom > "+root+"/blob && debugfs -w -R 'write "+root+"/blob blob' "+tpl).CombinedOutput(); err != nil {
		t.Fatalf("write data into the template: %v: %s", err, out)
	}
	v := mustVariant(t, tpl, 2)
	own := unsharedBytes(t, v)
	t.Logf("variant: %d MiB allocated, %d MiB of it not shared with the template", allocatedOnDisk(t, v)>>20, own>>20)
	if own > 4<<20 {
		t.Fatalf("the 2G variant owns %d MiB the template does not share", own>>20)
	}
}
