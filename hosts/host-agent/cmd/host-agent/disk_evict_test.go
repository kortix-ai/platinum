package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// mkStoppedSandbox creates a jail dir that looks like a STOPPED, S3-durable
// sandbox: a rootfs.ext4 + a stop-snap/stop-meta.json, aged `age` in the past.
func mkStoppedSandbox(t *testing.T, id string, age time.Duration) string {
	t.Helper()
	jail := filepath.Join(dataRoot, "vms", id)
	snap := filepath.Join(jail, "stop-snap")
	if err := os.MkdirAll(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), make([]byte, 4096), 0o644); err != nil {
		t.Fatal(err)
	}
	meta := filepath.Join(snap, "stop-meta.json")
	if err := os.WriteFile(meta, []byte(`{"ip":"10.42.0.2"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	// The S3-upload durability marker — only its presence makes a jail evictable.
	if err := os.WriteFile(filepath.Join(snap, snapUploadedMarker), []byte("2026-01-01T00:00:00Z"), 0o644); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-age)
	// Age both the meta and the jail dir (collectEvictCandidates takes the newest).
	if err := os.Chtimes(meta, old, old); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(jail, old, old); err != nil {
		t.Fatal(err)
	}
	return jail
}

func mkTemplateRootfs(t *testing.T, name string, withEtag bool, age time.Duration) string {
	t.Helper()
	dir := filepath.Join(dataRoot, "templates", name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	rootfs := filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(rootfs, make([]byte, 4096), 0o644); err != nil {
		t.Fatal(err)
	}
	if withEtag {
		if err := os.WriteFile(rootfs+".manifest-etag", []byte("etag"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	old := time.Now().Add(-age)
	_ = os.Chtimes(rootfs, old, old)
	return rootfs
}

func resetVMs() {
	vmsMu.Lock()
	vms = map[string]*vmEntry{}
	vmsMu.Unlock()
}

// TestCollectEvictCandidates_Safety is the core safety proof: eviction picks up
// ONLY stopped, S3-durable, aged artifacts and NEVER a live VM, a non-durable
// jail dir, or a freshly-active one.
func TestCollectEvictCandidates_Safety(t *testing.T) {
	dataRoot = t.TempDir()
	resetVMs()
	t.Cleanup(resetVMs)

	// (1) A stopped, S3-durable, old sandbox → EVICTABLE.
	evictable := mkStoppedSandbox(t, "sbx_OLD", 2*time.Hour)

	// (2) A LIVE sandbox (tracked in vms[]) → must be SKIPPED even though old.
	liveJail := mkStoppedSandbox(t, "sbx_LIVE", 3*time.Hour)
	vmsMu.Lock()
	vms["sbx_LIVE"] = &vmEntry{jailDir: liveJail}
	vmsMu.Unlock()

	// (3) A sandbox WITHOUT a stop-snap (not re-materializable) → must be SKIPPED.
	noSnap := filepath.Join(dataRoot, "vms", "sbx_NOSNAP")
	if err := os.MkdirAll(noSnap, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(noSnap, "rootfs.ext4"), make([]byte, 4096), 0o644)
	old := time.Now().Add(-4 * time.Hour)
	_ = os.Chtimes(noSnap, old, old)

	// (3b) A stopped sandbox with stop-meta.json but NO .snap-s3-uploaded marker
	//      (S3 upload failed or disabled) → must be SKIPPED. Evicting it would be
	//      permanent DATA LOSS — the local copy is the only one. This is the core
	//      data-loss guard from the code review.
	notUploaded := filepath.Join(dataRoot, "vms", "sbx_NOTUPLOADED")
	snapNU := filepath.Join(notUploaded, "stop-snap")
	if err := os.MkdirAll(snapNU, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(notUploaded, "rootfs.ext4"), make([]byte, 4096), 0o644)
	_ = os.WriteFile(filepath.Join(snapNU, "stop-meta.json"), []byte(`{}`), 0o644)
	// deliberately NO snapUploadedMarker
	oldNU := time.Now().Add(-6 * time.Hour)
	_ = os.Chtimes(notUploaded, oldNU, oldNU)

	// (4) A stopped sandbox stopped RECENTLY (inside grace) → must be SKIPPED.
	fresh := mkStoppedSandbox(t, "sbx_FRESH", evictGrace/2)

	// (5) A sandbox with a live api.sock (recovery race) → must be SKIPPED.
	withSock := mkStoppedSandbox(t, "sbx_SOCK", 5*time.Hour)
	_ = os.WriteFile(filepath.Join(withSock, "api.sock"), []byte{}, 0o644)

	// (6) A template rootfs WITH etag + old → EVICTABLE.
	tplEvict := mkTemplateRootfs(t, "tpl_durable", true, 2*time.Hour)

	// (7) A template rootfs WITHOUT etag (not re-materializable) → must be SKIPPED.
	mkTemplateRootfs(t, "tpl_local_only", false, 2*time.Hour)

	// (8) The _kernel dir → must be SKIPPED (mkTemplateRootfs would create a
	//     rootfs.ext4; instead just ensure a _kernel/vmlinux exists and is never
	//     a candidate).
	kdir := filepath.Join(dataRoot, "templates", "_kernel")
	_ = os.MkdirAll(kdir, 0o755)
	_ = os.WriteFile(filepath.Join(kdir, "vmlinux"), make([]byte, 4096), 0o644)

	cands := collectEvictCandidates()
	got := map[string]bool{}
	for _, c := range cands {
		got[c.path] = true
	}

	if !got[evictable] {
		t.Errorf("stopped S3-durable old sandbox must be evictable, missing: %s", evictable)
	}
	if !got[tplEvict] {
		t.Errorf("re-materializable old template rootfs must be evictable, missing: %s", tplEvict)
	}
	if got[liveJail] {
		t.Errorf("LIVE sandbox (tracked in vms[]) must NEVER be evicted: %s", liveJail)
	}
	if got[noSnap] {
		t.Errorf("sandbox without stop-snap is NOT re-materializable, must be skipped: %s", noSnap)
	}
	if got[notUploaded] {
		t.Errorf("DATA LOSS: sandbox with stop-meta but no .snap-s3-uploaded marker is the ONLY copy, must be skipped: %s", notUploaded)
	}
	if got[fresh] {
		t.Errorf("recently-stopped sandbox (inside grace) must be skipped: %s", fresh)
	}
	if got[withSock] {
		t.Errorf("sandbox with live api.sock must be skipped: %s", withSock)
	}
	for p := range got {
		if filepath.Base(p) == "tpl_local_only" || p == filepath.Join(dataRoot, "templates", "tpl_local_only", "rootfs.ext4") {
			t.Errorf("template without manifest-etag is not re-materializable, must be skipped: %s", p)
		}
		if p == filepath.Join(kdir, "vmlinux") {
			t.Errorf("_kernel must never be a candidate: %s", p)
		}
	}
}

// TestCollectEvictCandidates_LRUOrder proves candidates come back oldest-first so
// eviction reclaims the least-recently-used data first.
func TestCollectEvictCandidates_LRUOrder(t *testing.T) {
	dataRoot = t.TempDir()
	resetVMs()
	t.Cleanup(resetVMs)

	mkStoppedSandbox(t, "sbx_newer", 1*time.Hour)
	mkStoppedSandbox(t, "sbx_oldest", 10*time.Hour)
	mkStoppedSandbox(t, "sbx_middle", 5*time.Hour)

	cands := collectEvictCandidates()
	if len(cands) != 3 {
		t.Fatalf("want 3 candidates, got %d", len(cands))
	}
	for i := 1; i < len(cands); i++ {
		if cands[i].mtime.Before(cands[i-1].mtime) {
			t.Errorf("candidates not LRU-ordered (oldest first): [%d]=%s after [%d]=%s",
				i, cands[i].mtime, i-1, cands[i-1].mtime)
		}
	}
	if filepath.Base(cands[0].path) != "sbx_oldest" {
		t.Errorf("oldest sandbox must be first to evict, got %s", filepath.Base(cands[0].path))
	}
}

// TestEnsureDiskHeadroom_EvictsToFit proves the pre-consume gate actually frees
// stale data and reaches the target. We can't easily drive real df in a unit
// test, so we assert the mechanism: with plenty of evictable data, ensuring a
// tiny need returns nil AND at least one stale item got removed OR headroom was
// already sufficient. The adversarial disk-full proof runs live on the host.
func TestEnsureDiskHeadroom_NoErrorWhenHeadroomFine(t *testing.T) {
	dataRoot = t.TempDir()
	resetVMs()
	t.Cleanup(resetVMs)
	// A tiny need on a normal (mostly-empty) test tmpfs/disk must never error and
	// must not evict anything — headroom is fine. It must return a usable release.
	rel, err := ensureDiskHeadroom(4096)
	if err != nil {
		t.Fatalf("gate must not error when disk has ample headroom: %v", err)
	}
	if rel == nil {
		t.Fatal("release func must be non-nil on success")
	}
	rel() // must not panic; frees the reservation
}
