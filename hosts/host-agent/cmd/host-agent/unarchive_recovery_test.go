package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUnarchivePreservesDiskAfterFailedMemoryResume(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "saved")
	refs := localRestoreTestRefs(restoreTestToken(2), restoreTestGeneration)
	writeRestoreTestMarker(t, jail, refs.CaptureToken, refs.Generation)
	snap := filepath.Join(jail, "stop-snap")
	if _, err := consumeStopSnapMemoryImage(snap); err != nil {
		t.Fatal(err)
	}
	// The resumed guest can write its disk before failing the readiness check.
	writeRestoreTestFile(t, filepath.Join(jail, "rootfs.ext4"), "new guest writes")
	kept, err := runSandboxUnarchive("sbx_unarchive_recovery", jail, func() error {
		writeRestoreTestGeneration(t, jail, "old archive")
		return nil
	})
	if err != nil || !kept {
		t.Fatalf("kept=%v error=%v", kept, err)
	}
	root, _, _ := restoreTestContents(t, jail)
	if root != "new guest writes" {
		t.Fatalf("unarchive rolled back the disk: %q", root)
	}
	if valid, diskOnly := localStopSnapshotValid(jail); !valid || !diskOnly {
		t.Fatal("unarchive lost disk-only recovery and made old RAM replayable")
	}
	// The chained start must still choose the surviving disk over the same
	// control-plane snapshot refs. A successful unarchive alone is not recovery.
	result, fetches := runRestoreTestStart(t, "sbx_unarchive_recovery", jail, &refs, nil)
	if fetches != 0 || result.ResumedFrom != resumedFromLocal {
		t.Fatalf("retry fetched old RAM: fetches=%d result=%#v", fetches, result)
	}
	if _, diskOnly := localStopSnapshotValid(jail); !diskOnly {
		t.Fatal("chained start lost the disk-only recovery marker")
	}
}

func TestUnarchiveRefusesRunningSandbox(t *testing.T) {
	jail := t.TempDir()
	id := "sbx_unarchive_running"
	vmsMu.Lock()
	vms[id] = &vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})
	_, err := runSandboxUnarchive(id, jail, func() error {
		t.Fatal("unarchive must not extract over a live guest")
		return nil
	})
	if err == nil || !strings.Contains(err.Error(), "sandbox is running") {
		t.Fatalf("expected running-sandbox refusal, got %v", err)
	}
}

func TestUnarchiveKeepsNewerLocalMemorySnapshot(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "newer")
	kept, err := runSandboxUnarchive("sbx_unarchive_newer", jail, func() error {
		t.Fatal("archive overwrote an existing stop snapshot")
		return nil
	})
	if err != nil || !kept {
		t.Fatalf("kept=%v error=%v", kept, err)
	}
}

func TestUnarchiveRefusesAmbiguousLocalDisk(t *testing.T) {
	for _, name := range []string{"rootfs.ext4", "rootfs-resume-src.ext4"} {
		t.Run(name, func(t *testing.T) {
			jail := t.TempDir()
			writeRestoreTestFile(t, filepath.Join(jail, name), "only surviving disk")
			_, err := runSandboxUnarchive("sbx_unarchive_ambiguous", jail, func() error {
				t.Fatal("extraction must not overwrite an unclassified disk")
				return nil
			})
			if err == nil || !strings.Contains(err.Error(), "refusing to overwrite") {
				t.Fatalf("expected recovery refusal, got %v", err)
			}
		})
	}
}

func TestUnarchiveExtractsOnlyWhenLocalDiskIsAbsent(t *testing.T) {
	jail := filepath.Join(t.TempDir(), "missing")
	kept, err := runSandboxUnarchive("sbx_unarchive_missing", jail, func() error {
		writeRestoreTestGeneration(t, jail, "archive")
		return nil
	})
	if kept || err != nil {
		t.Fatalf("kept=%v error=%v", kept, err)
	}
	if _, err := os.Stat(filepath.Join(jail, "rootfs.ext4")); err != nil {
		t.Fatal(err)
	}
	want := errors.New("download failed")
	_, err = runSandboxUnarchive("sbx_unarchive_download", t.TempDir(), func() error { return want })
	if !errors.Is(err, want) {
		t.Fatalf("lost extraction failure: %v", err)
	}
}

// The ENOSPC signature seen on node-6 (2026-09-17): tar dies partway through
// rootfs.ext4 and leaves a partial disk behind. The retry that follows once
// space is freed must be able to finish; refusing it strands the sandbox on a
// healthy host, which /start will not reschedule away from.
func TestInterruptedExtractionCanBeRetried(t *testing.T) {
	jail := filepath.Join(t.TempDir(), "sbx_enospc")
	boom := errors.New("tar: rootfs.ext4: Wrote only 3072 of 10240 bytes")

	if _, err := runSandboxUnarchive("sbx_enospc", jail, func() error {
		writeRestoreTestFile(t, filepath.Join(jail, "rootfs.ext4"), "PARTIAL")
		return boom
	}); !errors.Is(err, boom) {
		t.Fatalf("first attempt: want the extract error, got %v", err)
	}
	if _, err := os.Lstat(filepath.Join(jail, unarchiveInProgressMarker)); err != nil {
		t.Fatalf("a failed extraction must leave its claim behind: %v", err)
	}

	retried := false
	kept, err := runSandboxUnarchive("sbx_enospc", jail, func() error {
		retried = true
		writeRestoreTestGeneration(t, jail, "COMPLETE")
		return nil
	})
	if err != nil || kept || !retried {
		t.Fatalf("retry refused to replace tar's own partial output: kept=%v retried=%v err=%v", kept, retried, err)
	}
	if root, _, _ := restoreTestContents(t, jail); root != "COMPLETE-root" {
		t.Fatalf("retry did not finish the extraction: %q", root)
	}
	if _, err := os.Lstat(filepath.Join(jail, unarchiveInProgressMarker)); !os.IsNotExist(err) {
		t.Fatalf("a completed extraction must clear its claim: %v", err)
	}
}

// The claim is scoped to extraction. A disk that no extraction is responsible
// for is still a guest's, and is still refused.
func TestGuestDiskWithoutAClaimIsStillRefused(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestFile(t, filepath.Join(jail, "rootfs.ext4"), "guest writes")
	if _, err := runSandboxUnarchive("sbx_noclaim", jail, func() error {
		t.Fatal("extraction must not run over an unclaimed disk")
		return nil
	}); err == nil || !strings.Contains(err.Error(), "refusing to overwrite") {
		t.Fatalf("expected refusal, got %v", err)
	}
}

// A claim never overrides the live-guest check: a running sandbox owns its disk
// no matter what an interrupted extraction left behind.
func TestClaimDoesNotOverrideRunningSandbox(t *testing.T) {
	jail := t.TempDir()
	id := "sbx_claim_running"
	writeRestoreTestFile(t, filepath.Join(jail, unarchiveInProgressMarker), "")
	writeRestoreTestFile(t, filepath.Join(jail, "rootfs.ext4"), "live guest")
	vmsMu.Lock()
	vms[id] = &vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); delete(vms, id); vmsMu.Unlock() })

	if _, err := runSandboxUnarchive(id, jail, func() error {
		t.Fatal("extraction must not run against a live guest")
		return nil
	}); err == nil || !strings.Contains(err.Error(), "sandbox is running") {
		t.Fatalf("expected running-sandbox refusal, got %v", err)
	}
}
