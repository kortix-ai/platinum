package main

import (
	"os"
	"strings"
	"testing"
)

// THE TARBALL IS THE ONLY COPY.
//
// prod/archives has no S3 lifecycle rule and the bucket was never versioned
// (verified live, 2026-09-25: GetBucketLifecycleConfiguration returns
// NoSuchLifecycleConfiguration, versioning Status is empty), and sandbox.archive
// tears down the local jail directory. So a deleted archive/<id>.tar.zst is a
// sandbox nobody can ever restore.
//
// This file pins the three properties that make deleting one survivable. They
// are structural because the failure is silent: a host that quietly stopped
// reading refs, or quietly stopped advertising that it can, does not fail — it
// keeps working off tarballs until the day the reaper removes them.
//
// The hazard is cas.TrashWireVersion's, one prefix over, in its own words:
// "the sweep and the reader ship in the same commit but reach production on two
// different rollouts, and in between 'quarantined' and 'deleted' are the same
// thing to a host that does not look in the trash."

func unarchiveCase(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	src := string(raw)
	i := strings.Index(src, `case "sandbox.unarchive":`)
	if i < 0 {
		t.Fatal(`case "sandbox.unarchive" not found — this guard has drifted`)
	}
	j := strings.Index(src[i:], `case "sandbox.backup":`)
	if j < 0 {
		t.Fatal("could not bound the unarchive case")
	}
	return src[i : i+j]
}

//  1. The reader exists and goes through the CAS path the cross-host resume and
//     migrate already use — not a second, bespoke fetch.
func TestUnarchive_ReadsSnapRefsThroughTheSharedCASPath(t *testing.T) {
	body := unarchiveCase(t)
	if !strings.Contains(body, "downloadVMDirFromS3WithLifecycle(") {
		t.Fatal("sandbox.unarchive no longer rebuilds from snap_refs — the reaper's premise is gone")
	}
	if !strings.Contains(body, "validateImmutableResumeRefsEnvelope(") {
		t.Fatal("refs are consumed without validating the immutable envelope: a host can " +
			"mix rootfs, RAM and sidecar from different pauses")
	}
	if !strings.Contains(body, "SnapRefs  *SnapRefs") && !strings.Contains(body, "SnapRefs *SnapRefs") {
		t.Fatal("the unarchive payload no longer carries snapRefs")
	}
}

//  2. The tarball fallback survives. It is what makes this safe to ship BEFORE
//     the reaper, and what still catches every row whose refs are absent,
//     pre-v2 or stale — 5,441 of 34,689 archived sandboxes on prod.
func TestUnarchive_KeepsTheTarballFallback(t *testing.T) {
	body := unarchiveCase(t)
	if !strings.Contains(body, `p.SandboxID+".tar.zst"`) {
		t.Fatal("the tarball path is gone: a sandbox whose refs are missing or stale " +
			"has nothing left to restore from")
	}
	if !strings.Contains(body, "falling back to the tarball") {
		t.Fatal("a refs failure no longer falls back — one bad descriptor now fails the unarchive")
	}
}

//  3. The capability is advertised on BOTH register and heartbeat, so the
//     control plane can REPLACE hosts.unarchive_refs_v from it and a rolled-back
//     agent LOSES the capability. A beat that omits it retracts the claim, which
//     is the safe direction; a register that omits it strands the reaper for ever.
func TestUnarchive_WireVersionIsAdvertisedOnRegisterAndHeartbeat(t *testing.T) {
	if UnarchiveRefsWireVersion < 1 {
		t.Fatalf("UnarchiveRefsWireVersion is %d — a host that cannot read refs must not "+
			"advertise that it can", UnarchiveRefsWireVersion)
	}
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	src := string(raw)
	if n := strings.Count(src, `"unarchiveRefsV"`); n < 2 {
		t.Fatalf(`"unarchiveRefsV" appears %d time(s); it must be sent on BOTH register and `+
			`every heartbeat, or the control plane reads absent as 0 and stalls or — worse — `+
			`keeps a stale capability on a rolled-back host`, n)
	}
	// It must sit beside casTrashV, which is top-level for the documented reason
	// that the CP REPLACES the column while it MERGES metadata.
	if strings.Contains(src, `"metadata": map[string]any{`) {
		meta := src[strings.Index(src, `"metadata": map[string]any{`):]
		if strings.Contains(meta[:min(len(meta), 4000)], `"unarchiveRefsV"`) {
			t.Fatal("unarchiveRefsV is inside metadata, which MERGES — the capability could " +
				"then never fall on a rollback")
		}
	}
}
