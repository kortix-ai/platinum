package buildsafe

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func ResolveFile(root, candidate string) (string, error) {
	return resolve(root, candidate, false)
}

func ResolveDirectory(root, candidate string) (string, error) {
	return resolve(root, candidate, true)
}

// ResolveOptionalFile performs the same containment checks as ResolveFile but
// reports a missing leaf without treating it as an error. Its parent must exist;
// that prevents a missing path from hiding a symlink escape in an ancestor.
func ResolveOptionalFile(root, candidate string) (string, bool, error) {
	if candidate == "" || strings.ContainsRune(candidate, '\x00') || filepath.IsAbs(candidate) {
		return "", false, errors.New("build path must be a non-empty relative path")
	}
	clean := filepath.Clean(candidate)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", false, fmt.Errorf("build path %q escapes its root", candidate)
	}
	parentCandidate := filepath.Dir(clean)
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", false, fmt.Errorf("resolve build root: %w", err)
	}
	realParent := realRoot
	if parentCandidate != "." {
		realParent, err = ResolveDirectory(realRoot, parentCandidate)
		if err != nil {
			return "", false, err
		}
	}
	full := filepath.Join(realParent, filepath.Base(clean))
	if _, err := os.Lstat(full); os.IsNotExist(err) {
		return full, false, nil
	} else if err != nil {
		return "", false, fmt.Errorf("inspect build path %q: %w", candidate, err)
	}
	resolved, err := ResolveFile(realRoot, clean)
	if err != nil {
		return "", false, err
	}
	return resolved, true, nil
}

func resolve(root, candidate string, wantDirectory bool) (string, error) {
	if candidate == "" || strings.ContainsRune(candidate, '\x00') || filepath.IsAbs(candidate) {
		return "", errors.New("build path must be a non-empty relative path")
	}
	clean := filepath.Clean(candidate)
	if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("build path %q escapes its root", candidate)
	}
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", fmt.Errorf("resolve build root: %w", err)
	}
	realRoot, err = filepath.Abs(realRoot)
	if err != nil {
		return "", fmt.Errorf("resolve build root: %w", err)
	}
	realCandidate, err := filepath.EvalSymlinks(filepath.Join(realRoot, clean))
	if err != nil {
		return "", fmt.Errorf("resolve build path %q: %w", candidate, err)
	}
	realCandidate, err = filepath.Abs(realCandidate)
	if err != nil {
		return "", fmt.Errorf("resolve build path %q: %w", candidate, err)
	}
	rel, err := filepath.Rel(realRoot, realCandidate)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("build path %q resolves outside its root", candidate)
	}
	info, err := os.Stat(realCandidate)
	if err != nil {
		return "", fmt.Errorf("inspect build path %q: %w", candidate, err)
	}
	if wantDirectory && !info.IsDir() {
		return "", fmt.Errorf("build path %q is not a directory", candidate)
	}
	if !wantDirectory && !info.Mode().IsRegular() {
		return "", fmt.Errorf("build path %q is not a regular file", candidate)
	}
	return realCandidate, nil
}
