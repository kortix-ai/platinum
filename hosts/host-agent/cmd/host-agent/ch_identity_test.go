package main

import "testing"

// A memory image crosses a CH release only by cold-booting its disk. Getting
// this wrong in either direction costs a user's RAM: a false mismatch discards
// it on every resume, a missed one restores into a release that cannot read it.
func TestCHSnapshotVersionGate(t *testing.T) {
	if v := normalizeCHVersion("cloud-hypervisor v52.0.0\n"); v != "52.0.0" {
		t.Fatalf("--version parsed as %q", v)
	}
	if v := normalizeCHVersion("v52.0.0"); v != "52.0.0" {
		t.Fatalf("vmm.ping build_version parsed as %q", v)
	}
	for _, c := range []struct {
		snap, inst string
		cold       bool
	}{
		{"52.0.0", "52.0.0", false},
		{"", "53.0.0", false}, // written before the field existed
		{"52.0.0", "", false}, // installed binary unreadable: do not guess
		{"52.0.0", "53.0.0", true},
	} {
		if got := chSnapshotIncompatible(c.snap, c.inst); got != c.cold {
			t.Errorf("snap=%q installed=%q: cold-boot=%v, want %v", c.snap, c.inst, got, c.cold)
		}
	}
}
