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
	meta := juicefsAttachmentMeta{AttachmentID: "att_ghost", VolumeID: "vol_ghost", OrganizationID: "org_ghost", SandboxID: "sbx_ghost", NamespaceFingerprint: "namespace", VolumeGeneration: "1", AttachEpoch: 1, Subpath: "team-x"}
	c := juicefsConfig{MountRoot: "/jfs", FilesystemUUID: "uuid-ghost", FilesystemName: "dev"}
	export := "/attachments/att_ghost/export"
	oldConfig, oldFP, oldNS, oldRead := juicefsGhostConfig, juicefsGhostConfigFingerprint, juicefsGhostNamespaceValid, juicefsGhostReadMountInfo
	oldOpen, oldClose, oldFstat, oldSync, oldGeneration, oldTimeout := juicefsGhostOpenRoot, juicefsGhostClose, juicefsGhostFstat, juicefsGhostSyncfs, juicefsGhostRootGeneration, juicefsGhostCallerTimeout
	oldAbsent, oldScope, oldState := juicefsGhostSandboxAbsent, juicefsGhostScopeAbsent, juicefsGhostReadState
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
	juicefsGhostReadState = func(string) (juicefsAttachmentState, error) { return juicefsAttachmentState{Meta: meta}, nil }
	t.Cleanup(func() {
		juicefsGhostConfig, juicefsGhostConfigFingerprint, juicefsGhostNamespaceValid, juicefsGhostReadMountInfo = oldConfig, oldFP, oldNS, oldRead
		juicefsGhostOpenRoot, juicefsGhostClose, juicefsGhostFstat, juicefsGhostSyncfs, juicefsGhostRootGeneration, juicefsGhostCallerTimeout = oldOpen, oldClose, oldFstat, oldSync, oldGeneration, oldTimeout
		juicefsGhostSandboxAbsent, juicefsGhostScopeAbsent, juicefsGhostReadState = oldAbsent, oldScope, oldState
	})
	return meta, c, export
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
