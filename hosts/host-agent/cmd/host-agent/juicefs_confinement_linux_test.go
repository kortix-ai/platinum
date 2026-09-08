//go:build linux

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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

func writeHiddenWorkspaceRegistry(t *testing.T, c juicefsConfig, registry juicefsGitWorkspaceRegistry) {
	t.Helper()
	project := filepath.Join(c.MountRoot, "system", "git", registry.ProjectID+".git")
	workspace := filepath.Join(project, "workspaces", registry.WorkspaceID+".git")
	if err := os.MkdirAll(workspace, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, ".platinum-org"), []byte(registry.OrganizationID+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(registry)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, juicefsGitWorkspaceRegistryName), b, 0o600); err != nil {
		t.Fatal(err)
	}
}

func runWorkspaceRegistryGit(t *testing.T, gitDir, worktree string, args ...string) {
	t.Helper()
	commandArgs := append([]string{"--git-dir=" + gitDir, "--work-tree=" + worktree}, args...)
	cmd := exec.CommandContext(context.Background(), "git", commandArgs...)
	cmd.Env = append(juicefsGitEnvironment(nil),
		"GIT_AUTHOR_NAME=Platinum test", "GIT_AUTHOR_EMAIL=test@platinum.invalid",
		"GIT_COMMITTER_NAME=Platinum test", "GIT_COMMITTER_EMAIL=test@platinum.invalid")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v: %s", args, err, output)
	}
}

func TestJuiceFSVolumeDeleteUsesHiddenWorkspaceRegistryNotGuestDirectories(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_a"); err != nil || has {
		t.Fatalf("missing hidden registry was not a safe absence proof: has=%v err=%v", has, err)
	}
	workspaces := filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a", "live", "workspaces")
	if err := os.MkdirAll(filepath.Join(workspaces, "workspace_a"), 0o700); err != nil {
		t.Fatal(err)
	}
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_a"); err != nil || has {
		t.Fatalf("guest-created workspace became deletion authority: has=%v err=%v", has, err)
	}
	if err := os.RemoveAll(workspaces); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(c.MountRoot, "outside"), workspaces); err != nil {
		t.Fatal(err)
	}
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_a"); err != nil || has {
		t.Fatalf("guest workspace symlink became deletion authority: has=%v err=%v", has, err)
	}
	registry := juicefsGitWorkspaceRegistry{WorkspaceID: "workspace_a", ProjectID: "project_a", OrganizationID: "org_a", VolumeID: "vol_a", SandboxID: "sbx_a", OperationID: "op_a"}
	writeHiddenWorkspaceRegistry(t, c, registry)
	// A separate host config sees the same shared marker; no per-host state is
	// consulted, and a different volume is not fenced by it.
	peerHost := c
	if has, err := juicefsVolumeHasWorkspaceMarker(peerHost, "org_a", "vol_a"); err != nil || !has {
		t.Fatalf("hidden CP workspace did not fence peer-host deletion: has=%v err=%v", has, err)
	}
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_other"); err != nil || has {
		t.Fatalf("hidden workspace fenced a different volume: has=%v err=%v", has, err)
	}
}

func TestJuiceFSWorkspaceRegistryScopesLegacyUncertaintyToBoundProjectOrg(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	foreign := filepath.Join(c.MountRoot, "system", "git", "project_foreign.git", "workspaces", "workspace_foreign.git")
	if err := os.MkdirAll(foreign, 0o700); err != nil {
		t.Fatal(err)
	}
	// A project without a valid root-owned org marker is not target-org
	// authority, even when its hidden workspace is legacy/corrupt.
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_a"); err != nil || has {
		t.Fatalf("unbound foreign project wedged target volume deletion: has=%v err=%v", has, err)
	}
	malformed := filepath.Join(c.MountRoot, "system", "git", "project_malformed.git", "workspaces", "workspace_malformed.git")
	if err := os.MkdirAll(malformed, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(filepath.Dir(malformed)), ".platinum-org"), []byte("not an allowed org marker\x00"), 0o600); err != nil {
		t.Fatal(err)
	}
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_a"); err != nil || has {
		t.Fatalf("malformed foreign project wedged target volume deletion: has=%v err=%v", has, err)
	}
	project := filepath.Join(c.MountRoot, "system", "git", "project_a.git")
	legacy := filepath.Join(project, "workspaces", "workspace_legacy.git")
	if err := os.MkdirAll(legacy, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, ".platinum-org"), []byte("org_a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if has, err := juicefsVolumeHasWorkspaceMarker(c, "org_a", "vol_a"); err == nil || has {
		t.Fatalf("same-org legacy workspace was silently ignored: has=%v err=%v", has, err)
	}
}

func TestJuiceFSGitWorkspaceRegistrySurvivesCreateCrashAndRejectsConflictingRetry(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	p := juicefsGitRequest{WorkspaceID: "workspace_a", ProjectID: "project_a", OrganizationID: "org_a", VolumeID: "vol_a", SandboxID: "sbx_a", Branch: "workspace_a", OperationID: "op_create_a"}
	project := filepath.Join(c.MountRoot, "system", "git", p.ProjectID+".git")
	if err := os.MkdirAll(project, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, ".platinum-org"), []byte(p.OrganizationID+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// This is the only pre-publication crash residue: it is outside
	// workspaces, has no marker, and a retry must not demand a guest worktree
	// or initialized hidden HEAD merely to create the original workspace.
	if err := os.MkdirAll(filepath.Join(project, ".platinum-workspace-staging", "interrupted-before-marker"), 0o700); err != nil {
		t.Fatal(err)
	}
	// Registry publication is intentionally before guest export/checkout. A
	// crash at that boundary remains a durable deletion fence and an exact
	// retry observes the same immutable ownership record.
	gitDir, err := juicefsGitEnsureWorkspaceRegistry(c, p)
	if err != nil {
		t.Fatal(err)
	}
	// `git init --bare` accepts the already-durable registry file. This is the
	// actual bootstrap ordering: publish authority, then initialize hidden Git,
	// then (outside this test) export the guest worktree.
	init := exec.CommandContext(context.Background(), "git", "init", "--bare", "--initial-branch="+p.Branch, gitDir)
	init.Env = juicefsGitEnvironment(nil)
	if output, err := init.CombinedOutput(); err != nil {
		t.Fatalf("registry-first hidden Git initialization failed: %v: %s", err, output)
	}
	if _, err := os.Stat(filepath.Join(gitDir, "HEAD")); err != nil {
		t.Fatalf("registry-first hidden Git initialization has no HEAD: %v", err)
	}
	if has, err := juicefsVolumeHasWorkspaceMarker(c, p.OrganizationID, p.VolumeID); err != nil || !has {
		t.Fatalf("create-crash registry did not retain deletion fence: has=%v err=%v", has, err)
	}
	if _, err := juicefsGitEnsureWorkspaceRegistry(c, p); err != nil {
		t.Fatalf("exact create retry did not reuse registry: %v", err)
	}
	conflict := p
	conflict.VolumeID = "vol_other"
	if _, err := juicefsGitEnsureWorkspaceRegistry(c, conflict); err == nil {
		t.Fatal("conflicting create retry replaced shared workspace registry")
	}
}

func TestJuiceFSGitDeleteRegistryPreflightAllowsRetainedAndPostPurgeReplay(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	p := juicefsGitRequest{WorkspaceID: "workspace_a", ProjectID: "project_a", OrganizationID: "org_a", VolumeID: "vol_a", SandboxID: "sbx_a", Branch: "workspace_a", OperationID: "op_delete_a"}
	// Retention never required guest/hidden adoption, and a completed physical
	// purge has neither directory left to adopt on a later receipt retry.
	if err := juicefsGitDeleteRegistryPreflight(c, p, nil); err != nil {
		t.Fatalf("retained delete unexpectedly required workspace adoption: %v", err)
	}
	p.Purge = true
	if err := juicefsGitDeleteRegistryPreflight(c, p, nil); err != nil {
		t.Fatalf("post-purge retry unexpectedly required a removed registry: %v", err)
	}
	if err := juicefsPurgeGitWorkspace(c, p.OrganizationID, p.VolumeID, p.ProjectID, p.WorkspaceID); err != nil {
		t.Fatalf("post-purge physical cleanup replay was not idempotent: %v", err)
	}
	// Conversely, a still-present legacy hidden directory remains fail closed
	// until its exact guest/hidden tuple is adopted.
	legacy := filepath.Join(c.MountRoot, "system", "git", p.ProjectID+".git", "workspaces", p.WorkspaceID+".git")
	if err := os.MkdirAll(legacy, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := juicefsGitDeleteRegistryPreflight(c, p, nil); err == nil {
		t.Fatal("purge accepted a present legacy workspace without adoption proof")
	}
}

func TestJuiceFSGitDeleteRegistryPreflightCompletesExactLegacyPartialPurge(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	p := juicefsGitRequest{WorkspaceID: "workspace_a", ProjectID: "project_a", OrganizationID: "org_a", VolumeID: "vol_a", SandboxID: "sbx_a", Branch: "workspace_a", OperationID: "op_delete_a", Purge: true}
	project := filepath.Join(c.MountRoot, "system", "git", p.ProjectID+".git")
	legacy := filepath.Join(project, "workspaces", p.WorkspaceID+".git")
	if err := os.MkdirAll(legacy, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, ".platinum-org"), []byte(p.OrganizationID+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// This simulates the old partial-purge boundary: host-only legacy metadata
	// remains, while the guest workspace is already gone. The production delete
	// path has already opened this exact org-bound bare project before invoking
	// the preflight; an exact durable mapping is the remaining legacy evidence.
	state := &juicefsGitWorkspace{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, OrganizationID: p.OrganizationID, VolumeID: p.VolumeID, SandboxID: p.SandboxID, Branch: p.Branch, State: "retained"}
	if err := juicefsGitDeleteRegistryPreflight(c, p, state); err != nil {
		t.Fatalf("exact legacy partial purge still required guest adoption: %v", err)
	}
	conflict := *state
	conflict.VolumeID = "vol_other"
	if err := juicefsGitDeleteRegistryPreflight(c, p, &conflict); err == nil {
		t.Fatal("legacy partial purge accepted a mismatched durable mapping")
	}
	if err := juicefsGitDeleteRegistryPreflight(c, p, nil); err == nil {
		t.Fatal("legacy partial purge accepted no durable mapping")
	}
}

func TestJuiceFSGitWorkspaceRegistryAdoptsOnlyExactLegacyWorkspace(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	p := juicefsGitRequest{WorkspaceID: "workspace_a", ProjectID: "project_a", OrganizationID: "org_a", VolumeID: "vol_a", SandboxID: "sbx_a", Branch: "workspace_a", OperationID: "op_adopt_a"}
	project := filepath.Join(c.MountRoot, "system", "git", p.ProjectID+".git")
	gitDir := filepath.Join(project, "workspaces", p.WorkspaceID+".git")
	if err := os.MkdirAll(project, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, ".platinum-org"), []byte(p.OrganizationID+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	export, err := ensureJuiceFSGitWorkspace(c, p.OrganizationID, p.VolumeID, p.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	defer export.Close()
	worktree, err := juicefsGitWorkspacePath(export)
	if err != nil {
		t.Fatal(err)
	}
	init := exec.CommandContext(context.Background(), "git", "init", "--bare", "--initial-branch="+p.Branch, gitDir)
	init.Env = juicefsGitEnvironment(nil)
	if output, err := init.CombinedOutput(); err != nil {
		t.Fatalf("initialize legacy hidden workspace: %v: %s", err, output)
	}
	runWorkspaceRegistryGit(t, gitDir, worktree, "config", "core.bare", "false")
	if err := os.WriteFile(filepath.Join(c.MountRoot, "orgs", p.OrganizationID, "volumes", p.VolumeID, "live", "workspaces", p.WorkspaceID, "README"), []byte("legacy"), 0o600); err != nil {
		t.Fatal(err)
	}
	runWorkspaceRegistryGit(t, gitDir, worktree, "add", "--", "README")
	runWorkspaceRegistryGit(t, gitDir, worktree, "commit", "-m", "legacy workspace")

	wrongVolume := p
	wrongVolume.VolumeID = "vol_other"
	if _, err := juicefsGitAdoptWorkspaceRegistry(c, wrongVolume); err == nil {
		t.Fatal("legacy adoption accepted a different CP volume identity")
	}
	if _, err := juicefsGitAdoptWorkspaceRegistry(c, p); err != nil {
		t.Fatalf("exact legacy workspace was not adopted: %v", err)
	}
	registry, err := juicefsGitReadWorkspaceRegistry(filepath.Join(gitDir, juicefsGitWorkspaceRegistryName))
	if err != nil || !juicefsGitWorkspaceRegistryMatchesCreate(registry, p) {
		t.Fatalf("adoption did not publish the exact immutable registry: registry=%+v err=%v", registry, err)
	}
}

// A read-write attachment on one host has to be visible to every other host:
// the in-memory map and the per-host state directory are both local, so only
// this shared-filesystem marker can stop a sibling host from erasing a volume
// somebody is actively writing.
func TestJuiceFSVolumeDeleteFencesCrossHostReadWriteAttachment(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	oldScopes := juicefsAttachmentScopes
	juicefsAttachmentScopes = func(string) ([]string, error) { return nil, nil }
	t.Cleanup(func() { juicefsAttachmentScopes = oldScopes })
	c, _, _ := juicefsConfinementFixture(t)
	meta := juicefsAttachmentMeta{
		AttachmentID: "att_a", VolumeID: "vol_a", OrganizationID: "org_a", SandboxID: "sbx_a",
		Mode: "rw", AttachEpoch: 3,
	}
	if has, err := juicefsVolumeHasRWAttachmentMarker(c, "org_a", "vol_a", "host_b", true); err != nil || has {
		t.Fatalf("a volume with no attachment was not a safe absence proof: has=%v err=%v", has, err)
	}
	// A read-only attachment never blocks a delete.
	ro := meta
	ro.Mode, ro.AttachmentID = "ro", "att_ro"
	if err := juicefsWriteRWAttachmentMarker(c, "host_a", ro); err != nil {
		t.Fatal(err)
	}
	if has, err := juicefsVolumeHasRWAttachmentMarker(c, "org_a", "vol_a", "host_b", true); err != nil || has {
		t.Fatalf("a read-only attachment fenced deletion: has=%v err=%v", has, err)
	}

	if err := juicefsWriteRWAttachmentMarker(c, "host_a", meta); err != nil {
		t.Fatal(err)
	}
	// The marker is not guest-visible and does not live under the quota-bearing
	// live generation.
	if _, err := os.Lstat(filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a", "live", juicefsRWAttachmentMarkerDir)); !os.IsNotExist(err) {
		t.Fatalf("attachment fence leaked into the guest-visible live generation: %v", err)
	}
	// Another host must fail closed, and must never reclaim host_a's marker.
	if has, err := juicefsVolumeHasRWAttachmentMarker(c, "org_a", "vol_a", "host_b", true); err != nil || !has {
		t.Fatalf("a live read-write attachment on another host did not fence deletion: has=%v err=%v", has, err)
	}
	markers := filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a", juicefsRWAttachmentMarkerDir)
	if _, err := os.Lstat(filepath.Join(markers, "att_a")); err != nil {
		t.Fatalf("another host's attachment fence was reclaimed: %v", err)
	}
	// The owning host reclaims only its own leftover, and only when the caller
	// has already proven it holds no attachment for the volume.
	if has, err := juicefsVolumeHasRWAttachmentMarker(c, "org_a", "vol_a", "host_a", false); err != nil || !has {
		t.Fatalf("own marker was ignored without a reclaim authorization: has=%v err=%v", has, err)
	}
	if has, err := juicefsVolumeHasRWAttachmentMarker(c, "org_a", "vol_a", "host_a", true); err != nil || has {
		t.Fatalf("owning host could not reclaim its own stale fence: has=%v err=%v", has, err)
	}

	// Detach retracts the fence; retracting twice, or on a volume that is
	// already gone, is not an error.
	if err := juicefsWriteRWAttachmentMarker(c, "host_a", meta); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRemoveRWAttachmentMarker(c, "org_a", "vol_a", "att_a"); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRemoveRWAttachmentMarker(c, "org_a", "vol_a", "att_a"); err != nil {
		t.Fatalf("retracting an absent fence was an error: %v", err)
	}
	if err := juicefsRemoveRWAttachmentMarker(c, "org_a", "vol_missing", "att_a"); err != nil {
		t.Fatalf("retracting a fence on an absent volume was an error: %v", err)
	}
	if has, err := juicefsVolumeHasRWAttachmentMarker(c, "org_a", "vol_a", "host_b", true); err != nil || has {
		t.Fatalf("a detached attachment still fenced deletion: has=%v err=%v", has, err)
	}

	// An unreadable or swapped fence directory is uncertainty, never absence.
	if err := os.RemoveAll(markers); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(c.MountRoot, "outside"), markers); err != nil {
		t.Fatal(err)
	}
	if has, err := juicefsVolumeHasRWAttachmentMarker(c, "org_a", "vol_a", "host_a", true); err == nil || has {
		t.Fatalf("symlinked attachment fence was treated as safely absent: has=%v err=%v", has, err)
	}
	if err := juicefsWriteRWAttachmentMarker(c, "host_a", meta); err == nil {
		t.Fatal("a symlinked fence directory accepted a marker write")
	}
	if err := os.Remove(markers); err != nil {
		t.Fatal(err)
	}
	// A non-regular entry inside the fence directory is uncertainty too.
	if err := os.MkdirAll(filepath.Join(markers, "att_dir"), 0o700); err != nil {
		t.Fatal(err)
	}
	if has, err := juicefsVolumeHasRWAttachmentMarker(c, "org_a", "vol_a", "host_a", true); err == nil || has {
		t.Fatalf("a non-regular fence entry was treated as reclaimable: has=%v err=%v", has, err)
	}
}

// The sentinel name this host must choose. Spelled out rather than taken from
// the probe so the scheme itself is pinned: a change back to one fleet-wide
// name has to break this test.
func juicefsObjectHealthSentinelFor(host string) string {
	digest := sha256.Sum256([]byte(host))
	return ".platinum-object-health-v1." + hex.EncodeToString(digest[:8])
}

func TestJuiceFSObjectStoreProbeUsesHiddenPinnedSentinel(t *testing.T) {
	c, _, _ := juicefsConfinementFixture(t)
	restore := hostID
	t.Cleanup(func() { hostID = restore })
	hostID = "host_probe_a"

	if err := juicefsObjectStoreHealthProbe(c); err != nil {
		t.Fatalf("confined object-store probe failed on a local filesystem fixture: %v", err)
	}
	health := filepath.Join(c.MountRoot, "system", "health")
	sentinel := juicefsObjectHealthSentinelFor(hostID)
	info, err := os.Lstat(filepath.Join(health, sentinel))
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
		t.Fatalf("object-store probe did not create a root-only regular sentinel: info=%#v err=%v", info, err)
	}
	// The name must be derived from this host and nothing else: the probe
	// truncates, writes and fsyncs on a 60s timer, so one shared name is one
	// inode whose write lock serialises the whole fleet and which a single
	// wedged host wedges for everyone.
	entries, err := os.ReadDir(health)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != sentinel {
		t.Fatalf("object-store probe did not name its sentinel after this host alone: %v", entries)
	}
	// ...and derived, not disclosed: a directory listing must not carry the
	// host identity, the same reason the contents are a fixed digest.
	if strings.Contains(sentinel, hostID) {
		t.Fatalf("object-store sentinel name leaks the host identity: %q", sentinel)
	}

	// A second host on the same filesystem gets its own inode.
	hostID = "host_probe_b"
	peer := juicefsObjectHealthSentinelFor(hostID)
	if peer == sentinel {
		t.Fatal("two hosts derived the same object-health sentinel")
	}
	if err := juicefsObjectStoreHealthProbe(c); err != nil {
		t.Fatalf("confined object-store probe failed for a second host: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(health, peer)); err != nil {
		t.Fatalf("a second host did not get its own object-health sentinel: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(health, sentinel)); err != nil {
		t.Fatalf("a second host's probe disturbed the first host's sentinel: %v", err)
	}

	if _, err := os.Lstat(filepath.Join(c.MountRoot, "orgs", "org_a", "volumes", "vol_a", "live", "system")); !os.IsNotExist(err) {
		t.Fatalf("object-store probe escaped hidden system namespace: %v", err)
	}
}
