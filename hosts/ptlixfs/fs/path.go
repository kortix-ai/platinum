package fs

import (
	"errors"
	"strings"
)

// Path mapping: POSIX path (as the kernel sees it, relative to the mountpoint)
// <-> lix_file absolute path (the `path` column of the lix_file row).
//
// The mapping is deliberately near-identity — a POSIX path "/a/b.txt" is the
// lix_file path "/a/b.txt" — but it is NOT a no-op, because Lix accepts any
// string in that column while POSIX and FUSE do not. Everything below is the
// validation that keeps the two in agreement.
//
// Directories are addressed on the wire WITHOUT a trailing slash, matching the
// protocol's mkdir/list examples; the root directory is the single byte "/".

const (
	// MetaDir is the reserved sidecar directory. It is hidden from readdir and
	// refused for every namespace operation, so a guest cannot corrupt its own
	// mode bits by writing the file directly.
	MetaDir = "/.ptlixfs"
	// MetaPath is the sidecar object holding everything Lix does not model.
	MetaPath = MetaDir + "/meta.json"

	maxNameLen = 255
	maxPathLen = 4096
)

var (
	// ErrBadPath is returned for a path POSIX itself would not accept.
	ErrBadPath = errors.New("ptlixfs: invalid path")
	// ErrReserved is returned for anything under MetaDir.
	ErrReserved = errors.New("ptlixfs: reserved path")
)

// ValidName checks a single directory entry name.
func ValidName(name string) error {
	switch {
	case name == "":
		return ErrBadPath
	case name == "." || name == "..":
		return ErrBadPath
	case len(name) > maxNameLen:
		return ErrBadPath
	case strings.ContainsRune(name, '/'):
		return ErrBadPath
	case strings.ContainsRune(name, 0):
		return ErrBadPath
	}
	return nil
}

// CleanPath validates and normalises an absolute POSIX path.
//
// It does NOT resolve "." or ".." — the kernel has already done that before a
// FUSE request reaches us, so their presence means something upstream is wrong
// and we refuse rather than guess.
func CleanPath(p string) (string, error) {
	if p == "" || p[0] != '/' {
		return "", ErrBadPath
	}
	if len(p) > maxPathLen {
		return "", ErrBadPath
	}
	if strings.ContainsRune(p, 0) {
		return "", ErrBadPath
	}
	if p == "/" {
		return "/", nil
	}
	p = strings.TrimRight(p, "/")
	if p == "" {
		return "/", nil
	}
	for _, seg := range strings.Split(p[1:], "/") {
		if err := ValidName(seg); err != nil {
			return "", err
		}
	}
	return p, nil
}

// Join appends a child name to a directory path and validates the result.
func Join(dir, name string) (string, error) {
	if err := ValidName(name); err != nil {
		return "", err
	}
	d, err := CleanPath(dir)
	if err != nil {
		return "", err
	}
	if d == "/" {
		return CleanPath("/" + name)
	}
	return CleanPath(d + "/" + name)
}

// Parent returns the directory containing p. Parent("/") is "/".
func Parent(p string) string {
	c, err := CleanPath(p)
	if err != nil || c == "/" {
		return "/"
	}
	i := strings.LastIndexByte(c, '/')
	if i <= 0 {
		return "/"
	}
	return c[:i]
}

// Base returns the final component of p. Base("/") is "/".
func Base(p string) string {
	c, err := CleanPath(p)
	if err != nil {
		return ""
	}
	if c == "/" {
		return "/"
	}
	return c[strings.LastIndexByte(c, '/')+1:]
}

// IsReserved reports whether p is the sidecar directory or lives inside it.
func IsReserved(p string) bool {
	c, err := CleanPath(p)
	if err != nil {
		return false
	}
	return c == MetaDir || strings.HasPrefix(c, MetaDir+"/")
}

// ToLixFile maps a POSIX file path to the lix_file `path` value.
// The root directory is not a file and is refused.
func ToLixFile(p string) (string, error) {
	c, err := CleanPath(p)
	if err != nil {
		return "", err
	}
	if c == "/" {
		return "", ErrBadPath
	}
	return c, nil
}

// ToLixDir maps a POSIX directory path to the wire representation used by
// mkdir/list/delete. A trailing slash is normalised away; the root stays "/".
func ToLixDir(p string) (string, error) {
	return CleanPath(p)
}

// FromLix maps a lix_file path back to a POSIX path. It tolerates a trailing
// slash (some Lix writers mark directories that way) and a missing leading
// slash (a relative row), both of which we normalise rather than reject, since
// these rows may have been written by a component other than ptlixfs.
func FromLix(p string) (string, error) {
	if p == "" {
		return "", ErrBadPath
	}
	if p[0] != '/' {
		p = "/" + p
	}
	return CleanPath(p)
}

// HasPrefixDir reports whether child is p itself or lies beneath it. It is
// component-aware: HasPrefixDir("/ab", "/abc") is false.
func HasPrefixDir(p, child string) bool {
	if p == child {
		return true
	}
	if p == "/" {
		return strings.HasPrefix(child, "/")
	}
	return strings.HasPrefix(child, p+"/")
}
