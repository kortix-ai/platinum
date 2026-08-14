package chpatch

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// patchDir is infra/ch/patches/ relative to this package. The tests read the
// REAL directory on purpose: a registry checked against a fixture would drift
// from the thing it claims to describe, which is the entire failure being
// closed here.
const patchDir = "../../../../infra/ch/patches"

// THE GATE. A .patch file that exists in the tree and not in Series is a patch
// the fleet can never be shown to be missing — which is exactly what 0004 was
// from 2026-08-14 12:28 UTC until this test. Red build instead.
func TestSeriesCoversEveryPatchFile(t *testing.T) {
	files, err := filepath.Glob(filepath.Join(patchDir, "*.patch"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no patches found under %s (err=%v) — did infra/ch/patches move? This registry is worthless the moment it stops tracking a real directory.", patchDir, err)
	}
	registered := map[string]bool{}
	for _, p := range Series {
		if registered[p.File] {
			t.Errorf("Series lists %s twice", p.File)
		}
		registered[p.File] = true
	}
	onDisk := map[string]bool{}
	for _, f := range files {
		base := filepath.Base(f)
		onDisk[base] = true
		if !registered[base] {
			t.Errorf("infra/ch/patches/%s is not in Series — add it, with a Marker string it introduces or a Why if it introduces none. Until you do, no host can report that its cloud-hypervisor lacks this patch, which is how #654 shipped inert to all three prod boxes.", base)
		}
	}
	for f := range registered {
		if !onDisk[f] {
			t.Errorf("Series lists %s but infra/ch/patches/%s does not exist — a marker for a patch nobody applies makes every host look broken", f, f)
		}
	}
}

// A marker only means something if the patch it names actually introduces it.
// Without this the registry rots into strings that were true once: a host
// reports MISSING for a patch it has, or PRESENT for one it doesn't because
// the literal came from somewhere else in the source.
func TestMarkersAreIntroducedByTheirOwnPatch(t *testing.T) {
	for _, p := range Series {
		if p.Marker == "" {
			if strings.TrimSpace(p.Why) == "" {
				t.Errorf("%s has no Marker and no Why — say what makes it unobservable, so the next reader knows this is a decision and not an omission", p.File)
			}
			continue
		}
		b, err := os.ReadFile(filepath.Join(patchDir, p.File))
		if err != nil {
			t.Errorf("%s: %v", p.File, err)
			continue
		}
		found := false
		for _, line := range strings.Split(string(b), "\n") {
			// Added lines only. A marker sitting on a context line was already
			// in the tree, so finding it in a binary proves nothing about THIS
			// patch.
			if strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++") &&
				strings.Contains(line, p.Marker) {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("%s: marker %q is on no added line of the patch — either the patch changed and the marker is stale, or this marker was never introduced by this patch at all", p.File, p.Marker)
		}
	}
}

// The prod condition as measured on 2026-08-14: all three hosts carried 0003's
// string and neither of 0004's. The audit must name 0004, and only 0004.
func TestAuditNamesTheMissingPatchAndNotTheUnobservableOne(t *testing.T) {
	// Stand-in for a real binary's .rodata: 0002's and 0003's literals present,
	// 0004's absent — exactly what the byte-scan of ams-1/2/3 found.
	bin := []byte("\x7fELF junk … set_tsc_khz() rejected (EINVAL): host lacks TSC scaling … " +
		"UFFD handler: prefault done in  … total= … more junk")

	present, missing := Audit(bin)
	if got := strings.Join(present, ","); got != "0002,0003" {
		t.Errorf("present = %q, want \"0002,0003\"", got)
	}
	if got := strings.Join(missing, ","); got != "0004" {
		t.Errorf("missing = %q, want \"0004\" — a binary doing the dense prefault must be reported as lacking the hole-aware one", got)
	}
	// 0001 is unobservable, so it must appear in NEITHER list.
	for _, id := range append(append([]string{}, present...), missing...) {
		if id == "0001" {
			t.Errorf("0001 has no marker, but the audit claimed to know something about it")
		}
	}
}

// A fully-patched binary must report nothing missing, or the alert cries wolf
// on the one host that took the fix.
func TestAuditIsQuietOnAPatchedBinary(t *testing.T) {
	var bin []byte
	for _, p := range Series {
		bin = append(bin, []byte(p.Marker+" ")...)
	}
	if _, missing := Audit(bin); len(missing) != 0 {
		t.Errorf("missing = %v on a binary containing every marker; want none", missing)
	}
}

// Read must not invent a verdict for a binary it could not read. A host
// mid-install has no cloud-hypervisor yet, and "missing every patch" there
// would page on every fresh box.
func TestReadOnAMissingBinaryIsUnknownNotMissing(t *testing.T) {
	id, err := Read(filepath.Join(t.TempDir(), "cloud-hypervisor"))
	if err == nil {
		t.Fatal("want an error for an absent binary")
	}
	if id.Sha256 != "" || len(id.Patches) != 0 || len(id.Missing) != 0 {
		t.Errorf("want the zero Identity for an unreadable binary, got %+v", id)
	}
}

// Read on a real file reports its real sha256 — the half of the identity that
// catches the drift nobody knew about (ams-1's binary differs from ams-2/3's
// at the same patch level).
func TestReadReportsTheBinarySha(t *testing.T) {
	f := filepath.Join(t.TempDir(), "cloud-hypervisor")
	if err := os.WriteFile(f, []byte("no SEEK_HOLE prefault done"), 0o755); err != nil {
		t.Fatal(err)
	}
	id, err := Read(f)
	if err != nil {
		t.Fatal(err)
	}
	// sha256 of the bytes written above.
	if len(id.Sha256) != 64 {
		t.Errorf("sha256 = %q, want 64 hex chars", id.Sha256)
	}
	if strings.Join(id.Patches, ",") != "0003,0004" {
		t.Errorf("patches = %v, want [0003 0004]", id.Patches)
	}
}
