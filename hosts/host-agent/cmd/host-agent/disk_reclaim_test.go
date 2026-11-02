//go:build linux

package main

// Fence tests for the disk self-heal path (disk_reclaim.go). These lock in the
// invariants a future refactor must not break:
//
//   - the pressure high-water mark is 85% (the never-again threshold),
//   - reclaimUnderDiskPressure is a strict no-op below the mark (and on an
//     unknown disk), so it never runs continuously or fires on a healthy host,
//   - delete-aware template eviction requires the S3-backed proof (the
//     .manifest-etag sidecar) before deleting a deprecated rootfs — so the
//     lazy-only / unsafe-delete behaviour can never be reintroduced,
//   - it is fail-closed on an empty live-set,
//   - it keeps live templates and never touches _kernel.
//
// Gated to linux because the package (reaper.go's st.Atim) only compiles there;
// on darwin `go test` skips this file and we rely on `GOOS=linux go vet`/build.

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDiskPressureHighWaterMark(t *testing.T) {
	// The never-again threshold. If someone changes it, they must consciously
	// update this fence — 85% is the documented safety-valve trip point.
	if diskPressureHighWaterPct != 85 {
		t.Fatalf("diskPressureHighWaterPct = %d, want 85 (the 2026-07-21 never-again trip point)", diskPressureHighWaterPct)
	}
}

func TestReclaimUnderDiskPressureNoOpBelowMark(t *testing.T) {
	// A disk far below 85% used: the aggressive
	// reclaim MUST NOT fire — no CP calls, no deletes. We prove this by planting
	// a deprecated-but-S3-backed template rootfs (which the aggressive path WOULD
	// evict) and asserting it survives, because we're under the mark.
	dataRoot = t.TempDir()
	// The tempdir is on the runner's real disk: a CI runner that is itself at
	// or above the mark cannot express "below the mark" (staging deploy
	// 2026-10-30: the runner's /tmp at 85% failed this twice).
	// A margin, not the mark itself: the runner's disk moves while the test runs,
	// so one at 84% when this check reads it can be at 85% when the reclaim reads
	// it (prod deploys 2026-10-30 failed exactly so, again and again).
	if pct, ok := dataDiskUsedPct(); ok && pct >= diskPressureHighWaterPct-5 {
		t.Skipf("this machine's tempdir disk is at %d%% (>= %d%%): the below-the-mark case cannot be set up here", pct, diskPressureHighWaterPct)
	}
	setEvictState(nil, map[string]string{"live-tpl": "tpl/live-tpl/manifest.json"})
	// Under the mark by construction, whatever the runner's own disk holds.
	old := dataDiskUsage
	dataDiskUsage = func() (int, bool) { return diskPressureHighWaterPct - 20, true }
	t.Cleanup(func() { dataDiskUsage = old })

	dep := mkTemplateRootfs(t, "deprecated-tpl", true /*sidecar*/, 5*24*time.Hour)
	reclaimUnderDiskPressure() // under the mark → must be a pure no-op
	if _, err := os.Stat(dep); err != nil {
		t.Fatalf("reclaimUnderDiskPressure deleted %s while UNDER the high-water mark — it must be a no-op below %d%%", dep, diskPressureHighWaterPct)
	}
}

func TestEvictDeprecatedRequiresS3Proof(t *testing.T) {
	dataRoot = t.TempDir()

	// Live-set advertises exactly one live template. Everything else is
	// deprecated (absent from the set).
	setEvictState(nil, map[string]string{"live-tpl": "tpl/live-tpl/manifest.json"})

	live := mkTemplateRootfs(t, "live-tpl", true, 5*24*time.Hour)           // in live-set → keep
	depWithProof := mkTemplateRootfs(t, "dep-proof", true, 5*24*time.Hour)  // deprecated + sidecar → evict
	depNoProof := mkTemplateRootfs(t, "dep-noproof", false, 5*24*time.Hour) // deprecated, NO sidecar → KEEP (can't prove S3)
	depFresh := mkTemplateRootfs(t, "dep-fresh", true, 1*time.Minute)       // deprecated + sidecar but touched now → keep

	// _kernel must never be considered.
	kdir := filepath.Join(dataRoot, "templates", "_kernel")
	if err := os.MkdirAll(kdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(kdir, "rootfs.ext4"), []byte("k"), 0o644); err != nil {
		t.Fatal(err)
	}

	n := evictDeprecatedTemplateRootfs()
	if n != 1 {
		t.Fatalf("evictDeprecatedTemplateRootfs freed %d, want exactly 1 (only the deprecated+S3-proven, aged rootfs)", n)
	}

	// The ONLY thing that may be gone is the deprecated rootfs WITH the S3 proof.
	if _, err := os.Stat(depWithProof); !os.IsNotExist(err) {
		t.Errorf("deprecated + S3-proven rootfs should have been evicted, still present (err=%v)", err)
	}
	// Everything else must survive.
	if _, err := os.Stat(live); err != nil {
		t.Errorf("LIVE template rootfs must be kept, got err=%v", err)
	}
	if _, err := os.Stat(depNoProof); err != nil {
		t.Errorf("deprecated rootfs WITHOUT the .manifest-etag proof must be KEPT (can't prove S3-backed), got err=%v", err)
	}
	if _, err := os.Stat(depFresh); err != nil {
		t.Errorf("deprecated but freshly-touched rootfs must be kept (in-flight guard), got err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(kdir, "rootfs.ext4")); err != nil {
		t.Errorf("_kernel/rootfs.ext4 must never be evicted, got err=%v", err)
	}
}

func TestEvictDeprecatedFailClosedOnEmptyLiveSet(t *testing.T) {
	dataRoot = t.TempDir()

	// No live-set advertised yet → must evict NOTHING, even a fully-S3-backed,
	// long-aged rootfs. An empty set can never be read as "everything deprecated".
	setEvictState(nil, map[string]string{})
	dep := mkTemplateRootfs(t, "dep-tpl", true, 10*24*time.Hour)

	if n := evictDeprecatedTemplateRootfs(); n != 0 {
		t.Fatalf("fail-closed violated: empty live-set evicted %d rootfs (want 0)", n)
	}
	if _, err := os.Stat(dep); err != nil {
		t.Fatalf("fail-closed violated: empty live-set deleted %s (err=%v)", dep, err)
	}
}

// mkTemplateRootfs creates templates/<name>/rootfs.ext4 (optionally with the
// .manifest-etag S3-proof sidecar), backdated by `age` so it's outside the 1h
// recent-use guard, and returns the rootfs path.
func mkTemplateRootfs(t *testing.T, name string, sidecar bool, age time.Duration) string {
	t.Helper()
	dir := filepath.Join(dataRoot, "templates", name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	rootfs := filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(rootfs, []byte("rootfs"), 0o644); err != nil {
		t.Fatal(err)
	}
	if sidecar {
		if err := os.WriteFile(rootfs+".manifest-etag", []byte("etag"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	ts := time.Now().Add(-age)
	if err := os.Chtimes(rootfs, ts, ts); err != nil {
		t.Fatal(err)
	}
	return rootfs
}
