package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func withCHHolesNative(t *testing.T, has bool) {
	t.Helper()
	prev := chHasHolesNative
	chHasHolesNative = func() bool { return has }
	t.Cleanup(func() { chHasHolesNative = prev })
}

// newHolesJail is a clone's jail with its snap dir, as restoreCloneFrom builds it.
func newHolesJail(t *testing.T) (jail, snap string) {
	t.Helper()
	jail = t.TempDir()
	snap = filepath.Join(jail, "snap")
	if err := os.Mkdir(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	return jail, snap
}

// Asked, on a CH that reads it, the clone's snap dir gets the marker CH looks
// for beside its memory-ranges.
func TestHolesNativeMarkerWhenAskedAndCHReadsIt(t *testing.T) {
	withCHHolesNative(t, true)
	jail, snap := newHolesJail(t)
	holesNativePrepare("sbx_on", jail, true, false)
	fi, err := os.Lstat(filepath.Join(snap, uffdHolesNativeFile))
	if err != nil {
		t.Fatalf("no marker for a restore that asked: %v", err)
	}
	if fi.Size() != 0 || !fi.Mode().IsRegular() {
		t.Fatalf("the marker must be an empty regular file: %v", fi.Mode())
	}
}

// Not asked, a CH without 0013, or the restore that records its template's
// wake-up list: no marker, and one a reused jail kept from an earlier restore is
// removed.
func TestHolesNativeNoMarkerOtherwise(t *testing.T) {
	for _, c := range []struct {
		name                 string
		want, has, recording bool
	}{
		{"not asked", false, true, false},
		{"ch cannot", true, false, false},
		{"recording the list", true, true, true},
		{"neither", false, false, false},
	} {
		withCHHolesNative(t, c.has)
		jail, snap := newHolesJail(t)
		if err := os.WriteFile(filepath.Join(snap, uffdHolesNativeFile), nil, 0o644); err != nil {
			t.Fatal(err)
		}
		holesNativePrepare("sbx_off", jail, c.want, c.recording)
		if _, err := os.Lstat(filepath.Join(snap, uffdHolesNativeFile)); err == nil {
			t.Fatalf("%s: a marker is left in the clone's snap dir", c.name)
		}
	}
}

// Nothing is followed through a symlink below the jail: a snap that is a link
// gets no marker, and nothing is written where it points.
func TestHolesNativeFollowsNoSymlink(t *testing.T) {
	withCHHolesNative(t, true)
	jail := t.TempDir()
	elsewhere := t.TempDir()
	if err := os.Symlink(elsewhere, filepath.Join(jail, "snap")); err != nil {
		t.Fatal(err)
	}
	holesNativePrepare("sbx_link", jail, true, false)
	if _, err := os.Lstat(filepath.Join(elsewhere, uffdHolesNativeFile)); err == nil {
		t.Fatal("the marker was written through a symlinked snap dir")
	}
	jail2, snap2 := newHolesJail(t)
	if err := os.Symlink(filepath.Join(elsewhere, "target"), filepath.Join(snap2, uffdHolesNativeFile)); err != nil {
		t.Fatal(err)
	}
	holesNativePrepare("sbx_link2", jail2, true, false)
	if _, err := os.Lstat(filepath.Join(elsewhere, "target")); err == nil {
		t.Fatal("a marker symlink was followed")
	}
	if fi, err := os.Lstat(filepath.Join(snap2, uffdHolesNativeFile)); err != nil || !fi.Mode().IsRegular() {
		t.Fatalf("a planted symlink is replaced by the marker itself: %v", err)
	}
}

// The marker's name is the one CH patch 0013 reads, and the CH capability probe
// looks for those bytes.
func TestHolesNativeMarkerIsCHs(t *testing.T) {
	patch, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "infra", "ch", "patches", "0013-vmm-serve-snapshot-holes-natively.patch"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(patch), `+const HOLES_NATIVE_FILENAME: &str = "`+uffdHolesNativeFile+`";`) {
		t.Fatalf("CH patch 0013 must read %q beside memory-ranges", uffdHolesNativeFile)
	}
}

// The control plane's holesNative reaches the restore: decoded from the
// restore_clone payload, carried on the clone image, and the marker written
// after the wake-up list's hook (knowing whether it records) and before CH starts.
func TestHolesNativeWiring(t *testing.T) {
	main := readSource(t, "main.go")
	if !strings.Contains(main, "HolesNative bool `json:\"holesNative,omitempty\"`") {
		t.Fatal("restore_clone must decode the payload's holesNative")
	}
	if !strings.Contains(funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneOpts("), "holesNative: holesNative,") {
		t.Fatal("restoreCloneOpts must carry holesNative on the clone image")
	}
	body := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	hot := strings.Index(body, "hot := templateHotPrepare(sandboxID, snapDir, cloneSnapDir, jailDir)")
	mark := strings.Index(body, `holesNativePrepare(sandboxID, jailDir, img.holesNative, hot.Mode == "record" || hot.Refine)`)
	spawn := strings.Index(body, "startCH(sandboxID, cpu, ramMb, args,")
	if hot < 0 || mark < 0 || spawn < 0 || !(hot < mark && mark < spawn) {
		t.Fatalf("restoreCloneFrom must write the marker after the wake-up list's hook and before CH starts (hook %d, marker %d, CH start %d)", hot, mark, spawn)
	}
}
