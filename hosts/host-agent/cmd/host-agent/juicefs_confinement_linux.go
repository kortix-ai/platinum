//go:build linux

package main

// This file is the only path from a JuiceFS volume to a sandbox export.  A
// string-prefix check, EvalSymlinks, or Lstat walk is not a confinement
// primitive: a sandbox can replace a component with a symlink after the check
// and before mount(2).  openat2 pins the exact directory descriptor while
// rejecting traversal, symlinks and procfs magic links in the kernel.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

type juicefsConfinedExport struct{ fd int }

// juicefsObjectStoreHealthProbe uses a hidden per-host sentinel rather than an
// S3 command-line probe.  The root JuiceFS mount is the only caller-visible
// namespace coordinate, and every lookup below it is pinned by openat2.  The
// sentinel is intentionally not tenant-derived and can never be exported to a
// sandbox: `/system` is outside every authorized volume `live` directory.
func juicefsObjectStoreHealthProbe(c juicefsConfig) error {
	rootFD, err := unix.Open(c.MountRoot, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return errors.New("JuiceFS root mount is unavailable for object health probe")
	}
	defer unix.Close(rootFD)
	parent := rootFD
	for _, part := range []string{"system", "health"} {
		if err := unix.Mkdirat(parent, part, 0o700); err != nil && err != unix.EEXIST {
			if parent != rootFD {
				_ = unix.Close(parent)
			}
			return errors.New("JuiceFS object health namespace is unavailable")
		}
		next, err := unix.Openat2(parent, part, &unix.OpenHow{
			Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
			Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
		})
		if parent != rootFD {
			_ = unix.Close(parent)
		}
		if err != nil {
			return errors.New("JuiceFS object health namespace is unsafe")
		}
		parent = next
	}
	defer unix.Close(parent)
	// PER HOST, not one shared name. Every host in the namespace mounts the same
	// JuiceFS filesystem, so a fixed name is a single shared inode that the whole
	// fleet writes, truncates and fsyncs on a 60s timer. One host that wedges
	// that inode wedges it for everyone, and the client's per-inode write lock
	// serialises the fleet's probes even when nothing is wrong. On the
	// Development fleet this was inode 4, and a single client-side panic against
	// it produced 68,731 blocked write-lock waits on one host while a second
	// host was logging slow operations on the very same inode.
	//
	// The suffix is a digest of the host id, not the id itself, so a directory
	// listing still carries no host identity — the same reason the file's
	// contents are a fixed digest.
	hostDigest := sha256.Sum256([]byte(hostID))
	sentinel := ".platinum-object-health-v1." + hex.EncodeToString(hostDigest[:8])
	fd, err := unix.Openat2(parent, sentinel, &unix.OpenHow{
		Flags:   unix.O_RDWR | unix.O_CREAT | unix.O_CLOEXEC | unix.O_NOFOLLOW,
		Mode:    0o600,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return errors.New("JuiceFS object health sentinel is unavailable")
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
		return errors.New("JuiceFS object health sentinel is unsafe")
	}
	// A fixed digest avoids putting an identity, host path, timestamp, object
	// coordinate, or random token in a log. The fsync+syncfs+pread sequence is
	// still a positive write-through/read-after-write probe of this client.
	digest := sha256.Sum256([]byte("platinum-juicefs-object-health-v1"))
	if err := unix.Ftruncate(fd, 0); err != nil {
		return errors.New("JuiceFS object health sentinel cannot be truncated")
	}
	if n, err := unix.Pwrite(fd, digest[:], 0); err != nil || n != len(digest) {
		return errors.New("JuiceFS object health sentinel write failed")
	}
	if err := unix.Fsync(fd); err != nil {
		return errors.New("JuiceFS object health sentinel fsync failed")
	}
	if err := unix.Syncfs(fd); err != nil {
		return errors.New("JuiceFS object health sentinel syncfs failed")
	}
	got := make([]byte, len(digest))
	if n, err := unix.Pread(fd, got, 0); err != nil || n != len(got) {
		return errors.New("JuiceFS object health sentinel readback failed")
	}
	if string(got) != string(digest[:]) {
		return errors.New("JuiceFS object health sentinel checksum mismatch")
	}
	return nil
}

// juicefsGitWorktreeEntryTooLarge resolves an index pathname from a pinned
// workspace descriptor.  It does not use os.Stat on a guest-controlled string:
// Git tracks symlinks as symlinks, and a host-side policy check must never turn
// one into an outside-the-worktree stat/read side channel.
func juicefsGitWorktreeEntryTooLarge(rootFD int, name string, max int64) (bool, error) {
	if rootFD < 0 || name == "" || !utf8.ValidString(name) || strings.HasPrefix(name, "/") || strings.ContainsRune(name, '\x00') {
		return false, errors.New("invalid Git worktree path")
	}
	parts := strings.Split(name, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return false, errors.New("invalid Git worktree path")
		}
	}
	parentFD := rootFD
	if len(parts) > 1 {
		fd, err := unix.Openat2(rootFD, strings.Join(parts[:len(parts)-1], "/"), &unix.OpenHow{
			Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC,
			Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
		})
		if err != nil {
			return false, errors.New("Git worktree parent is unsafe")
		}
		defer unix.Close(fd)
		parentFD = fd
	}
	var before unix.Stat_t
	if err := unix.Fstatat(parentFD, parts[len(parts)-1], &before, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return false, errors.New("Git worktree entry is unavailable")
	}
	if before.Mode&unix.S_IFMT == unix.S_IFLNK {
		return false, nil
	}
	if before.Mode&unix.S_IFMT != unix.S_IFREG {
		return false, nil
	}
	fd, err := unix.Openat2(parentFD, parts[len(parts)-1], &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return false, errors.New("Git worktree entry changed during policy check")
	}
	defer unix.Close(fd)
	var pinned unix.Stat_t
	if err := unix.Fstat(fd, &pinned); err != nil || pinned.Mode&unix.S_IFMT != unix.S_IFREG || pinned.Ino != before.Ino || pinned.Dev != before.Dev {
		return false, errors.New("Git worktree entry changed during policy check")
	}
	return pinned.Size > max, nil
}

func (e *juicefsConfinedExport) Close() {
	if e != nil && e.fd >= 0 {
		_ = unix.Close(e.fd)
		e.fd = -1
	}
}

func openJuiceFSConfinedExport(c juicefsConfig, m juicefsAttachmentMeta) (*juicefsConfinedExport, error) {
	if err := validateSharedSubpath(m.Subpath); err != nil {
		return nil, err
	}
	// MountRoot comes solely from root-owned configuration. O_NOFOLLOW protects
	// the first lookup, while the complete fixed stable-ID path below is opened
	// relative to that descriptor with RESOLVE_BENEATH|NO_SYMLINKS.
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, errors.New("JuiceFS mount root is unavailable")
	}
	defer unix.Close(rootFD)
	parts := []string{"orgs", m.OrganizationID, "volumes", m.VolumeID, "live"}
	if m.Subpath != "" {
		parts = append(parts, strings.Split(m.Subpath, "/")...)
	}
	fd, err := unix.Openat2(rootFD, strings.Join(parts, "/"), &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return nil, errors.New("JuiceFS attachment subpath is unavailable or escapes its authorized directory")
	}
	return &juicefsConfinedExport{fd: fd}, nil
}

// ensureJuiceFSGitWorkspace creates only a CP-derived workspace below the
// authorized volume live directory. Every component is opened with openat2;
// a sandbox-created symlink or swap cannot redirect a host-side git command.
func ensureJuiceFSGitWorkspace(c juicefsConfig, orgID, volumeID, workspaceID string) (*juicefsConfinedExport, error) {
	if err := validateJuiceFSIDs(map[string]string{"organization_id": orgID, "volume_id": volumeID, "workspace_id": workspaceID}); err != nil {
		return nil, err
	}
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, errors.New("JuiceFS mount root is unavailable")
	}
	parent := rootFD
	parts := []string{"orgs", orgID, "volumes", volumeID, "live", "workspaces", workspaceID}
	for _, part := range parts {
		if err := unix.Mkdirat(parent, part, 0o700); err != nil && err != unix.EEXIST {
			if parent != rootFD {
				_ = unix.Close(parent)
			}
			_ = unix.Close(rootFD)
			return nil, errors.New("JuiceFS git workspace cannot be created")
		}
		next, err := unix.Openat2(parent, part, &unix.OpenHow{Flags: unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS})
		if parent != rootFD {
			_ = unix.Close(parent)
		}
		if err != nil {
			_ = unix.Close(rootFD)
			return nil, errors.New("JuiceFS git workspace is unavailable or escapes its authorized volume")
		}
		parent = next
	}
	_ = unix.Close(rootFD)
	return &juicefsConfinedExport{fd: parent}, nil
}

// openJuiceFSGitWorkspace is used after create. Unlike ensure it never makes
// a directory, so a replayed delete/checkpoint cannot manufacture a workspace
// and then report success. The descriptor pins the exact object beneath the
// stable org/volume root against symlink replacement races.
func openJuiceFSGitWorkspace(c juicefsConfig, orgID, volumeID, workspaceID string) (*juicefsConfinedExport, error) {
	if err := validateJuiceFSIDs(map[string]string{"organization_id": orgID, "volume_id": volumeID, "workspace_id": workspaceID}); err != nil {
		return nil, err
	}
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, errors.New("JuiceFS mount root is unavailable")
	}
	defer unix.Close(rootFD)
	parts := []string{"orgs", orgID, "volumes", volumeID, "live", "workspaces", workspaceID}
	fd, err := unix.Openat2(rootFD, strings.Join(parts, "/"), &unix.OpenHow{Flags: unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS})
	if err != nil {
		return nil, errors.New("JuiceFS Git workspace is unavailable or escapes its authorized volume")
	}
	return &juicefsConfinedExport{fd: fd}, nil
}

// juicefsOpenRelativeDirectory opens a host-derived directory below the
// JuiceFS mount without permitting a caller-controlled path component.  It is
// used by destructive workspace cleanup as well as exports: `os.RemoveAll` on
// a textual path would re-resolve intermediate components after validation.
func juicefsOpenRelativeDirectory(c juicefsConfig, parts []string) (int, error) {
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return -1, errors.New("JuiceFS mount root is unavailable")
	}
	fd, err := unix.Openat2(rootFD, strings.Join(parts, "/"), &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	_ = unix.Close(rootFD)
	if err != nil {
		return -1, errors.New("JuiceFS derived directory is unavailable or escapes confinement")
	}
	return fd, nil
}

func juicefsOpenDerivedPath(c juicefsConfig, parts []string) (*juicefsConfinedExport, error) {
	if len(parts) == 0 {
		return nil, errors.New("empty confined JuiceFS path")
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.Contains(part, "/") || strings.ContainsRune(part, '\x00') {
			return nil, errors.New("invalid confined JuiceFS path")
		}
	}
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, errors.New("JuiceFS mount root is unavailable")
	}
	defer unix.Close(rootFD)
	fd, err := unix.Openat2(rootFD, strings.Join(parts, "/"), &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return nil, errors.New("derived JuiceFS path is unavailable or unsafe")
	}
	return &juicefsConfinedExport{fd: fd}, nil
}

func juicefsConfinedRelativeAbsent(c juicefsConfig, parts []string) (bool, error) {
	if len(parts) == 0 {
		return false, errors.New("empty confined JuiceFS path")
	}
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return false, errors.New("JuiceFS mount root is unavailable")
	}
	defer unix.Close(rootFD)
	fd, err := unix.Openat2(rootFD, strings.Join(parts, "/"), &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if errors.Is(err, unix.ENOENT) {
		return true, nil
	}
	if err != nil {
		return false, errors.New("JuiceFS path absence cannot be proven")
	}
	_ = unix.Close(fd)
	return false, nil
}

// juicefsPathBeneathRoot is the belt to openat2's braces: the descriptor was
// already opened with RESOLVE_BENEATH, so this only rejects a resolved path
// that somehow escaped the configured mount root before it reaches the client.
func juicefsPathBeneathRoot(c juicefsConfig, path string) bool {
	root := strings.TrimRight(c.MountRoot, "/")
	if root == "" || path == "" || !filepath.IsAbs(path) {
		return false
	}
	return path == root || strings.HasPrefix(path, root+"/")
}

// juicefsRmrSkipTrashRelative keeps the exact derived directory descriptor
// pinned throughout the client invocation. `/proc/<agent>/fd/N` resolves to
// that pinned object, so a guest cannot swap an intermediate component between
// validation and `juicefs rmr --skip-trash`.
func juicefsRmrSkipTrashRelative(c juicefsConfig, parts []string) error {
	export, err := juicefsOpenDerivedPath(c, parts)
	if err != nil {
		absent, absentErr := juicefsConfinedRelativeAbsent(c, parts)
		if absentErr == nil && absent {
			return nil
		}
		return err
	}
	defer export.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	// `juicefs rmr` locates its filesystem by walking UP from the argument
	// looking for the mount's `.control` file. Handed `/proc/<pid>/fd/N` it
	// walks into `/proc/<pid>/fd`, finds no `.control`, prints
	//
	//   <ERROR>: Open control file for "/proc/<pid>/fd": ... .control: no such file
	//
	// and then EXITS 0 having deleted nothing. Every JuiceFS volume delete
	// therefore reported success, removed no data, and failed its own absence
	// readback below — the volume stayed on disk while the control plane
	// recorded it deleted. Verified on the rig: the same rmr against the
	// resolved path removes the tree instantly.
	//
	// The descriptor stays open across the call, so it still pins the exact
	// directory we validated; we hand the client the path that descriptor
	// resolves to, which is the form every other juicefs invocation here uses.
	// The absence readback is the proof that the right thing was removed.
	target, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", export.fd))
	if err != nil || !juicefsPathBeneathRoot(c, target) {
		return errors.New("JuiceFS cleanup target could not be resolved")
	}
	if _, err := juicefsCommand(ctx, c, "rmr", "--skip-trash", target); err != nil {
		return juicefsPostEffectUncertain("skip-trash cleanup", err)
	}
	absent, err := juicefsConfinedRelativeAbsent(c, parts)
	if err != nil || !absent {
		return juicefsPostEffectUncertain("skip-trash absence readback", errors.New("JuiceFS cleanup absence is not proven"))
	}
	return nil
}

// juicefsRemoveTreeAt removes an already-confined tree by descriptor.  It
// never follows a sandbox-created symlink: a symlink is removed as a leaf and
// every directory is opened with NO_SYMLINKS before its entries are visited.
// Returning an error is deliberately ambiguous/fail-closed; callers retain
// their control-plane quota and recovery record rather than claiming cleanup.
func juicefsRemoveTreeAt(parentFD int, name string) error {
	if name == "" || name == "." || name == ".." || strings.Contains(name, "/") {
		return errors.New("invalid confined cleanup entry")
	}
	fd, err := unix.Openat2(parentFD, name, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return errors.New("confined cleanup target is unavailable or unsafe")
	}
	f := os.NewFile(uintptr(fd), "juicefs-confined-cleanup")
	if f == nil {
		_ = unix.Close(fd)
		return errors.New("confined cleanup descriptor is unavailable")
	}
	entries, readErr := f.ReadDir(-1)
	if readErr != nil {
		_ = f.Close()
		return errors.New("confined cleanup directory cannot be read")
	}
	for _, entry := range entries {
		entryName := entry.Name()
		if entryName == "" || entryName == "." || entryName == ".." || strings.Contains(entryName, "/") {
			_ = f.Close()
			return errors.New("confined cleanup found an invalid entry")
		}
		child, childErr := unix.Openat2(fd, entryName, &unix.OpenHow{
			Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
			Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
		})
		if childErr == nil {
			_ = unix.Close(child)
			if err := juicefsRemoveTreeAt(fd, entryName); err != nil {
				_ = f.Close()
				return err
			}
			continue
		}
		// A non-directory (including a malicious symlink) is safely unlinked
		// relative to the pinned parent.  ELOOP is intentionally *not* opened.
		if err := unix.Unlinkat(fd, entryName, 0); err != nil {
			_ = f.Close()
			return errors.New("confined cleanup leaf cannot be removed")
		}
	}
	if err := f.Close(); err != nil {
		return errors.New("confined cleanup descriptor cannot be closed")
	}
	if err := unix.Unlinkat(parentFD, name, unix.AT_REMOVEDIR); err != nil {
		return errors.New("confined cleanup directory cannot be removed")
	}
	return nil
}

// juicefsPurgeGitWorkspace removes exactly one detached workspace's
// guest-visible tree and host-only Git directory with `rmr --skip-trash` over
// pinned descriptors. IDs come only from the control-plane request; no path is
// accepted. The parent project/bare refs remain, preserving branch/audit
// history and avoiding a surprise destructive project cleanup when one
// retained workspace is explicitly discarded.
func juicefsPurgeGitWorkspace(c juicefsConfig, orgID, volumeID, projectID, workspaceID string) error {
	if err := validateJuiceFSIDs(map[string]string{
		"organization_id": orgID, "volume_id": volumeID, "project_id": projectID, "workspace_id": workspaceID,
	}); err != nil {
		return err
	}
	if err := juicefsRmrSkipTrashRelative(c, []string{"orgs", orgID, "volumes", volumeID, "live", "workspaces", workspaceID}); err != nil {
		return err
	}
	if err := juicefsRmrSkipTrashRelative(c, []string{"system", "git", projectID + ".git", "workspaces", workspaceID + ".git"}); err != nil {
		return err
	}
	return nil
}

// juicefsGitProjectDeletePreflight verifies the root-only identity marker and
// proves that no hidden workspace gitdir remains before the whole canonical
// project repository is removed.  The CP is authoritative for workspace rows;
// this is deliberately a second descriptor-pinned fence so a stale row or a
// cross-org project-ID collision cannot turn a project delete into recursive
// removal of another tenant's hidden repository.
func juicefsGitProjectDeletePreflight(c juicefsConfig, orgID, projectID string) error {
	if err := validateJuiceFSIDs(map[string]string{"organization_id": orgID, "project_id": projectID}); err != nil {
		return err
	}
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return errors.New("JuiceFS mount root is unavailable")
	}
	defer unix.Close(rootFD)
	projectFD, err := unix.Openat2(rootFD, strings.Join([]string{"system", "git", projectID + ".git"}, "/"), &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return errors.New("canonical Git project is unavailable or unsafe")
	}
	defer unix.Close(projectFD)
	markerFD, err := unix.Openat2(projectFD, ".platinum-org", &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return errors.New("canonical Git project ownership marker is unavailable")
	}
	marker := os.NewFile(uintptr(markerFD), "juicefs-git-project-marker")
	if marker == nil {
		_ = unix.Close(markerFD)
		return errors.New("canonical Git project ownership marker is unavailable")
	}
	markerBytes, readErr := io.ReadAll(io.LimitReader(marker, 257))
	closeErr := marker.Close()
	if readErr != nil || closeErr != nil || len(markerBytes) > 256 || strings.TrimSpace(string(markerBytes)) != orgID {
		return errors.New("canonical Git project ownership marker conflicts")
	}
	workspacesFD, err := unix.Openat2(projectFD, "workspaces", &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil {
		return errors.New("canonical Git project workspace fence is unavailable")
	}
	workspaces := os.NewFile(uintptr(workspacesFD), "juicefs-git-project-workspaces")
	if workspaces == nil {
		_ = unix.Close(workspacesFD)
		return errors.New("canonical Git project workspace fence is unavailable")
	}
	entries, readErr := workspaces.ReadDir(1)
	closeErr = workspaces.Close()
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return errors.New("canonical Git project workspace fence cannot be read")
	}
	if closeErr != nil {
		return errors.New("canonical Git project workspace fence cannot be closed")
	}
	if len(entries) != 0 {
		return errors.New("canonical Git project still has hidden workspace metadata")
	}
	return nil
}

// juicefsCanonicalVolumeAbsent proves an exact stable-ID volume is gone
// without following a potentially malicious component. A missing path is the
// only successful result; EACCES, I/O and all other failures remain uncertain.
func juicefsCanonicalVolumeAbsent(c juicefsConfig, orgID, volumeID string) (bool, error) {
	if err := validateJuiceFSIDs(map[string]string{"organization_id": orgID, "volume_id": volumeID}); err != nil {
		return false, err
	}
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return false, errors.New("JuiceFS mount root is unavailable")
	}
	defer unix.Close(rootFD)
	fd, err := unix.Openat2(rootFD, strings.Join([]string{"orgs", orgID, "volumes", volumeID}, "/"), &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if errors.Is(err, unix.ENOENT) {
		return true, nil
	}
	if err != nil {
		return false, errors.New("JuiceFS volume absence cannot be proven")
	}
	_ = unix.Close(fd)
	return false, nil
}

// juicefsRWAttachmentMarkerDir holds one small root-only file per live
// read-write attachment. It is the only record of an attachment that every
// host can see: the in-memory attachment map and the per-host durable state
// directory are both local, so a delete dispatched to host B is otherwise
// blind to a writer held by host A. It is deliberately a sibling of the
// guest-visible `live` generation, so it is never exported to a sandbox and
// never counted against the volume's hard live quota.
const juicefsRWAttachmentMarkerDir = "attachments"

// juicefsRWAttachmentMarker is written before the export bind and removed only
// on finalize-detach. HostID is evidence for an operator and for the bounded
// self-reclaim below; it is never an authorization input.
type juicefsRWAttachmentMarker struct {
	HostID       string    `json:"hostId"`
	AttachmentID string    `json:"attachmentId"`
	SandboxID    string    `json:"sandboxId"`
	AttachEpoch  int64     `json:"attachEpoch"`
	WrittenAt    time.Time `json:"writtenAt"`
}

// juicefsOpenVolumeDir pins the exact canonical volume directory. Like every
// other confinement entry point it resolves each component in the kernel and
// never re-resolves a caller-visible pathname. A missing directory is returned
// as unix.ENOENT so callers can distinguish absence from uncertainty.
func juicefsOpenVolumeDir(c juicefsConfig, orgID, volumeID string) (int, error) {
	if err := validateJuiceFSIDs(map[string]string{"organization_id": orgID, "volume_id": volumeID}); err != nil {
		return -1, err
	}
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return -1, errors.New("JuiceFS mount root is unavailable")
	}
	defer unix.Close(rootFD)
	fd, err := unix.Openat2(rootFD, strings.Join([]string{"orgs", orgID, "volumes", volumeID}, "/"), &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return -1, err
	}
	return fd, nil
}

// juicefsOpenRWAttachmentMarkerDir pins the marker directory below an already
// pinned volume directory, optionally creating it.
func juicefsOpenRWAttachmentMarkerDir(volumeFD int, create bool) (int, error) {
	if create {
		if err := unix.Mkdirat(volumeFD, juicefsRWAttachmentMarkerDir, 0o700); err != nil && err != unix.EEXIST {
			return -1, errors.New("JuiceFS attachment fence directory cannot be created")
		}
	}
	return unix.Openat2(volumeFD, juicefsRWAttachmentMarkerDir, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
}

// juicefsWriteRWAttachmentMarker publishes the cross-host writer fence. It is
// a no-op for a read-only attachment: a reader never blocks a delete.
func juicefsWriteRWAttachmentMarker(c juicefsConfig, hostID string, meta juicefsAttachmentMeta) error {
	if meta.Mode != "rw" {
		return nil
	}
	if err := validateJuiceFSIDs(map[string]string{"attachment_id": meta.AttachmentID}); err != nil {
		return err
	}
	volumeFD, err := juicefsOpenVolumeDir(c, meta.OrganizationID, meta.VolumeID)
	if err != nil {
		return errors.New("JuiceFS volume directory is unavailable for the attachment fence")
	}
	defer unix.Close(volumeFD)
	dirFD, err := juicefsOpenRWAttachmentMarkerDir(volumeFD, true)
	if err != nil {
		return errors.New("JuiceFS attachment fence directory is unavailable or unsafe")
	}
	defer unix.Close(dirFD)
	payload, err := json.Marshal(juicefsRWAttachmentMarker{
		HostID: hostID, AttachmentID: meta.AttachmentID, SandboxID: meta.SandboxID,
		AttachEpoch: meta.AttachEpoch, WrittenAt: time.Now().UTC(),
	})
	if err != nil {
		return errors.New("JuiceFS attachment fence payload cannot be encoded")
	}
	fd, err := unix.Openat2(dirFD, meta.AttachmentID, &unix.OpenHow{
		Flags:   unix.O_WRONLY | unix.O_CREAT | unix.O_TRUNC | unix.O_CLOEXEC | unix.O_NOFOLLOW,
		Mode:    0o600,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return errors.New("JuiceFS attachment fence cannot be published")
	}
	if n, err := unix.Write(fd, payload); err != nil || n != len(payload) {
		_ = unix.Close(fd)
		return errors.New("JuiceFS attachment fence write failed")
	}
	// The fence has to survive the crash that leaves the writer live, so it is
	// durable before the export bind is created.
	if err := unix.Fsync(fd); err != nil {
		_ = unix.Close(fd)
		return errors.New("JuiceFS attachment fence fsync failed")
	}
	if err := unix.Close(fd); err != nil {
		return errors.New("JuiceFS attachment fence cannot be closed")
	}
	if err := unix.Fsync(dirFD); err != nil {
		return errors.New("JuiceFS attachment fence directory fsync failed")
	}
	if err := unix.Fsync(volumeFD); err != nil {
		return errors.New("JuiceFS attachment fence parent fsync failed")
	}
	return nil
}

// juicefsRemoveRWAttachmentMarker retracts the fence. A volume or marker
// directory that no longer exists is success: there is nothing left to fence.
func juicefsRemoveRWAttachmentMarker(c juicefsConfig, orgID, volumeID, attachmentID string) error {
	if err := validateJuiceFSIDs(map[string]string{"attachment_id": attachmentID}); err != nil {
		return err
	}
	volumeFD, err := juicefsOpenVolumeDir(c, orgID, volumeID)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil {
		return errors.New("JuiceFS volume directory is unavailable for the attachment fence")
	}
	defer unix.Close(volumeFD)
	dirFD, err := juicefsOpenRWAttachmentMarkerDir(volumeFD, false)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil {
		return errors.New("JuiceFS attachment fence directory is unavailable or unsafe")
	}
	defer unix.Close(dirFD)
	if err := unix.Unlinkat(dirFD, attachmentID, 0); err != nil && !errors.Is(err, unix.ENOENT) {
		return errors.New("JuiceFS attachment fence cannot be retracted")
	}
	if err := unix.Fsync(dirFD); err != nil {
		return errors.New("JuiceFS attachment fence retraction fsync failed")
	}
	return nil
}

// juicefsVolumeHasRWAttachmentMarker is the cross-host deletion fence. Any
// marker at all refuses the delete, and any unreadable or unsafe entry is
// uncertainty rather than an absence proof.
//
// selfReclaimable bounds the one leak this fence can otherwise create. A host
// that dies between publishing a marker and completing its detach would fence
// the volume forever. The caller passes true only once it has proven that this
// host holds neither an in-memory nor a durable attachment for the volume.
// That is necessary but not sufficient after older crash windows: each exact
// marker must additionally prove every transport absent under its attachment
// lock before its fence is retracted. Foreign markers are never reclaimed.
func juicefsVolumeHasRWAttachmentMarker(c juicefsConfig, orgID, volumeID, selfHostID string, selfReclaimable bool) (bool, error) {
	volumeFD, err := juicefsOpenVolumeDir(c, orgID, volumeID)
	if errors.Is(err, unix.ENOENT) {
		return false, nil
	}
	if err != nil {
		return false, errors.New("JuiceFS attachment deletion fence cannot be read")
	}
	defer unix.Close(volumeFD)
	dirFD, err := juicefsOpenRWAttachmentMarkerDir(volumeFD, false)
	if errors.Is(err, unix.ENOENT) {
		return false, nil
	}
	if err != nil {
		return false, errors.New("JuiceFS attachment deletion fence cannot be read")
	}
	dir := os.NewFile(uintptr(dirFD), "juicefs-attachment-fence")
	if dir == nil {
		_ = unix.Close(dirFD)
		return false, errors.New("JuiceFS attachment deletion fence is unavailable")
	}
	names, readErr := dir.Readdirnames(-1)
	closeErr := dir.Close()
	if (readErr != nil && !errors.Is(readErr, io.EOF)) || closeErr != nil {
		return false, errors.New("JuiceFS attachment deletion fence cannot be read")
	}
	if len(names) == 0 {
		return false, nil
	}
	if !selfReclaimable || selfHostID == "" {
		return true, nil
	}
	// Re-pin the directory: the descriptor above was consumed by the read.
	reclaimFD, err := juicefsOpenRWAttachmentMarkerDir(volumeFD, false)
	if errors.Is(err, unix.ENOENT) {
		return false, nil
	}
	if err != nil {
		return false, errors.New("JuiceFS attachment deletion fence cannot be read")
	}
	defer unix.Close(reclaimFD)
	for _, name := range names {
		if validateSharedID("attachment_id", name) != nil {
			return false, errors.New("JuiceFS attachment deletion fence has an unsafe identity")
		}
		unlock := juicefsAttachmentLock(name)
		owned, err := juicefsRWAttachmentMarkerOwnedBy(reclaimFD, name, selfHostID)
		if err != nil {
			unlock()
			return false, err
		}
		if !owned {
			unlock()
			return true, nil
		}
		if err := unix.Unlinkat(reclaimFD, name, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			unlock()
			return false, errors.New("JuiceFS stale attachment fence cannot be retracted")
		}
		if err := unix.Fsync(reclaimFD); err != nil {
			unlock()
			return false, errors.New("JuiceFS stale attachment fence retraction was not durable")
		}
		unlock()
	}
	return false, nil
}

// juicefsRWAttachmentMarkerOwnedBy reads one marker from a pinned descriptor
// under its attachment lock. Host identity is not absence proof: retained
// scopes/devices/exports must be gone even when legacy JSON was already lost.
func juicefsRWAttachmentMarkerOwnedBy(dirFD int, name, selfHostID string) (bool, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\x00") {
		return false, errors.New("JuiceFS attachment deletion fence has an unsafe entry")
	}
	fd, err := unix.Openat2(dirFD, name, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if errors.Is(err, unix.ENOENT) {
		return true, nil
	}
	if err != nil {
		return false, errors.New("JuiceFS attachment deletion fence entry cannot be read")
	}
	f := os.NewFile(uintptr(fd), "juicefs-attachment-fence-entry")
	if f == nil {
		_ = unix.Close(fd)
		return false, errors.New("JuiceFS attachment deletion fence entry is unavailable")
	}
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(int(f.Fd()), &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
		return false, errors.New("JuiceFS attachment deletion fence entry is unsafe")
	}
	raw, err := io.ReadAll(io.LimitReader(f, 4097))
	if err != nil || len(raw) > 4096 {
		return false, errors.New("JuiceFS attachment deletion fence entry cannot be read")
	}
	var marker juicefsRWAttachmentMarker
	if err := json.Unmarshal(raw, &marker); err != nil || marker.HostID == "" {
		return false, nil
	}
	if marker.HostID != selfHostID {
		return false, nil
	}
	if marker.AttachmentID != name || marker.AttachEpoch < 1 || validateSharedID("attachment_id", marker.AttachmentID) != nil || validateSharedID("sandbox_id", marker.SandboxID) != nil {
		return false, errors.New("JuiceFS stale attachment fence identity is incomplete")
	}
	if err := juicefsProveRWMarkerTransportAbsent(marker); err != nil {
		return false, err
	}
	return true, nil
}

// juicefsVolumeHasWorkspaceMarker is a final host-side deletion fence. Its
// authority is the shared hidden Git registry, never `live/workspaces`: the
// latter is exported to a guest and is therefore data, not lifecycle state.
// Projects are first scoped by their root-owned .platinum-org marker, so an
// unrelated/corrupt project cannot wedge another organization's volume delete.
// A legacy workspace in a matching project without a registry is explicit
// uncertainty until CP supplies its exact tuple and a host adopts it.
func juicefsVolumeHasWorkspaceMarker(c juicefsConfig, orgID, volumeID string) (bool, error) {
	if err := validateJuiceFSIDs(map[string]string{"organization_id": orgID, "volume_id": volumeID}); err != nil {
		return false, err
	}
	rootFD, err := unix.Open(c.MountRoot, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return false, errors.New("JuiceFS mount root is unavailable")
	}
	defer unix.Close(rootFD)
	gitFD, err := unix.Openat2(rootFD, strings.Join([]string{"system", "git"}, "/"), &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS,
	})
	if errors.Is(err, unix.ENOENT) {
		return false, nil
	}
	if err != nil {
		return false, errors.New("JuiceFS hidden Git registry cannot be read")
	}
	f := os.NewFile(uintptr(gitFD), "juicefs-hidden-git-root")
	if f == nil {
		_ = unix.Close(gitFD)
		return false, errors.New("JuiceFS hidden Git registry is unavailable")
	}
	defer f.Close()
	projects, err := f.ReadDir(-1)
	if err != nil {
		return false, errors.New("JuiceFS hidden Git registry cannot be enumerated")
	}
	for _, projectEntry := range projects {
		if !projectEntry.IsDir() || !strings.HasSuffix(projectEntry.Name(), ".git") {
			continue
		}
		projectID := strings.TrimSuffix(projectEntry.Name(), ".git")
		if validateSharedID("project_id", projectID) != nil {
			continue
		}
		projectFD, err := unix.Openat2(gitFD, projectEntry.Name(), &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS})
		if err != nil {
			return false, errors.New("JuiceFS hidden Git project is unsafe")
		}
		markerFD, markerErr := unix.Openat2(projectFD, ".platinum-org", &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS})
		if markerErr != nil {
			_ = unix.Close(projectFD)
			continue // no root-owned organization binding: not this org's authority
		}
		marker := os.NewFile(uintptr(markerFD), "juicefs-git-project-org")
		if marker == nil {
			_ = unix.Close(projectFD)
			return false, errors.New("JuiceFS hidden Git project marker is unavailable")
		}
		markerInfo, statErr := marker.Stat()
		if statErr != nil || !markerInfo.Mode().IsRegular() {
			_ = marker.Close()
			_ = unix.Close(projectFD)
			continue // an invalid org marker cannot bind this project to the target org
		}
		markerBytes, readErr := io.ReadAll(io.LimitReader(marker, 257))
		closeErr := marker.Close()
		if readErr != nil || closeErr != nil || len(markerBytes) > 256 || strings.TrimSpace(string(markerBytes)) != orgID {
			_ = unix.Close(projectFD)
			continue // malformed/other-org project cannot fence this organization
		}
		workspacesFD, workspaceErr := unix.Openat2(projectFD, "workspaces", &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS})
		_ = unix.Close(projectFD)
		if errors.Is(workspaceErr, unix.ENOENT) {
			continue
		}
		if workspaceErr != nil {
			return false, errors.New("JuiceFS hidden Git workspace registry is unsafe")
		}
		workspaces := os.NewFile(uintptr(workspacesFD), "juicefs-git-workspace-registry")
		if workspaces == nil {
			_ = unix.Close(workspacesFD)
			return false, errors.New("JuiceFS hidden Git workspace registry is unavailable")
		}
		entries, readErr := workspaces.ReadDir(-1)
		if readErr != nil {
			_ = workspaces.Close()
			return false, errors.New("JuiceFS hidden Git workspace registry cannot be enumerated")
		}
		for _, entry := range entries {
			if !entry.IsDir() || !strings.HasSuffix(entry.Name(), ".git") {
				_ = workspaces.Close()
				return false, errors.New("JuiceFS hidden Git workspace registry has an unsafe entry")
			}
			workspaceID := strings.TrimSuffix(entry.Name(), ".git")
			if validateSharedID("workspace_id", workspaceID) != nil {
				_ = workspaces.Close()
				return false, errors.New("JuiceFS hidden Git workspace registry has an invalid workspace")
			}
			workspaceFD, err := unix.Openat2(workspacesFD, entry.Name(), &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS})
			if err != nil {
				_ = workspaces.Close()
				return false, errors.New("JuiceFS hidden Git workspace is unsafe")
			}
			registryFD, registryErr := unix.Openat2(workspaceFD, juicefsGitWorkspaceRegistryName, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS})
			_ = unix.Close(workspaceFD)
			if errors.Is(registryErr, unix.ENOENT) {
				_ = workspaces.Close()
				return false, errors.New("JuiceFS legacy workspace requires exact CP adoption before volume deletion")
			}
			if registryErr != nil {
				_ = workspaces.Close()
				return false, errors.New("JuiceFS hidden Git workspace registry is unsafe")
			}
			registryFile := os.NewFile(uintptr(registryFD), "juicefs-git-workspace-registry-entry")
			if registryFile == nil {
				_ = unix.Close(registryFD)
				_ = workspaces.Close()
				return false, errors.New("JuiceFS hidden Git workspace registry is unavailable")
			}
			registryInfo, statErr := registryFile.Stat()
			if statErr != nil || !registryInfo.Mode().IsRegular() {
				_ = registryFile.Close()
				_ = workspaces.Close()
				return false, errors.New("JuiceFS hidden Git workspace registry is unsafe")
			}
			registryBytes, readErr := io.ReadAll(io.LimitReader(registryFile, 4097))
			closeErr = registryFile.Close()
			if readErr != nil || closeErr != nil || len(registryBytes) > 4096 {
				_ = workspaces.Close()
				return false, errors.New("JuiceFS hidden Git workspace registry cannot be read")
			}
			var registry juicefsGitWorkspaceRegistry
			if json.Unmarshal(registryBytes, &registry) != nil || !registry.valid() || registry.ProjectID != projectID || registry.WorkspaceID != workspaceID || registry.OrganizationID != orgID {
				_ = workspaces.Close()
				return false, errors.New("JuiceFS hidden Git workspace registry conflicts with project identity")
			}
			if registry.VolumeID == volumeID {
				_ = workspaces.Close()
				return true, nil
			}
		}
		if err := workspaces.Close(); err != nil {
			return false, errors.New("JuiceFS hidden Git workspace registry cannot be closed")
		}
	}
	return false, nil
}

func bindJuiceFSConfinedExport(source *juicefsConfinedExport, target string, readOnly bool) error {
	leaveAdmission, err := juicefsClosureAdmissionBegin()
	if err != nil {
		return err
	}
	defer leaveAdmission()
	if source == nil || source.fd < 0 {
		return errors.New("JuiceFS attachment source descriptor is unavailable")
	}
	// Mount resolves /proc/self/fd in this process. The descriptor has already
	// pinned the exact inode, so a concurrent rename/symlink swap cannot alter
	// what is exported. This is deliberately not an exec("mount", path): an
	// external process would re-resolve a caller-visible pathname.
	fdPath := "/proc/self/fd/" + strconv.Itoa(source.fd)
	if err := unix.Mount(fdPath, target, "", unix.MS_BIND, ""); err != nil {
		return fmt.Errorf("create JuiceFS attachment bind export: %w", err)
	}
	if readOnly {
		flags := uintptr(unix.MS_BIND | unix.MS_REMOUNT | unix.MS_RDONLY | unix.MS_NOSUID | unix.MS_NODEV | unix.MS_NOEXEC)
		if err := unix.Mount("", target, "", flags, ""); err != nil {
			_ = unix.Unmount(target, 0)
			return fmt.Errorf("make JuiceFS attachment read-only: %w", err)
		}
	}
	return nil
}

func unmountJuiceFSExport(target string) error {
	if err := unix.Unmount(target, 0); err != nil {
		return fmt.Errorf("JuiceFS export unmount failed: %w", err)
	}
	return nil
}

// remountJuiceFSExportReadOnly changes only an already-pinned bind export.
// It never resolves a guest-derived source path and deliberately leaves the
// virtio-fs device and its guest mount in place.  That is the checkpoint
// barrier: after guest fsfreeze, the host bind becomes a second write fence
// before a clone begins.
func remountJuiceFSExportReadOnly(target string, readOnly bool) error {
	flags := uintptr(unix.MS_BIND | unix.MS_REMOUNT | unix.MS_NOSUID | unix.MS_NODEV | unix.MS_NOEXEC)
	if readOnly {
		flags |= unix.MS_RDONLY
	}
	if err := unix.Mount("", target, "", flags, ""); err != nil {
		return fmt.Errorf("remount JuiceFS attachment export: %w", err)
	}
	actual, err := juicefsExportReadOnly(target)
	if err != nil {
		return err
	}
	if actual != readOnly {
		return errors.New("JuiceFS attachment export remount mode cannot be verified")
	}
	return nil
}

func juicefsExportReadOnly(target string) (bool, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(target, &st); err != nil {
		return false, fmt.Errorf("inspect JuiceFS attachment export remount: %w", err)
	}
	return st.Flags&unix.ST_RDONLY != 0, nil
}
