package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// A Local Volume's backing file must have ONE derivation.
//
// The sibling of the device-id defect (volume_device_id_test.go). Attach took
// the control-plane-supplied `backingPath`, ran a bare os.Stat over it and
// plugged it into `ch-remote add-disk` verbatim; detach fsynced a path it
// derived itself from dataRoot and the volume id; cold boot plugged in the
// supplied path too. The three agreed only because the control plane stores
// what createVolume returned and replays it unchanged — a convention, with
// nothing pinning it.
//
// What a disagreement costs: Cloud Hypervisor writes the guest's bytes through
// one file while the detach fsync — which exists so a re-attach cannot see a
// stale view — pushes another file's pages. The user's last writes are simply
// gone, with no error anywhere. And the attach would have opened a path it
// never validated on a tenant's behalf.

func TestLocalVolumeBackingFileIsTheOnlyDerivation(t *testing.T) {
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })

	const volumeID = "vol_01BACKING"
	derived, err := localVolumeBackingFile(volumeID)
	if err != nil {
		t.Fatalf("derivation failed: %v", err)
	}
	if want := filepath.Join(dataRoot, "volumes", volumeID+".ext4"); derived != want {
		t.Fatalf("derivation changed shape: got %q want %q", derived, want)
	}
	// An id that would become a filename is refused before it is joined.
	for _, bad := range []string{"", "..", "../escape", "vol/../../etc", "vol 01"} {
		if _, err := localVolumeBackingFile(bad); err == nil {
			t.Fatalf("unsafe volume id %q accepted into a backing path", bad)
		}
	}
}

// THE PIN: the path attach hands Cloud Hypervisor and the path detach fsyncs
// are the same string, for the same volume, with no agreement by convention in
// between.
func TestAttachValidationAgreesWithDetachDerivation(t *testing.T) {
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })

	const volumeID = "vol_01AGREE"
	detachTarget, err := localVolumeBackingFile(volumeID) // what detachVolume fsyncs
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(detachTarget), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(detachTarget, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}

	// What attachVolume plugs into add-disk, given what the control plane sent.
	attachTarget, err := localVolumeBackingPath(volumeID, detachTarget)
	if err != nil {
		t.Fatalf("the control plane's own stored path was refused: %v", err)
	}
	if attachTarget != detachTarget {
		t.Fatalf("attach would write %q while detach flushes %q", attachTarget, detachTarget)
	}

	// Every way the control plane could send something else is refused, loudly,
	// instead of being trusted. Each of these used to pass the bare os.Stat.
	neighbour := filepath.Join(dataRoot, "volumes", "vol_01OTHER.ext4")
	if err := os.WriteFile(neighbour, []byte("y"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dataRoot, "volumes", "vol_01LINK.ext4")
	if err := os.Symlink(detachTarget, link); err != nil {
		t.Fatal(err)
	}
	for name, supplied := range map[string]string{
		"another volume's file":  neighbour,
		"a symlink to the file":  link,
		"an unrelated host path": filepath.Join(dataRoot, "evil.ext4"),
		"a traversal":            filepath.Join(dataRoot, "volumes", "..", "volumes", "vol_01OTHER.ext4"),
		"an empty path":          "",
	} {
		if got, err := localVolumeBackingPath(volumeID, supplied); err == nil {
			t.Fatalf("%s was accepted as the backing path for %s: %q", name, volumeID, got)
		}
	}
	// A symlink standing where the derived file should be is refused too — the
	// check is on the file the derivation names, not only on what was supplied.
	const linkedID = "vol_01LINKED"
	linked, err := localVolumeBackingFile(linkedID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(neighbour, linked); err != nil {
		t.Fatal(err)
	}
	if _, err := localVolumeBackingPath(linkedID, linked); err == nil {
		t.Fatal("a symlinked backing file was accepted")
	}
}

// Source-level, because the three call sites are inside functions that need a
// live VM, a Cloud Hypervisor API socket and a running guest to reach. What
// regresses here is someone reintroducing an independent derivation, and that
// is visible in the source.
func TestNoSideBuildsTheBackingPathIndependently(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	builders := map[string]int{}
	total := 0
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		b, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		// The volume-id-to-file join, in any spelling of the concatenation.
		n := len(regexp.MustCompile(`volumeID\s*\+\s*"\.ext4"`).FindAllString(string(b), -1))
		if n > 0 {
			builders[name] = n
			total += n
		}
	}
	if total != 1 || builders["volumes.go"] != 1 {
		t.Fatalf("the backing file is built in %v; it must be built exactly once, in localVolumeBackingFile (volumes.go)", builders)
	}
}

func TestAttachPlugsTheValidatedPathNotTheSuppliedOne(t *testing.T) {
	src := readVolumeSource(t, "volumes.go")
	addDisk := regexp.MustCompile(`addArgs := fmt\.Sprintf\("path=%s[^\n]*\n`).FindString(src)
	if addDisk == "" {
		t.Fatal("could not find the add-disk argument builder; if it was restructured, re-pin this test")
	}
	if strings.Contains(addDisk, "backingPath") {
		t.Fatalf("add-disk is built from the control-plane-supplied path: %s", strings.TrimSpace(addDisk))
	}
	// And the supplied parameter reaches nothing except the validator.
	for _, line := range strings.Split(src, "\n") {
		if !strings.Contains(line, "backingPath") {
			continue
		}
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") ||
			strings.HasPrefix(trimmed, "func attachVolume(") ||
			strings.Contains(trimmed, "localVolumeBackingPath(volumeID, backingPath)") {
			continue
		}
		t.Fatalf("the supplied backing path is used outside the validator: %s", trimmed)
	}
}

func TestColdBootValidatesTheSuppliedBackingPath(t *testing.T) {
	src := readVolumeSource(t, "main.go")
	if strings.Contains(src, "diskSpec(v.BackingPath)") {
		t.Fatal("the cold-boot --disk builder plugs in the control-plane-supplied backing path verbatim; " +
			"it must plug in the path validated against localVolumeBackingFile")
	}
	if !strings.Contains(src, "localVolumeBackingPath(v.ID, v.BackingPath)") {
		t.Fatal("the cold-boot path no longer validates the supplied backing path against the derived one")
	}
}
