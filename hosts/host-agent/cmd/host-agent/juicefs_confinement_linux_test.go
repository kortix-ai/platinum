//go:build linux

package main

import (
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

func juicefsConfinementFixture(t *testing.T) (juicefsConfig, juicefsAttachmentMeta, string) {
	t.Helper()
	root := t.TempDir()
	live := filepath.Join(root, "orgs", "org_a", "volumes", "vol_a", "live")
	if err := os.MkdirAll(filepath.Join(live, "safe", "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	return juicefsConfig{MountRoot: root}, juicefsAttachmentMeta{OrganizationID: "org_a", VolumeID: "vol_a", Subpath: "safe/nested"}, outside
}

func TestJuiceFSOpenat2ConfinementRejectsTraversalAndSymlinks(t *testing.T) {
	c, meta, outside := juicefsConfinementFixture(t)
	for _, subpath := range []string{"../outside", "%2e%2e/outside", "%2foutside", "%5coutside", "%252foutside", "safe/../nested"} {
		meta.Subpath = subpath
		if _, err := openJuiceFSConfinedExport(c, meta); err == nil {
			t.Fatalf("subpath %q escaped validation", subpath)
		}
	}
	live := filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a", "live")
	if err := os.Symlink(outside, filepath.Join(live, "linked")); err != nil {
		t.Fatal(err)
	}
	meta.Subpath = "linked"
	if _, err := openJuiceFSConfinedExport(c, meta); err == nil {
		t.Fatal("final symlink was accepted")
	}
	if err := os.Symlink(outside, filepath.Join(live, "safe", "escape")); err != nil {
		t.Fatal(err)
	}
	meta.Subpath = "safe/escape"
	if _, err := openJuiceFSConfinedExport(c, meta); err == nil {
		t.Fatal("intermediate symlink was accepted")
	}
}

func TestJuiceFSGitLargeFilePolicyUsesPinnedNoFollowDescriptors(t *testing.T) {
	c, _, outside := juicefsConfinementFixture(t)
	export, err := ensureJuiceFSGitWorkspace(c, "org_a", "vol_a", "workspace_a")
	if err != nil {
		t.Fatal(err)
	}
	defer export.Close()
	worktree := filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a", "live", "workspaces", "workspace_a")
	if err := os.Mkdir(filepath.Join(worktree, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worktree, "nested", "large"), make([]byte, 17), 0o600); err != nil {
		t.Fatal(err)
	}
	if tooLarge, err := juicefsGitWorktreeEntryTooLarge(export.fd, "nested/large", 16); err != nil || !tooLarge {
		t.Fatalf("regular worktree file size was not confined/read: tooLarge=%v err=%v", tooLarge, err)
	}
	if err := os.Symlink(outside, filepath.Join(worktree, "linked")); err != nil {
		t.Fatal(err)
	}
	if tooLarge, err := juicefsGitWorktreeEntryTooLarge(export.fd, "linked", 1); err != nil || tooLarge {
		t.Fatalf("Git symlink was dereferenced by size policy: tooLarge=%v err=%v", tooLarge, err)
	}
	for _, path := range []string{"../outside", "/outside", "nested/../large", "%2f..%2foutside", "%252foutside"} {
		if _, err := juicefsGitWorktreeEntryTooLarge(export.fd, path, 1); err == nil {
			t.Fatalf("unsafe/literal encoded path %q was accepted as a host traversal", path)
		}
	}
}

func TestJuiceFSOpenat2ConfinementSurvivesSymlinkSwapRace(t *testing.T) {
	c, meta, outside := juicefsConfinementFixture(t)
	live := filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a", "live")
	safe := filepath.Join(live, "safe")
	outsideInfo, err := os.Stat(outside)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	stop := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			_ = os.Rename(safe, safe+".real")
			_ = os.Symlink(outside, safe)
			_ = os.Remove(safe)
			_ = os.Rename(safe+".real", safe)
		}
	}()
	for i := 0; i < 500; i++ {
		e, err := openJuiceFSConfinedExport(c, meta)
		if err != nil {
			continue // a concurrent swap is safely rejected
		}
		var st unix.Stat_t
		if err := unix.Fstat(e.fd, &st); err != nil {
			e.Close()
			t.Fatal(err)
		}
		e.Close()
		if uint64(st.Ino) == outsideInfo.Sys().(*syscall.Stat_t).Ino {
			close(stop)
			wg.Wait()
			t.Fatal("symlink-swap race exported outside directory")
		}
	}
	close(stop)
	wg.Wait()
}

func TestJuiceFSCanonicalVolumeAbsenceIsNoFollowAndExact(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	absent, err := juicefsCanonicalVolumeAbsent(c, "org_a", "vol_a")
	if err != nil || absent {
		t.Fatalf("existing canonical volume was treated as absent: absent=%v err=%v", absent, err)
	}
	volume := filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a")
	if err := os.RemoveAll(volume); err != nil {
		t.Fatal(err)
	}
	absent, err = juicefsCanonicalVolumeAbsent(c, "org_a", "vol_a")
	if err != nil || !absent {
		t.Fatalf("removed canonical volume absence was not proven: absent=%v err=%v", absent, err)
	}
	// A recreated symlink is neither a valid volume nor evidence that deletion
	// succeeded. The caller must retain capacity and seek recovery instead.
	if err := os.Symlink(filepath.Join(c.MountRoot, "outside"), volume); err != nil {
		t.Fatal(err)
	}
	if absent, err := juicefsCanonicalVolumeAbsent(c, "org_a", "vol_a"); err == nil || absent {
		t.Fatalf("symlinked canonical volume yielded unsafe absence proof: absent=%v err=%v", absent, err)
	}
}

func TestJuiceFSVolumeDeleteFencesGuestWorkspaceDirectory(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_a"); err != nil || has {
		t.Fatalf("empty/missing workspace directory was not a safe absence proof: has=%v err=%v", has, err)
	}
	workspaces := filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a", "live", "workspaces")
	if err := os.MkdirAll(filepath.Join(workspaces, "workspace_a"), 0o700); err != nil {
		t.Fatal(err)
	}
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_a"); err != nil || !has {
		t.Fatalf("live workspace was not a deletion fence: has=%v err=%v", has, err)
	}
	if err := os.RemoveAll(workspaces); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(c.MountRoot, "outside"), workspaces); err != nil {
		t.Fatal(err)
	}
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_a"); err == nil || has {
		t.Fatalf("symlinked workspace fence was treated as safely absent: has=%v err=%v", has, err)
	}
}

func TestJuiceFSObjectStoreProbeUsesHiddenPinnedSentinel(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	if err := juicefsObjectStoreHealthProbe(c); err != nil {
		t.Fatalf("confined object-store probe failed on a local filesystem fixture: %v", err)
	}
	path := filepath.Join(c.MountRoot, "system", "health", ".platinum-object-health-v1")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
		t.Fatalf("object-store probe did not create a root-only regular sentinel: info=%#v err=%v", info, err)
	}
	if _, err := os.Lstat(filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a", "live", "system")); !os.IsNotExist(err) {
		t.Fatalf("object-store probe escaped hidden system namespace: %v", err)
	}
}
