//go:build linux

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

type juicefsDetachFixture struct {
	mount                   *juicefsVolumeMount
	guest, device, exported bool
	flushes, markers        int
	markerFailure           bool
	guestFailure            bool
	scopeFailure            bool
}

func newJuiceFSDetachFixture(t *testing.T) *juicefsDetachFixture {
	t.Helper()
	withJuiceFSAbsentSandboxProcs(t)
	withAttachmentRoot(t, t.TempDir())
	oldOperations := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldOperations })
	f := &juicefsDetachFixture{guest: true, device: true, exported: true}
	meta := juicefsResumeDetachTestMeta("att_detach_faults")
	meta.QuotaBytes, meta.InodeQuota = 1<<30, 1000
	f.mount = &juicefsVolumeMount{meta: meta, export: filepath.Join(juicefsAttachmentRoot, meta.AttachmentID, "export")}
	if err := os.MkdirAll(f.mount.export, 0700); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSAttachmentState(f.mount, "replay_required", ""); err != nil {
		t.Fatal(err)
	}
	oldGuest, oldProof, oldMarker := juicefsDetachGuestUnmount, juicefsDetachTransportAbsent, juicefsDetachRemoveMarker
	oldMount, oldUnmount, oldSync := juicefsAttachmentExportMountState, juicefsAttachmentExportUnmount, juicefsSyncFS
	oldInfo, oldRemove, oldScopes := juicefsCHInfo, juicefsCHRemoveDevice, juicefsAttachmentScopes
	t.Cleanup(func() {
		juicefsDetachGuestUnmount, juicefsDetachTransportAbsent, juicefsDetachRemoveMarker = oldGuest, oldProof, oldMarker
		juicefsAttachmentExportMountState, juicefsAttachmentExportUnmount, juicefsSyncFS = oldMount, oldUnmount, oldSync
		juicefsCHInfo, juicefsCHRemoveDevice, juicefsAttachmentScopes = oldInfo, oldRemove, oldScopes
		juicefsVolumes.Delete(meta.AttachmentID)
	})
	juicefsDetachGuestUnmount = func(sandbox, path string) (bool, error) {
		if sandbox != meta.SandboxID || path != meta.MountPath || f.guestFailure {
			return false, errors.New("guest absence uncertain")
		}
		wasMounted := f.guest
		f.guest = false
		return wasMounted, nil
	}
	juicefsDetachTransportAbsent = func(p juicefsDetachRequest) error {
		if !juicefsMountMatchesDetachRequest(f.mount, p) || f.guest || f.device || f.exported {
			return errors.New("transport still present")
		}
		return nil
	}
	juicefsDetachRemoveMarker = func(p juicefsDetachRequest) error {
		f.markers++
		if !juicefsMountMatchesDetachRequest(f.mount, p) || f.markerFailure || f.guest || f.device || f.exported {
			return errors.New("shared marker cannot be retracted")
		}
		return nil
	}
	juicefsAttachmentExportMountState = func(path string) (string, string, bool, error) {
		if path != f.mount.export {
			return "", "", false, errors.New("unexpected export")
		}
		return "fuse.juicefs", "", f.exported, nil
	}
	juicefsAttachmentExportUnmount = func(string) error { f.exported = false; return nil }
	juicefsSyncFS = func(path string) error {
		if path != f.mount.export || !f.exported {
			return errors.New("sync reached absent backing directory")
		}
		f.flushes++
		return nil
	}
	juicefsCHInfo = func(string) ([]byte, error) {
		if !f.device {
			return []byte(`{"config":{"fs":[]}}`), nil
		}
		return []byte(fmt.Sprintf(`{"config":{"fs":[{"tag":%q}]}}`, sharedVolumeTag(meta.AttachmentID))), nil
	}
	// remove-device takes the Cloud Hypervisor DEVICE ID, which is the
	// attachment's guest tag (or a `-rN` generation minted around a restored
	// ghost identifier), never the attachment id.
	juicefsCHRemoveDevice = func(_, deviceID string) ([]byte, error) {
		if !juicefsCHDeviceFamilyMember(deviceID, sharedVolumeTag(meta.AttachmentID)) {
			return nil, errors.New("wrong device")
		}
		f.device = false
		return nil, nil
	}
	juicefsAttachmentScopes = func(string) ([]string, error) {
		if f.scopeFailure {
			return nil, errors.New("scope inventory unavailable")
		}
		return nil, nil
	}
	vmsMu.Lock()
	priorVM, hadVM := vms[meta.SandboxID]
	vms[meta.SandboxID] = &vmEntry{apiSock: "/test/juicefs-detach.sock"}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		if hadVM {
			vms[meta.SandboxID] = priorVM
		} else {
			delete(vms, meta.SandboxID)
		}
		vmsMu.Unlock()
	})
	return f
}

func TestJuiceFSFirstDetachAdoptsExactDurableMountAfterRestart(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	p := juicefsDetachRequestForMeta(f.mount.meta)
	if _, err := detachJuiceFSVolume(p); err != nil {
		t.Fatal(err)
	}
	if f.guest || f.device || f.exported || f.flushes != 1 || f.markers != 1 {
		t.Fatalf("inherited detach skipped a cleanup boundary: %+v", f)
	}
	if _, err := os.Stat(juicefsAttachmentStatePath(p.AttachmentID)); !os.IsNotExist(err) {
		t.Fatalf("completed detach retained local identity: %v", err)
	}
}

func TestJuiceFSDetachMarkerFailureRetainsIdentityAndResumesWithoutExport(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	f.markerFailure = true
	p := juicefsDetachRequestForMeta(f.mount.meta)
	if _, err := detachJuiceFSVolume(p); err == nil {
		t.Fatal("marker failure was accepted as complete")
	}
	if _, err := os.Stat(f.mount.export); !os.IsNotExist(err) {
		t.Fatalf("completed export cleanup was not exercised: %v", err)
	}
	if _, err := readJuiceFSAttachmentState(p.AttachmentID); err != nil {
		t.Fatalf("lost exact retry identity before marker retraction: %v", err)
	}
	f.markerFailure = false
	if err := juicefsResumeInterruptedDetach(p); err != nil {
		t.Fatalf("same-operation retry flushed an export already removed: %v", err)
	}
	if f.flushes != 1 || f.markers != 2 {
		t.Fatalf("retry reran destructive transport work: flushes=%d markers=%d", f.flushes, f.markers)
	}
}

func TestJuiceFSRollbackPreservesExportAndMarkerUntilGuestAndScopeProof(t *testing.T) {
	for _, boundary := range []string{"guest", "scope"} {
		t.Run(boundary, func(t *testing.T) {
			f := newJuiceFSDetachFixture(t)
			f.guestFailure, f.scopeFailure = boundary == "guest", boundary == "scope"
			if err := juicefsRollbackAttachment(f.mount, "/test/api", true, true); err == nil {
				t.Fatal("unproven rollback succeeded")
			}
			if !f.exported || f.markers != 0 {
				t.Fatal("rollback removed the export or writer fence before proving transport cleanup")
			}
			if _, err := readJuiceFSAttachmentState(f.mount.meta.AttachmentID); err != nil {
				t.Fatal("rollback discarded recovery identity")
			}
			f.guestFailure, f.scopeFailure = false, false
			if err := juicefsRollbackAttachment(f.mount, "/test/api", true, true); err != nil {
				t.Fatalf("same rollback could not converge after fault recovery: %v", err)
			}
		})
	}
}

func TestJuiceFSRestartDetachRefusesDifferentAttachmentIdentity(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	p := juicefsDetachRequestForMeta(f.mount.meta)
	p.AttachEpoch++
	if _, err := detachJuiceFSVolume(p); err == nil {
		t.Fatal("detach reclaimed another attachment epoch")
	}
	if !f.guest || !f.device || !f.exported || f.flushes != 0 || f.markers != 0 {
		t.Fatal("identity mismatch crossed a physical cleanup boundary")
	}
}

func TestJuiceFSFlushCleanupNeverSyncsAbsentExport(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	f.exported = false
	if err := juicefsFlushExportForCleanup(f.mount.export); err != nil || f.flushes != 0 {
		t.Fatalf("absent export was synced as a filesystem: %v", err)
	}
	juicefsAttachmentExportMountState = func(string) (string, string, bool, error) {
		return "", "", false, errors.New("mountinfo unreadable")
	}
	if err := juicefsFlushExportForCleanup(f.mount.export); err == nil {
		t.Fatal("mount inventory uncertainty was treated as a clean export")
	}
}
