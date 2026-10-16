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

func archiveCase(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	src := string(raw)
	i := strings.Index(src, `case "sandbox.archive":`)
	if i < 0 {
		t.Fatal(`case "sandbox.archive" not found — this guard has drifted`)
	}
	j := strings.Index(src[i:], `case "sandbox.unarchive":`)
	if j < 0 {
		t.Fatal("could not bound the archive case")
	}
	return src[i : i+j]
}

//  4. The archive skips the tarball when the CAS already holds the bytes — and
//     verifies before it does. Measured: 8,628 of 10,695 archives in one week
//     already had complete refs, 17.77 TiB of duplicate writes.
func TestArchive_SkipsTheTarballOnlyAfterVerifyingRefs(t *testing.T) {
	body := archiveCase(t)
	if !strings.Contains(body, "tarballSkipped") {
		t.Fatal("sandbox.archive always writes a tarball again — the duplicate is back, " +
			"at ~17.8 TiB/week")
	}
	if !strings.Contains(body, "validateImmutableResumeRefsEnvelope(") {
		t.Fatal("the archive skips on refs it never validated: rootfs, RAM and sidecar " +
			"could come from different pauses")
	}
	if !strings.Contains(body, "snapRefsMissingFromS3(") {
		t.Fatal("the archive skips without asking S3 whether the refs resolve — the " +
			"control plane's belief is not the store's answer")
	}
	// The jail must still be released, or archiving stops freeing host disk.
	if !strings.Contains(body, "os.RemoveAll(src)") {
		t.Fatal("the skip path does not drop the local jail — archive exists to free that disk")
	}
	// So must a tarball an earlier, interrupted attempt staged: the staging
	// sweep keeps one with no S3 copy and no jail forever (320 GiB on prod,
	// 2026-10-07).
	skip := body[:strings.Index(body, "tarballSkipped")]
	if !strings.Contains(skip[strings.LastIndex(skip, "os.RemoveAll(src)"):],
		`os.Remove(filepath.Join(dataRoot, "archive", p.SandboxID+".tar.zst"))`) {
		t.Fatal("the skip path leaves an earlier attempt's staging tarball behind — nothing else frees it")
	}
}

//  5. Every refusal falls through to the tarball. This is what makes the change
//     safe to ship before anything is deleted: the old path is still the default
//     for anything that cannot be confirmed.
func TestArchive_EveryRefusalFallsThroughToTheTarball(t *testing.T) {
	body := archiveCase(t)
	if n := strings.Count(body, "writing the tarball"); n < 2 {
		t.Fatalf("only %d refusal(s) fall back to the tarball; both the envelope check "+
			"and the S3 check must", n)
	}
	if !strings.Contains(body, `p.SandboxID+".tar.zst"`) {
		t.Fatal("the tar path is gone — a sandbox whose refs cannot be confirmed has nothing")
	}
}
