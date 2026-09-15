//go:build linux

package main

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func ghostExportFixture(t *testing.T) (juicefsAttachmentMeta, juicefsConfig, string) {
	t.Helper()
	meta := juicefsAttachmentMeta{AttachmentID: "att_ghost", VolumeID: "vol_ghost", OrganizationID: "org_ghost", SandboxID: "sbx_ghost", NamespaceFingerprint: "namespace", VolumeGeneration: "1", AttachEpoch: 1, Subpath: "team-x", OperationID: "op_ghost"}
	c := juicefsConfig{MountRoot: "/jfs", FilesystemUUID: "uuid-ghost", FilesystemName: "dev"}
	export := "/attachments/att_ghost/export"
	oldConfig, oldFP, oldNS, oldRead := juicefsGhostConfig, juicefsGhostConfigFingerprint, juicefsGhostNamespaceValid, juicefsGhostReadMountInfo
	oldOpen, oldClose, oldFstat, oldSync, oldGeneration, oldTimeout := juicefsGhostOpenRoot, juicefsGhostClose, juicefsGhostFstat, juicefsGhostSyncfs, juicefsGhostRootGeneration, juicefsGhostCallerTimeout
	oldAbsent, oldScope, oldState, oldReceipt, oldDead := juicefsGhostSandboxAbsent, juicefsGhostScopeAbsent, juicefsGhostReadState, juicefsGhostReadReceipt, juicefsGhostProcessDead
	juicefsGhostConfig = func() (juicefsConfig, error) { return c, nil }
	juicefsGhostConfigFingerprint = func(juicefsConfig) (string, error) { return "fp", nil }
	juicefsGhostNamespaceValid = func(juicefsConfig, string) error { return nil }
	juicefsGhostReadMountInfo = func(string) ([]byte, error) {
		return []byte("50 1 0:42 / " + c.MountRoot + " rw - fuse.juicefs JuiceFS:dev rw\n51 50 0:42 /orgs/org_ghost/volumes/vol_ghost/live/team-x " + export + " rw - fuse.juicefs JuiceFS:dev rw\n"), nil
	}
	juicefsGhostOpenRoot = func(string) (int, error) { return 9, nil }
	juicefsGhostClose = func(int) error { return nil }
	juicefsGhostFstat = func(_ int, st *unix.Stat_t) error { st.Dev = unix.Mkdev(0, 42); return nil }
	juicefsGhostSyncfs = func(int) error { return nil }
	juicefsGhostRootGeneration = func(juicefsConfig) (string, error) { return "50\x000:42\x00fuse.juicefs", nil }
	juicefsGhostCallerTimeout = time.Second
	juicefsGhostSandboxAbsent = func(string) bool { return true }
	juicefsGhostScopeAbsent = func(string) error { return nil }
	juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
		return juicefsAttachmentState{Meta: meta, RecoveryState: "flush_uncertain", VirtiofsPID: 77, VirtiofsStart: 88}, nil
	}
	juicefsGhostReadReceipt = func(string) (juicefsOperationReceipt, error) { return ghostRetainedDetachReceipt(meta), nil }
	juicefsGhostProcessDead = func(pid int, start uint64) (bool, error) { return pid == 77 && start == 88, nil }
	t.Cleanup(func() {
		juicefsGhostConfig, juicefsGhostConfigFingerprint, juicefsGhostNamespaceValid, juicefsGhostReadMountInfo = oldConfig, oldFP, oldNS, oldRead
		juicefsGhostOpenRoot, juicefsGhostClose, juicefsGhostFstat, juicefsGhostSyncfs, juicefsGhostRootGeneration, juicefsGhostCallerTimeout = oldOpen, oldClose, oldFstat, oldSync, oldGeneration, oldTimeout
		juicefsGhostSandboxAbsent, juicefsGhostScopeAbsent, juicefsGhostReadState, juicefsGhostReadReceipt, juicefsGhostProcessDead = oldAbsent, oldScope, oldState, oldReceipt, oldDead
	})
	return meta, c, export
}

func ghostRetainedDetachReceipt(meta juicefsAttachmentMeta) juicefsOperationReceipt {
	return juicefsOperationReceipt{OperationID: meta.OperationID, State: "manual_required", Resolution: "attachment_transport", Kind: "detach", CommandOp: "volume.juicefs_detach",
		OrganizationID: meta.OrganizationID, VolumeID: meta.VolumeID, AttachmentID: meta.AttachmentID, AttachEpoch: meta.AttachEpoch,
		SandboxID: meta.SandboxID, MountPath: meta.MountPath, Subpath: meta.Subpath, Mode: meta.Mode, NamespaceFingerprint: meta.NamespaceFingerprint, VolumeGeneration: meta.VolumeGeneration}
}

func ghostENOENT() error { return &juicefsSyncFSOpenError{err: unix.ENOENT} }

func waitGhostWorker(t *testing.T, release chan struct{}, released *bool) {
	t.Helper()
	if !*released {
		close(release)
		*released = true
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		juicefsGhostExportCalls.Lock()
		pending := len(juicefsGhostExportCalls.inflight)
		juicefsGhostExportCalls.Unlock()
		if pending == 0 {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Error("timed-out ghost worker did not finish during cleanup")
}

func TestJuiceFSSyncFSNativeMissingExportIsTypedENOENT(t *testing.T) {
	err := juicefsSyncFSNative(filepath.Join(t.TempDir(), "missing", "export"))
	if !juicefsSyncFSOpenENOENT(err) {
		t.Fatalf("missing export error = %T %v, want typed ENOENT", err, err)
	}
}

func TestJuiceFSGhostExpectedRootRejectsTraversalAndKeepsCanonicalRoots(t *testing.T) {
	meta, _, _ := ghostExportFixture(t)
	for _, subpath := range []string{"..", "team-x/..", "../team-x", "/team-x", "team-x/", "team-x//nested", "team-x%2fother", "team-x\\other", "team-x\x00other"} {
		bad := meta
		bad.Subpath = subpath
		if _, err := juicefsGhostExpectedRoot(bad); err == nil {
			t.Fatalf("subpath %q was accepted", subpath)
		}
	}
	for subpath, want := range map[string]string{
		"":              "/orgs/org_ghost/volumes/vol_ghost/live",
		"team-x":        "/orgs/org_ghost/volumes/vol_ghost/live/team-x",
		"team-x/nested": "/orgs/org_ghost/volumes/vol_ghost/live/team-x/nested",
	} {
		good := meta
		good.Subpath = subpath
		got, err := juicefsGhostExpectedRoot(good)
		if err != nil || got != want {
			t.Fatalf("subpath %q root = %q, %v; want %q", subpath, got, err, want)
		}
	}
}

func TestJuiceFSGhostExportFlushesOnlyProvenCanonicalSuperblock(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	calls := 0
	juicefsGhostSyncfs = func(int) error { calls++; return nil }
	if err := juicefsFlushGhostExportForSandboxDelete(meta, export, ghostENOENT()); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("canonical Syncfs calls = %d, want 1", calls)
	}
}

func TestJuiceFSGhostExportRefusesAnythingButTypedENOENT(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	for _, original := range []error{errors.New("different flush failure"), &juicefsSyncFSOpenError{err: unix.EACCES}, &juicefsSyncFSOpenError{err: unix.EIO}, errors.New("JuiceFS host flush timed out; export remains fenced")} {
		if err := juicefsFlushGhostExportForSandboxDelete(meta, export, original); !errors.Is(err, original) {
			t.Fatalf("got %v, want original error", err)
		}
	}
}

func TestJuiceFSRetainedDetachGhostExportFlushesOnlyExactOriginalReceiptAfterGuestAndScopeAbsence(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	m := &juicefsVolumeMount{meta: meta, export: export}
	p := juicefsDetachRequestForMeta(meta)
	process := juicefsOwnedTestChild(t, m)
	if err := stopJuiceFSVirtiofsProcess(process); err != nil {
		t.Fatal(err)
	}
	juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
		return juicefsAttachmentState{Meta: meta, RecoveryState: "flush_uncertain", VirtiofsPID: process.pid, VirtiofsStart: process.start}, nil
	}
	juicefsGhostProcessDead = sharedVolumeRecordedProcessConfirmedDead
	calls := 0
	juicefsGhostSyncfs = func(int) error { calls++; return nil }
	if err := juicefsFlushGhostExportForRetainedDetach(m, p, ghostENOENT()); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("canonical Syncfs calls = %d, want 1", calls)
	}
}

func TestJuiceFSRetainedDetachGhostExportAcceptsHistoricalReceiptWithoutModeOrSubpath(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	m := &juicefsVolumeMount{meta: meta, export: export}
	p := juicefsDetachRequestForMeta(meta)
	juicefsGhostReadReceipt = func(string) (juicefsOperationReceipt, error) {
		r := ghostRetainedDetachReceipt(meta)
		r.Mode, r.Subpath = "", ""
		return r, nil
	}
	if err := juicefsFlushGhostExportForRetainedDetach(m, p, ghostENOENT()); err != nil {
		t.Fatal(err)
	}
}

func TestJuiceFSRetainedDetachGhostExportAllowsDistinctAttachAndDetachOperationIDs(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	meta.OperationID = "op_attach"
	m := &juicefsVolumeMount{meta: meta, export: export}
	p := juicefsDetachRequestForMeta(meta)
	p.OperationID = "op_detach"
	juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
		return juicefsAttachmentState{Meta: meta, RecoveryState: "flush_uncertain", VirtiofsPID: 77, VirtiofsStart: 88}, nil
	}
	juicefsGhostReadReceipt = func(operationID string) (juicefsOperationReceipt, error) {
		if operationID != p.OperationID {
			t.Fatalf("receipt lookup operation = %q, want %q", operationID, p.OperationID)
		}
		return juicefsOperationReceipt{OperationID: p.OperationID, State: "started", Kind: "detach", CommandOp: "volume.juicefs_detach",
			OrganizationID: p.OrganizationID, VolumeID: p.VolumeID, AttachmentID: p.AttachmentID, AttachEpoch: p.AttachEpoch,
			SandboxID: p.SandboxID, MountPath: p.MountPath, Subpath: meta.Subpath, Mode: meta.Mode, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration}, nil
	}
	if err := juicefsFlushGhostExportForRetainedDetach(m, p, ghostENOENT()); err != nil {
		t.Fatal(err)
	}
}

func TestJuiceFSRetainedDetachGhostExportRefusesUnauthorisedFallback(t *testing.T) {
	for name, alter := range map[string]func(*juicefsVolumeMount, *juicefsDetachRequest){
		"non ENOENT is preserved": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {},
		"receipt terminal": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadReceipt = func(string) (juicefsOperationReceipt, error) {
				r := ghostRetainedDetachReceipt(juicefsAttachmentMeta{OperationID: "op_ghost"})
				r.State = "succeeded"
				return r, nil
			}
		},
		"receipt tuple differs": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadReceipt = func(string) (juicefsOperationReceipt, error) {
				r := ghostRetainedDetachReceipt(juicefsAttachmentMeta{OperationID: "op_ghost"})
				r.AttachmentID = "other"
				return r, nil
			}
		},
		"receipt checkpoint lease": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadReceipt = func(string) (juicefsOperationReceipt, error) {
				r := ghostRetainedDetachReceipt(juicefsAttachmentMeta{OperationID: "op_ghost"})
				r.CheckpointLeaseID = "checkpoint"
				return r, nil
			}
		},
		"quiesce receipt": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadReceipt = func(string) (juicefsOperationReceipt, error) {
				r := ghostRetainedDetachReceipt(ghostRetainedDetachMeta())
				r.CommandOp = "volume.juicefs_quiesce"
				return r, nil
			}
		},
		"receipt subpath differs": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadReceipt = func(string) (juicefsOperationReceipt, error) {
				r := ghostRetainedDetachReceipt(ghostRetainedDetachMeta())
				r.Subpath = "other"
				return r, nil
			}
		},
		"state metadata differs": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
				m := ghostRetainedDetachMeta()
				m.Subpath = "other"
				return juicefsAttachmentState{Meta: m, RecoveryState: "flush_uncertain"}, nil
			}
		},
		"state recovery owner differs": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
				return juicefsAttachmentState{Meta: ghostRetainedDetachMeta(), RecoveryState: "other_transition"}, nil
			}
		},
		"recorded daemon identity incomplete": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
				return juicefsAttachmentState{Meta: ghostRetainedDetachMeta(), RecoveryState: "flush_uncertain", VirtiofsPID: 99}, nil
			}
		},
		"recorded daemon identity missing": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
				return juicefsAttachmentState{Meta: ghostRetainedDetachMeta(), RecoveryState: "flush_uncertain"}, nil
			}
		},
		"recorded daemon proof unreadable": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
				return juicefsAttachmentState{Meta: ghostRetainedDetachMeta(), RecoveryState: "flush_uncertain", VirtiofsPID: 99, VirtiofsStart: 1}, nil
			}
			juicefsGhostProcessDead = func(int, uint64) (bool, error) { return false, errors.New("proc unavailable") }
		},
		"guest remains": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostSandboxAbsent = func(string) bool { return false }
		},
		"scope remains": func(_ *juicefsVolumeMount, _ *juicefsDetachRequest) {
			juicefsGhostScopeAbsent = func(string) error { return errors.New("alive") }
		},
	} {
		t.Run(name, func(t *testing.T) {
			meta, _, export := ghostExportFixture(t)
			m, p := &juicefsVolumeMount{meta: meta, export: export}, juicefsDetachRequestForMeta(meta)
			alter(m, &p)
			original := ghostENOENT()
			if name == "non ENOENT is preserved" {
				original = &juicefsSyncFSOpenError{err: unix.EIO}
			}
			err := juicefsFlushGhostExportForRetainedDetach(m, p, original)
			if err == nil || (name == "non ENOENT is preserved" && !errors.Is(err, original)) {
				t.Fatalf("unsafe retained detach fallback result: %v", err)
			}
		})
	}
}

func TestJuiceFSRetainedDetachGhostExportRefusesLiveRecordedDaemonWithoutScope(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	m := &juicefsVolumeMount{meta: meta, export: export}
	process := juicefsOwnedTestChild(t, m)
	juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
		return juicefsAttachmentState{Meta: meta, RecoveryState: "flush_uncertain", VirtiofsPID: process.pid, VirtiofsStart: process.start}, nil
	}
	calls := 0
	juicefsGhostSyncfs = func(int) error { calls++; return nil }
	if err := juicefsFlushGhostExportForRetainedDetach(m, juicefsDetachRequestForMeta(meta), ghostENOENT()); err == nil {
		t.Fatal("live recorded daemon crossed retained-detach fallback")
	}
	if calls != 0 {
		t.Fatalf("canonical Syncfs calls = %d, want 0", calls)
	}
}

func TestJuiceFSDetachAfterGuestAbsenceUsesRetainedGhostFallbackOnlyAtProductionBoundary(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	juicefsFixtureRemoveGuest(f)
	f.mount.meta.OperationID = "op_attach_ghost_boundary"
	if err := writeJuiceFSAttachmentState(f.mount, "flush_uncertain", ""); err != nil {
		t.Fatal(err)
	}
	p := juicefsDetachRequestForMeta(f.mount.meta)
	p.OperationID = "op_detach_ghost_boundary"
	_, c, _ := ghostExportFixture(t)
	expectedRoot, err := juicefsGhostExpectedRoot(f.mount.meta)
	if err != nil {
		t.Fatal(err)
	}
	juicefsGhostReadMountInfo = func(string) ([]byte, error) {
		return []byte("50 1 0:42 / " + c.MountRoot + " rw - fuse.juicefs JuiceFS:dev rw\n51 50 0:42 " + expectedRoot + " " + f.mount.export + " rw - fuse.juicefs JuiceFS:dev rw\n"), nil
	}
	juicefsGhostReadState = func(string) (juicefsAttachmentState, error) {
		return juicefsAttachmentState{Meta: f.mount.meta, RecoveryState: "flush_uncertain", VirtiofsPID: 77, VirtiofsStart: 88}, nil
	}
	juicefsGhostReadReceipt = func(operationID string) (juicefsOperationReceipt, error) {
		if operationID != p.OperationID {
			t.Fatalf("receipt operation = %q, want %q", operationID, p.OperationID)
		}
		return juicefsOperationReceipt{OperationID: p.OperationID, State: "started", Kind: "detach", CommandOp: "volume.juicefs_detach",
			OrganizationID: p.OrganizationID, VolumeID: p.VolumeID, AttachmentID: p.AttachmentID, AttachEpoch: p.AttachEpoch,
			SandboxID: p.SandboxID, MountPath: p.MountPath, Subpath: f.mount.meta.Subpath, Mode: f.mount.meta.Mode, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration}, nil
	}
	juicefsGhostSandboxAbsent = func(string) bool { return true }
	juicefsGhostScopeAbsent = func(string) error { return nil }
	canonicalCalls := 0
	juicefsGhostSyncfs = func(int) error { canonicalCalls++; return nil }
	juicefsSyncFS = func(string) error { return ghostENOENT() }
	if err := juicefsDetachAfterGuestAbsence(f.mount, p); err != nil {
		t.Fatal(err)
	}
	if canonicalCalls != 1 || f.markers != 1 {
		t.Fatalf("production detach did not finish exact fallback: canonical=%d markers=%d", canonicalCalls, f.markers)
	}
}

func ghostRetainedDetachMeta() juicefsAttachmentMeta {
	return juicefsAttachmentMeta{AttachmentID: "att_ghost", VolumeID: "vol_ghost", OrganizationID: "org_ghost", SandboxID: "sbx_ghost", NamespaceFingerprint: "namespace", VolumeGeneration: "1", AttachEpoch: 1, Subpath: "team-x", OperationID: "op_ghost"}
}

func TestJuiceFSGhostExportRejectsIdentityAndDeviceDrift(t *testing.T) {
	for name, alter := range map[string]func(){
		"wrong export fstype": func() {
			juicefsGhostReadMountInfo = func(string) ([]byte, error) {
				return []byte("50 1 0:42 / /jfs rw - fuse.juicefs JuiceFS:dev rw\n51 50 0:42 /orgs/org_ghost/volumes/vol_ghost/live/team-x /attachments/att_ghost/export rw - ext4 /dev/x rw\n"), nil
			}
		},
		"root device differs": func() {
			juicefsGhostFstat = func(_ int, st *unix.Stat_t) error { st.Dev = unix.Mkdev(0, 43); return nil }
		},
		"root generation changes": func() {
			n := 0
			juicefsGhostRootGeneration = func(juicefsConfig) (string, error) {
				n++
				if n == 1 {
					return "50\x000:42\x00fuse.juicefs", nil
				}
				return "52\x000:42\x00fuse.juicefs", nil
			}
		},
		"wrong source": func() {
			juicefsGhostReadMountInfo = func(string) ([]byte, error) {
				return []byte("50 1 0:42 / /jfs rw - fuse.juicefs JuiceFS:other rw\n51 50 0:42 /orgs/org_ghost/volumes/vol_ghost/live/team-x /attachments/att_ghost/export rw - fuse.juicefs JuiceFS:other rw\n"), nil
			}
		},
		"wrong canonical root": func() {
			juicefsGhostReadMountInfo = func(string) ([]byte, error) {
				return []byte("50 1 0:42 /wrong /jfs rw - fuse.juicefs JuiceFS:dev rw\n51 50 0:42 /orgs/org_ghost/volumes/vol_ghost/live/team-x /attachments/att_ghost/export rw - fuse.juicefs JuiceFS:dev rw\n"), nil
			}
		},
		"syncfs eio": func() { juicefsGhostSyncfs = func(int) error { return unix.EIO } },
	} {
		t.Run(name, func(t *testing.T) {
			meta, _, export := ghostExportFixture(t)
			alter()
			if err := juicefsFlushGhostExportForSandboxDelete(meta, export, ghostENOENT()); err == nil {
				t.Fatal("unsafe ghost export was accepted")
			}
		})
	}
}

func TestJuiceFSGhostExportRejectsPostFlushTupleAndConfigDrift(t *testing.T) {
	for name, alter := range map[string]func(){
		"raw tuple": func() {
			reads := 0
			juicefsGhostReadMountInfo = func(string) ([]byte, error) {
				reads++
				dev := "0:42"
				if reads > 2 {
					dev = "0:43"
				}
				return []byte("50 1 " + dev + " / /jfs rw - fuse.juicefs JuiceFS:dev rw\n51 50 " + dev + " /orgs/org_ghost/volumes/vol_ghost/live/team-x /attachments/att_ghost/export rw - fuse.juicefs JuiceFS:dev rw\n"), nil
			}
		},
		"config uuid": func() {
			calls := 0
			juicefsGhostConfig = func() (juicefsConfig, error) {
				calls++
				if calls > 1 {
					return juicefsConfig{MountRoot: "/jfs", FilesystemUUID: "other", FilesystemName: "dev"}, nil
				}
				return juicefsConfig{MountRoot: "/jfs", FilesystemUUID: "uuid-ghost", FilesystemName: "dev"}, nil
			}
		},
		"namespace": func() {
			calls := 0
			juicefsGhostNamespaceValid = func(juicefsConfig, string) error {
				calls++
				if calls > 2 {
					return errors.New("changed")
				}
				return nil
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			meta, _, export := ghostExportFixture(t)
			alter()
			if err := juicefsFlushGhostExportForSandboxDelete(meta, export, ghostENOENT()); err == nil {
				t.Fatal("post-flush drift was accepted")
			}
		})
	}
}

func TestJuiceFSGhostExportTimeoutKeepsRestartExcluded(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	started, release := make(chan struct{}), make(chan struct{})
	released := false
	defer waitGhostWorker(t, release, &released)
	juicefsGhostCallerTimeout = time.Millisecond
	juicefsGhostSyncfs = func(int) error { close(started); <-release; return nil }
	if err := juicefsFlushGhostExportForSandboxDelete(meta, export, ghostENOENT()); err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("got %v, want timeout", err)
	}
	<-started
	if juicefsGhostExportRestartMu.TryLock() {
		juicefsGhostExportRestartMu.Unlock()
		t.Fatal("restart writer entered while ghost Syncfs still ran")
	}
	close(release)
	released = true
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if juicefsGhostExportRestartMu.TryLock() {
			juicefsGhostExportRestartMu.Unlock()
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("ghost worker did not release restart exclusion after Syncfs finished")
}

func TestJuiceFSGhostExportChangedEpochCannotJoinTimedOutWorker(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	started, release := make(chan struct{}), make(chan struct{})
	released := false
	defer waitGhostWorker(t, release, &released)
	juicefsGhostCallerTimeout = time.Millisecond
	juicefsGhostSyncfs = func(int) error { close(started); <-release; return nil }
	if err := juicefsFlushGhostExportForSandboxDelete(meta, export, ghostENOENT()); err == nil {
		t.Fatal("first caller did not time out")
	}
	<-started
	changed := meta
	changed.AttachEpoch++
	if err := juicefsFlushGhostExportForSandboxDelete(changed, export, ghostENOENT()); err == nil || !strings.Contains(err.Error(), "in-flight identity") {
		t.Fatalf("changed epoch joined old worker: %v", err)
	}
	close(release)
	released = true
}

func TestJuiceFSGhostExportSameIdentityJoinsTimedOutWorker(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	started, release := make(chan struct{}), make(chan struct{})
	released := false
	defer waitGhostWorker(t, release, &released)
	juicefsGhostCallerTimeout = time.Millisecond
	calls := 0
	juicefsGhostSyncfs = func(int) error { calls++; close(started); <-release; return nil }
	if err := juicefsFlushGhostExportForSandboxDelete(meta, export, ghostENOENT()); err == nil {
		t.Fatal("first caller did not time out")
	}
	<-started
	if err := juicefsFlushGhostExportForSandboxDelete(meta, export, ghostENOENT()); err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("same identity did not join existing worker: %v", err)
	}
	if calls != 1 {
		t.Fatalf("Syncfs calls = %d, want one shared worker", calls)
	}
}

func TestJuiceFSGhostExportRefusesWhenRestartWriterAlreadyOwnsGuard(t *testing.T) {
	meta, _, export := ghostExportFixture(t)
	juicefsGhostExportRestartMu.Lock()
	defer juicefsGhostExportRestartMu.Unlock()
	if err := juicefsFlushGhostExportForSandboxDelete(meta, export, ghostENOENT()); err == nil || !strings.Contains(err.Error(), "restart") {
		t.Fatalf("got %v, want restart exclusion", err)
	}
}
