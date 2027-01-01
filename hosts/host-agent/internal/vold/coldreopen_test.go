//go:build linux

package vold

import "testing"

// A generation reopened under a guest that booted cold (no memory image)
// gets its records back unplaced: the renames reported in place may have
// lived only in the old guest's page cache, and a placed record whose copy
// the device lacks went out as a removed copy, deleting another mount's file
// from head. A memory resume keeps them placed. Both copies of a path (the
// one in place and the one staged over it) are kept either way.
func TestColdReopenForgetsPlacedCopies(t *testing.T) {
	const vid = "01J00000000000000000000000"
	for _, cold := range []bool{false, true} {
		m := newTestMount(t, 4*BlockSize)
		m.Adopt([]AdoptEntry{{Path: "new.txt", Vid: vid, Size: 5, MtimeMs: 1, Ino: 7}, {Path: "f", Vid: vid, Size: 5, MtimeMs: 1, Ino: 8}})
		m.Placed([]AdoptEntry{{Path: "new.txt", Vid: vid, Size: 5, MtimeMs: 1, Ino: 7}, {Path: "f", Vid: vid, Size: 5, MtimeMs: 1, Ino: 8}})
		m.Adopt([]AdoptEntry{{Path: "f", Vid: vid, Size: 6, MtimeMs: 2, Ino: 9}}) // staged over f, not yet placed
		if !m.carrierWanted(1 << 62) {
			t.Fatal("placed copies want a carrier")
		}
		// The generation retires and a new Mount reopens it.
		m.stashAdopt()
		m.adoptMu.Lock()
		m.adopt, m.adoptNext = nil, nil
		m.adoptMu.Unlock()
		m.coldReopen = cold
		m.takeAdoptStash()
		if got := m.carrierWanted(1 << 62); got == cold {
			t.Fatalf("cold=%v: carrier wanted = %v", cold, got)
		}
		a := m.adoptSnapshot()
		if len(a) != 3 {
			t.Fatalf("cold=%v: records %+v, want all three", cold, a)
		}
		for _, e := range a {
			if cold && e.PlacedAt != 0 {
				t.Fatalf("cold boot kept %s placed", e.Path)
			}
		}
		// Persisted as restored: a vold restart must not bring PlacedAt back.
		for _, e := range m.loadAdopt() {
			if cold && e.PlacedAt != 0 {
				t.Fatalf("cold boot left %s placed on disk", e.Path)
			}
		}
		// The staged copy, placed now, takes the path as before.
		m.Placed([]AdoptEntry{{Path: "f", Vid: vid, Size: 6, MtimeMs: 2, Ino: 9}})
		for _, e := range m.adoptSnapshot() {
			if e.Path == "f" && (e.Size != 6 || e.PlacedAt == 0) {
				t.Fatalf("cold=%v: f is %+v after its placement", cold, e)
			}
		}
	}
}
