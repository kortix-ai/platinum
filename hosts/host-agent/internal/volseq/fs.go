package volseq

import "errors"

// Meta is what a file or folder the applier makes gets: the writer's mode,
// owner and mtime.
type Meta struct {
	Mode    uint32
	UID     uint32
	GID     uint32
	MtimeNs int64
}

// FS is the replica's host filesystem as the stream reads and writes it.
// Every path is relative to the replica's root ("a/b", no leading slash).
type FS interface {
	// Lstat: Exists false (and no error) when nothing is at p, or one of its
	// folders is not a folder.
	Lstat(p string) (Stat, error)
	// ReadFile reads a regular file of at most max bytes in full, and fails
	// with ErrChanged when it changed while it was read.
	ReadFile(p string, max int64) ([]byte, Stat, error)
	Children(p string) ([]string, error)
	// WriteTemp writes data to a fresh temp file beside p (a name commits,
	// merges and syncs ignore), with m's owner, mode and mtime, synced.
	WriteTemp(p string, data []byte, m Meta) (tmp string, st Stat, err error)
	// RenameOver renames tmp over p if p is still exactly expect (nothing
	// there, for an expect that does not exist); otherwise it removes tmp
	// and reports false.
	RenameOver(tmp, p string, expect Stat) (bool, error)
	RemoveTemp(tmp string)
	// Unlink removes the file at p if it is still exactly expect.
	Unlink(p string, expect Stat) (bool, error)
	// Mkdir makes the folder p (its parent must exist); false if p exists.
	Mkdir(p string, m Meta) (bool, Stat, error)
	// Rmdir removes the empty folder p if it is still expect's.
	Rmdir(p string, expect Stat) (bool, error)
}

// ErrChanged: a file changed while it was read.
var ErrChanged = errors.New("volseq: file changed while it was read")
