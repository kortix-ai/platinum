package main

import (
	"testing"
)

// systemd derives slice nesting from the unit NAME, so pt-vms.slice is a child
// of pt.slice and every transient scope in it is reported at
// /pt.slice/pt-vms.slice/<scope>.scope. Demanding a /pt-vms.slice/ PREFIX
// rejected the path systemd actually returns — on every host, for every scope —
// so "prove this daemon is gone" could only ever fail.
func TestScopeCgroupIsAcceptedWhereTheSliceHierarchyPutsIt(t *testing.T) {
	const scope = "pt-svjfs-ptsv-abc-1"
	// No such cgroup exists in a test, so the absent-cgroup arm answers
	// "empty" — the point of this test is that the path got that far instead of
	// being refused as malformed.
	for _, controlGroup := range []string{
		"/pt.slice/pt-vms.slice/" + scope + ".scope", // what systemd reports
		"/pt-vms.slice/" + scope + ".scope",          // a flat hierarchy
		"",                                           // systemd reported nothing
	} {
		empty, err := sharedVolumeSystemdScopeCgroupEmpty(scope, controlGroup)
		if err != nil {
			t.Fatalf("controlGroup %q was rejected: %v", controlGroup, err)
		}
		if !empty {
			t.Fatalf("controlGroup %q: an absent cgroup was not read as empty", controlGroup)
		}
	}
}

// Widening the accepted shape must not weaken it.
func TestScopeCgroupStillRefusesAForeignOrTraversingPath(t *testing.T) {
	const scope = "pt-svjfs-ptsv-abc-1"
	for _, bad := range []string{
		"/system.slice/" + scope + ".scope",                // not in the slice at all
		"/pt.slice/pt-vms.slice/../../" + scope + ".scope", // traversal
		"/pt.slice/pt-vms.slice/pt-svjfs-other.scope",      // a different scope
		"pt.slice/pt-vms.slice/" + scope + ".scope",        // not absolute
	} {
		if _, err := sharedVolumeSystemdScopeCgroupEmpty(scope, bad); err == nil {
			t.Fatalf("controlGroup %q was accepted", bad)
		}
	}
}
