package main

// A template clone's guest RAM mapped from the template's image instead of copied into it
// (host env PT_CH_RESTORE_MMAP, off by default; CH patch 0017, infra/ch/patches).
//
// Every restoreClone today copies the template's memory-ranges into the clone's own memory: CH
// serves the guest's faults through userfaultfd and a background prefault copies every data page
// (0004/0007/0014), ~275 MiB for the base node22 image. In a burst that copy is most of the
// hosts' CPU (prod OVH 2026-12-24 09:02Z, 50 restores at once: restoreClone TOTAL 242 ms for the
// first ten, 784 ms for the last ten, every phase growing with the queue; the prefault ~44% of
// the storm's CPU on an earlier measurement).
//
// With PT_CH_RESTORE_MMAP=1 the agent leaves "restore-mmap" beside the clone's memory-ranges and
// CH maps each guest RAM region from the image MAP_PRIVATE (copy-on-write): the guest reads the
// host's page cache of the image, shared by every clone of it in the same org (each org maps its own
// reflink of the image, orgMemoryImage), and a page is copied only when the guest writes it. CH logs its "prefault done" line at once (nothing is left to fault in), so the
// snapshot, kill and CPU-headroom gates read the restore as complete, which it is: a snapshot of
// such a VM reads each page from the guest's copy or the image (CH 0017's sparse writer).
// PT_CH_RESTORE_MMAP=populate also maps the image's data pages in at restore (MADV_POPULATE_READ,
// no copy), so the guest's first reads of them take no host page fault.
//
// CH falls back to the copy by itself when the VM has anything that needs shared guest memory
// (vhost-user, virtio-fs, VFIO, vDPA, virtio-mem, hugepages) or the table does not map whole
// regions, and says so in ch.log. The image is never written in place while clones map it: a
// re-bake removes the template and writes a new one, zero-hole passes only turn zero pages into
// holes (the file reads back the same), and a clone's stop writes its own stop-snap.
//
// Never for a restore that records the template's wake-up list or its misses (template_hot.go):
// those need the faults this mode does not take.

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"golang.org/x/sys/unix"
)

// restoreMmapFile is CH 0017's marker beside the clone's memory-ranges.
const restoreMmapFile = "restore-mmap"

// restoreMmapProbe is one string literal of CH 0017 (its "prefault done" line for a mapped restore):
// a binary holding it can map. restore_mmap_test.go checks the patch still carries it whole.
const restoreMmapProbe = "privately (restore-mmap), nothing copied"

var chHasRestoreMmap = func() bool { return chBinaryHas(chBinary, restoreMmapProbe) }

// orgImagePrefix names a template's per-org image: memory-ranges.org-<org id>, beside the template's own.
const orgImagePrefix = "memory-ranges.org-"

// restoreMmapWanted is the marker's content for this host's PT_CH_RESTORE_MMAP ("" for 1,
// "populate" for populate), and whether the mode is on at all.
func restoreMmapWanted() (string, bool) {
	switch strings.TrimSpace(os.Getenv("PT_CH_RESTORE_MMAP")) {
	case "1", "on", "true":
		return "", true
	case "populate":
		return "populate\n", true
	}
	return "", false
}

// isTemplateSnapDirFn is isTemplateSnapDir (template_hot.go), a seam for the tests.
var isTemplateSnapDirFn = isTemplateSnapDir

var validOrgID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// orgImageLocks serialises the making of one template's image for one org (two restores of a burst).
var orgImageLocks sync.Map

// orgMemoryImage is snapDir's memory-ranges as orgID's own inode: a reflink (FICLONE) made once per org
// per template image on this host, beside the template, and removed with it (a re-bake or an eviction
// removes the template's directory). The page cache is per inode, so clones of one org share the image's
// physical pages and clones of two orgs never do: a mapped restore gives one tenant no page another
// tenant's guest reads (a Flush+Reload or KSM-style channel), as the copy never did. The reflink shares
// the disk blocks, so it costs no disk. On a file system without reflink it fails, and the restore copies.
//
// An image is reused only when its sidecar (<image>.src) names the template's memory-ranges as it is now
// (device, inode, size, mtime): a template replaced since (a re-capture) gets a new image. A template
// replaced while the copy runs (the path no longer names the file that was copied, or that file changed)
// fails the copy, so an old image never lands under a new template's sidecar.
var orgMemoryImage = func(snapDir, orgID string) (string, error) {
	if !validOrgID.MatchString(orgID) {
		return "", fmt.Errorf("org id %q", orgID)
	}
	dst := filepath.Join(snapDir, orgImagePrefix+orgID)
	sidecar := dst + ".src"
	mu, _ := orgImageLocks.LoadOrStore(dst, &sync.Mutex{})
	mu.(*sync.Mutex).Lock()
	defer mu.(*sync.Mutex).Unlock()
	srcPath := filepath.Join(snapDir, "memory-ranges")
	src, err := os.Open(srcPath)
	if err != nil {
		return "", err
	}
	defer src.Close()
	id, err := fileIdentity(src)
	if err != nil {
		return "", err
	}
	if b, err := os.ReadFile(sidecar); err == nil && string(b) == id {
		if fi, err := os.Lstat(dst); err == nil && fi.Mode().IsRegular() {
			return dst, nil
		}
	}
	_ = os.Remove(sidecar) // from here on no sidecar vouches for whatever image is at dst
	tmp := fmt.Sprintf("%s.tmp-%d", dst, os.Getpid())
	_ = os.Remove(tmp)
	sfi, err := src.Stat()
	if err != nil {
		return "", err
	}
	out, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, sfi.Mode().Perm())
	if err != nil {
		return "", err
	}
	fail := func(err error) (string, error) {
		out.Close()
		_ = os.Remove(tmp)
		return "", err
	}
	if err := orgImageClone(out, src); err != nil {
		return fail(fmt.Errorf("reflink: %w", err))
	}
	if orgImageBeforeRename != nil {
		orgImageBeforeRename()
	}
	// The file copied must still be the template's memory-ranges, unchanged.
	if now, err := pathIdentity(srcPath); err != nil || now != id {
		return fail(fmt.Errorf("the template's memory-ranges changed during the copy"))
	}
	if again, err := fileIdentity(src); err != nil || again != id {
		return fail(fmt.Errorf("the template's memory-ranges changed during the copy"))
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	// The sidecar last: an image without one is made again, never reused.
	if err := os.WriteFile(sidecar+".tmp", []byte(id), 0o600); err == nil {
		_ = os.Rename(sidecar+".tmp", sidecar)
	}
	return dst, nil
}

// orgImageClone is the reflink (FICLONE) of src into dst; a seam for the tests.
var orgImageClone = func(dst, src *os.File) error {
	return unix.IoctlFileClone(int(dst.Fd()), int(src.Fd()))
}

// orgImageBeforeRename runs between the copy and its checks; a seam for the tests (nil).
var orgImageBeforeRename func()

// fileIdentity is "dev ino size mtime_ns" of an open file.
func fileIdentity(f *os.File) (string, error) {
	var st unix.Stat_t
	if err := unix.Fstat(int(f.Fd()), &st); err != nil {
		return "", err
	}
	return identityOf(&st), nil
}

// pathIdentity is fileIdentity of what path names now (not following a final symlink).
func pathIdentity(path string) (string, error) {
	var st unix.Stat_t
	if err := unix.Lstat(path, &st); err != nil {
		return "", err
	}
	return identityOf(&st), nil
}

func identityOf(st *unix.Stat_t) string {
	return fmt.Sprintf("%d %d %d %d", st.Dev, st.Ino, st.Size, st.Mtim.Nano())
}

// restoreMmapImage decides, before restoreCloneFrom links the clone's memory-ranges, what it links to
// and why a mapped restore is off: the template's own image (and a reason) unless this host maps
// restores, the image is a template's, CH can, and the org has (or now gets) its own image.
func restoreMmapImage(img cloneImage) (target, blocked string) {
	target = filepath.Join(img.snapDir, "memory-ranges")
	if _, on := restoreMmapWanted(); !on {
		return target, ""
	}
	switch {
	case !isTemplateSnapDirFn(img.snapDir):
		return target, "off(not a template clone)"
	case !chHasRestoreMmap():
		return target, "off(ch cannot)"
	case img.orgID == "":
		return target, "off(no org)"
	}
	p, err := orgMemoryImage(img.snapDir, img.orgID)
	if err != nil {
		return target, "off(org image: " + err.Error() + ")"
	}
	return p, ""
}

// restoreMmapPrepare leaves the marker in jailDir/snapName when the host asks for it and nothing
// blocked it (restoreMmapImage's reason, or a restore that records the template's wake-up list),
// and removes an earlier session's otherwise. Never fails the restore; logs its decision.
func restoreMmapPrepare(sandboxID, jailDir, snapName, blocked string, recording bool) {
	content, on := restoreMmapWanted()
	snap, err := openJailDir(jailDir, snapName)
	if err != nil {
		if on {
			log.Printf("[perf] %s restore-mmap off(snap dir: %v)", sandboxID, err)
		}
		return
	}
	defer unix.Close(snap)
	_ = unix.Unlinkat(snap, restoreMmapFile, 0) // an earlier session's
	if !on {
		return
	}
	why := "on"
	if content != "" {
		why = "on(populate)"
	}
	switch {
	case blocked != "":
		why = blocked
	case recording:
		why = "off(recording the wake-up list)"
	default:
		if err := writeAtNew(snap, restoreMmapFile, []byte(content)); err != nil {
			why = "off(marker not writable)"
		}
	}
	log.Printf("[perf] %s restore-mmap %s", sandboxID, why)
}
