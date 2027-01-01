package vold

import "testing"

// The report that a copy is in place carries its ctime there, and the record
// keeps it: the record was made before the rename, which moved the ctime. A
// commit that sent the record before the report still settles it.
func TestPlacedRecordsTheCopysCtime(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	rec := AdoptEntry{Path: "d/f.bin", Vid: "01J0000000000000000000000A", Size: 3, MtimeMs: 7, Ino: 21}
	m.Adopt([]AdoptEntry{rec})
	sent := m.adoptSnapshot()
	placed := rec
	placed.CtimeNs = 1_700_000_000_123_456_789
	m.Placed([]AdoptEntry{placed})
	all := m.adoptSnapshot()
	if len(all) != 1 || all[0].CtimeNs != placed.CtimeNs || all[0].PlacedAt == 0 {
		t.Fatalf("records %+v, want the copy in place with its ctime", all)
	}
	m.adoptSettled(sent, []string{"d/f.bin"})
	if all := m.adoptSnapshot(); len(all) != 0 {
		t.Fatalf("records %+v: the commit that sent the record did not settle it", all)
	}
}
