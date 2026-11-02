package main

// Tenant-supplied paths inside a build context (LM1, security review 2026-10-22).
//
// The `dockerfile` field of template.build_from_context / build_from_git, and
// the git build's `subdir`, are tenant input joined onto a host directory. Only
// `subdir` had a guard, and only a lexical one. A `dockerfile` of
// "../../x" (or a context/repo that ships `Dockerfile` as a SYMLINK to a host
// path) made `podman build -f`, running as root, open a host file outside the
// context. Reproduced on a Dev host: podman parsed a root-only 0600 file outside
// the context ("no FROM statement found"), and a missing path answered "stat
// …: no such file or directory" instead, a host-file existence oracle in
// build_logs. expandHeredocs also reads, and may rewrite in place, that same
// path. The API now refuses such values with a 400 (apps/api/src/buildPaths.ts);
// this is the host-side half, which also covers the symlink form the API
// cannot see.

import (
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"
)

// resolveBuildPath joins the tenant-supplied rel onto root and refuses any
// result outside root: an absolute path, a `..` escape, or a path that only
// escapes through a symlink. It returns the joined path with every existing
// component resolved, so the caller (and podman) use exactly the file that
// was checked.
//
// A path that does not exist yet is not an error here: the git build stats
// the Dockerfile and falls back to nixpacks when it is missing. Its deepest
// EXISTING ancestor is still resolved and must be inside root, so a missing
// leaf behind an escaping symlinked directory is refused too.
func resolveBuildPath(root, rel, label string) (string, error) {
	if strings.ContainsRune(rel, 0) {
		return "", fmt.Errorf("%s %q contains a NUL byte", label, rel)
	}
	if filepath.IsAbs(rel) {
		return "", fmt.Errorf("%s %q must be relative to the build context", label, rel)
	}
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", fmt.Errorf("%s: resolve build root: %w", label, err)
	}
	joined := filepath.Join(realRoot, rel)
	if !withinDir(realRoot, joined) {
		return "", fmt.Errorf("%s %q escapes the build context", label, rel)
	}
	// Resolve the deepest existing prefix; re-append whatever does not exist.
	existing, rest := joined, ""
	for {
		real, err := filepath.EvalSymlinks(existing)
		if err == nil {
			resolved := filepath.Join(real, rest)
			if !withinDir(realRoot, resolved) {
				return "", fmt.Errorf("%s %q resolves outside the build context (symlink)", label, rel)
			}
			return resolved, nil
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return "", fmt.Errorf("%s %q: %w", label, rel, err)
		}
		parent := filepath.Dir(existing)
		if parent == existing || !withinDir(realRoot, parent) {
			// Cannot happen for a path under an existing realRoot, but never
			// walk above it.
			return "", fmt.Errorf("%s %q escapes the build context", label, rel)
		}
		rest = filepath.Join(filepath.Base(existing), rest)
		existing = parent
	}
}

// withinDir reports whether p is dir or below it. Both must be clean absolute
// paths.
func withinDir(dir, p string) bool {
	r, err := filepath.Rel(dir, p)
	if err != nil {
		return false
	}
	return r == "." || (r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)))
}
