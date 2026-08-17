package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// PROD node-2-replacement (host_A3Z35W12AZT0JSNPAEZ5D7PXEF), 7-day journal:
//
//	restores reporting "rootfs fsck clean" .......  0
//	restores paging "the rootfs was DAMAGED" ..... 20
//	distinct corrections in the whole window .....  12 × "Free blocks count wrong"
//	                                                12 × "Free inodes count wrong"
//
// A gate with no true negatives. Every restore paged, and the alert told the
// reader the backup pipeline was producing corrupt images.
//
// It is not. #596 deliberately stopped pausing the guest for a backup, so every
// backup is a capture of a filesystem that is still allocating and freeing.
// ext4 maintains the superblock's free-block/free-inode summary lazily and does
// not journal it the way it journals metadata, so a capture taken mid-flight
// carries counters no journal replay can reconcile. e2fsck recomputes them and
// exits 1 — the same exit code real corruption produces.
//
// fsckExt4's own measurement table had the adjacent case and not this one:
// "image copied while mounted and DIRTY → exit 0" is a QUIESCENT filesystem,
// where the capture is coherent and replay puts it right. Reproduced, still
// true. The missing row is a capture taken while the filesystem is BUSY, which
// is the only kind production takes.

// The classifier is the load-bearing part, so test it against e2fsck's actual
// wording rather than a paraphrase. Both blocks below are real e2fsck 1.47
// output captured on allen-metal.

const benignLiveCaptureFsck = `e2fsck 1.47.2 (1-Jan-2025)
backup.ext4: recovering journal
Pass 1: Checking inodes, blocks, and sizes
Pass 2: Checking directory structure
Pass 3: Checking directory connectivity
Pass 4: Checking reference counts
Pass 5: Checking group summary information
Free blocks count wrong (124687, counted=123392).
Fix? yes

Free inodes count wrong (32756, counted=32734).
Fix? yes


backup.ext4: ***** FILE SYSTEM WAS MODIFIED *****
backup.ext4: 34/32768 files (5.9% non-contiguous), 7680/131072 blocks
`

// The 2026-08-15 shape: an inode scribbled so a directory entry points at a
// deleted inode. Note it ALSO carries the free-count lines — which is exactly
// why the benign lines cannot be used as a whitelist for the whole run, only
// per line.
const structuralDamageFsck = `e2fsck 1.47.2 (1-Jan-2025)
Pass 1: Checking inodes, blocks, and sizes
Deleted inode 18 has zero dtime.  Fix? yes

Pass 2: Checking directory structure
Entry 'f5' in /dir1 (13) has deleted/unused inode 18.  Clear? yes

Pass 3: Checking directory connectivity
Pass 4: Checking reference counts
Pass 5: Checking group summary information
Block bitmap differences:  -(37890--37891)
Fix? yes

Free blocks count wrong (57174, counted=57176).
Fix? yes

Inode bitmap differences:  -18
Fix? yes

rootfs.ext4: ***** FILE SYSTEM WAS MODIFIED *****
`

func TestALiveCaptureArtefactIsNotStructuralDamage(t *testing.T) {
	got := structuralFsckFindings(benignLiveCaptureFsck)
	if len(got) != 0 {
		t.Fatalf("a backup of a BUSY sandbox was classified as damage %q — this is the 20-alerts-in-7-days, "+
			"zero-clean signature from prod, and paging on it teaches the reader to ignore the alert", got)
	}
}

// The other artefact of capturing a running filesystem: an inode unlinked while
// still open sits on the orphan list, and replay reports the cleanup. Not yet
// seen in the prod window, but it is the same class and must not page when it
// does appear.
func TestOrphanCleanupFromALiveCaptureIsNotDamage(t *testing.T) {
	out := `e2fsck 1.47.2 (1-Jan-2025)
img: recovering journal
Clearing orphaned inode 4231 (uid=0, gid=0, mode=0100644, size=8192)
Truncating orphaned inode 4232 (uid=0, gid=0, mode=0100644, size=0)
Pass 1: Checking inodes, blocks, and sizes
Pass 5: Checking group summary information
Free blocks count wrong (100, counted=98).
Fix? yes

img: ***** FILE SYSTEM WAS MODIFIED *****
`
	if got := structuralFsckFindings(out); len(got) != 0 {
		t.Fatalf("orphan-list cleanup from a live capture was classified as damage: %q", got)
	}
}

func TestStructuralDamageIsStillReported(t *testing.T) {
	got := structuralFsckFindings(structuralDamageFsck)
	if len(got) == 0 {
		t.Fatal("the 2026-08-15 signature was classified as benign — the gate now swallows the incident " +
			"it was built for")
	}
	joined := strings.Join(got, " | ")
	for _, want := range []string{"Deleted inode 18", "deleted/unused inode", "bitmap differences"} {
		if !strings.Contains(joined, want) {
			t.Errorf("structural finding %q was not surfaced; operator gets an alert that names no damage: %q", want, joined)
		}
	}
}

// An allowlist, not a denylist: the point is that a signature nobody has seen
// still pages. A denylist of known-bad strings would silently swallow it.
func TestAnUnknownCorrectionIsTreatedAsStructural(t *testing.T) {
	out := `e2fsck 1.47.2 (1-Jan-2025)
Pass 1: Checking inodes, blocks, and sizes
Some correction nobody has written a rule for yet.  Fix? yes
img: ***** FILE SYSTEM WAS MODIFIED *****
`
	if got := structuralFsckFindings(out); len(got) == 0 {
		t.Fatal("an UNRECOGNISED correction was treated as benign — the next corruption signature would " +
			"page nobody, which is the exact failure this gate exists to prevent")
	}
}

// Classification must see the whole output. fsckExt4 bounds what it RETURNS so
// an alert cannot carry a multi-megabyte fsck log, and classifying that bounded
// copy would let a structural finding past by being the 401st byte.
func TestClassificationIsNotDefeatedByTheOutputBound(t *testing.T) {
	var b strings.Builder
	b.WriteString("e2fsck 1.47.2 (1-Jan-2025)\nPass 1: Checking inodes, blocks, and sizes\n")
	for i := 0; i < 60; i++ {
		b.WriteString("Free blocks count wrong (1, counted=2).\nFix? yes\n\n")
	}
	b.WriteString("Entry 'x' in /d (13) has deleted/unused inode 99.  Clear? yes\n")
	fakeE2fsck(t, "cat <<'EOF'\n"+b.String()+"EOF\nexit 1")

	fsck, err := fsckExt4("/tmp/whatever.ext4")
	if err != nil {
		t.Fatal(err)
	}
	if len(fsck.Output) > 512 {
		t.Fatalf("output bound regressed (%d bytes)", len(fsck.Output))
	}
	if len(fsck.Structural) == 0 {
		t.Fatal("a structural finding beyond the 400-byte output bound was missed — damage hides simply " +
			"by being preceded by enough benign lines")
	}
}

func TestBenignRepairStillReportsRepairedTrue(t *testing.T) {
	// Repaired is still the honest answer to "did e2fsck change anything".
	// Only the VERDICT changes, and it is Structural that carries it.
	fakeE2fsck(t, "cat <<'EOF'\n"+benignLiveCaptureFsck+"EOF\nexit 1")
	fsck, err := fsckExt4("/tmp/whatever.ext4")
	if err != nil {
		t.Fatal(err)
	}
	if !fsck.Repaired {
		t.Fatal("exit 1 no longer reports Repaired — the distinction the signature exists to express is gone")
	}
	if len(fsck.Structural) != 0 {
		t.Fatalf("benign run produced structural findings: %q", fsck.Structural)
	}
}

// --- the real thing, on a real filesystem ---------------------------------
//
// Everything above uses recorded output. This builds actual ext4 images and
// runs the real e2fsck, so the classifier is checked against what the tool
// prints on THIS host rather than what it printed on mine.
//
// Needs root (loop mount) + e2fsprogs, so it skips rather than fails elsewhere.
// The dev host allen-metal runs it for real.

func requireRootAndExt4Tools(t *testing.T) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root for loop mount")
	}
	for _, bin := range []string{"mkfs.ext4", "e2fsck", "debugfs", "mount", "umount"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skipf("missing %s", bin)
		}
	}
}

func sh(t *testing.T, script string) (string, error) {
	t.Helper()
	out, err := exec.Command("/bin/sh", "-c", script).CombinedOutput()
	return string(out), err
}

// A capture taken while the filesystem is BUSY — the shape #596 made every
// backup take — must classify as benign.
func TestRealCaptureUnderWriteLoadClassifiesBenign(t *testing.T) {
	requireRootAndExt4Tools(t)
	dir := t.TempDir()
	img := filepath.Join(dir, "rootfs.ext4")
	cp := filepath.Join(dir, "backup.ext4")
	mnt := filepath.Join(dir, "mnt")

	if out, err := sh(t, "truncate -s 512M "+img+" && mkfs.ext4 -q -F "+img+" && mkdir -p "+mnt+
		" && mount -o loop "+img+" "+mnt+" && mkdir -p "+mnt+"/w"); err != nil {
		t.Skipf("could not build the image (%v): %s", err, out)
	}
	defer func() { _, _ = sh(t, "umount -l "+mnt+" 2>/dev/null || true") }()

	// Allocate and free continuously, then copy the backing file mid-flight.
	// This is what a live guest does to its rootfs while the backup reflinks it.
	script := "( for i in $(seq 1 3000); do dd if=/dev/zero of=" + mnt + "/w/a$i bs=64k count=4 status=none 2>/dev/null; " +
		"[ $i -gt 20 ] && rm -f " + mnt + "/w/a$((i-20)) 2>/dev/null; done ) & W=$!; sleep 2; cp " + img + " " + cp + "; " +
		"kill -9 $W 2>/dev/null; sleep 1; umount " + mnt + " 2>/dev/null; true"
	if out, err := sh(t, script); err != nil {
		t.Skipf("capture failed (%v): %s", err, out)
	}

	fsck, err := fsckExt4(cp)
	if err != nil {
		t.Fatalf("e2fsck rejected a live capture outright: %v", err)
	}
	if !fsck.Repaired {
		// The filesystem happened to be quiescent at the instant of the copy —
		// the exit-0 case fsckExt4's table already documents. Nothing to assert.
		t.Skip("capture landed on a quiescent moment (exit 0); rerun for the busy case")
	}
	if len(fsck.Structural) != 0 {
		t.Fatalf("a live capture was classified as DAMAGED: %q\nfull: %s", fsck.Structural, fsck.Output)
	}
}

// And genuine corruption on a real image must still be caught.
func TestRealStructuralDamageIsCaught(t *testing.T) {
	requireRootAndExt4Tools(t)
	dir := t.TempDir()
	img := filepath.Join(dir, "rootfs.ext4")
	mnt := filepath.Join(dir, "mnt")

	build := "truncate -s 256M " + img + " && mkfs.ext4 -q -F " + img + " && mkdir -p " + mnt +
		" && mount -o loop " + img + " " + mnt + " && mkdir -p " + mnt + "/dir1 && " +
		"for i in $(seq 1 30); do dd if=/dev/urandom of=" + mnt + "/dir1/f$i bs=4k count=2 status=none; done && umount " + mnt
	if out, err := sh(t, build); err != nil {
		t.Skipf("could not build the image (%v): %s", err, out)
	}
	// Scribble an inode the way the 2026-08-15 image was scribbled: a live
	// directory entry left pointing at an inode with no links.
	corrupt := `ino=$(debugfs -R "stat /dir1/f5" ` + img + ` 2>/dev/null | head -1 | grep -oE "Inode: [0-9]+" | awk '{print $2}'); ` +
		`debugfs -w -R "sif <$ino> links_count 0" ` + img + ` >/dev/null 2>&1; true`
	if out, err := sh(t, corrupt); err != nil {
		t.Skipf("could not corrupt the image (%v): %s", err, out)
	}

	fsck, err := fsckExt4(img)
	if err != nil {
		return // rejected outright (exit >2) — also a refusal, also correct
	}
	if !fsck.Repaired {
		t.Skip("debugfs did not take; nothing to classify")
	}
	if len(fsck.Structural) == 0 {
		t.Fatalf("real structural damage classified as a benign live-capture artefact — the gate would "+
			"boot the 2026-08-15 image and page nobody.\nfull: %s", fsck.Output)
	}
}
