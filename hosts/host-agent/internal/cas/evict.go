package cas

import (
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// rename is os.Rename; tests replace it to make the trash another filesystem.
var rename = os.Rename

// EvictDir removes a template cache only between materializations. The existing
// publication mutex fences both registered writers and writers about to enter.
// A busy directory is left for a later heartbeat/command, not waited on: the
// heartbeat must keep reporting health while a multi-GB materialize runs.
func (m *Materializer) EvictDir(dir, trash string) (bool, error) {
	dir = filepath.Clean(dir)
	m.mu.Lock()
	for path := range m.inflight {
		rel, err := filepath.Rel(dir, path)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel) {
			m.mu.Unlock()
			return false, nil
		}
	}
	aside, err := detachDir(dir, trash)
	m.mu.Unlock()
	if err != nil || aside == "" {
		return err == nil, err
	}
	// The trash is on another filesystem: the directory was moved beside itself
	// instead, out of every writer's path, and is unlinked here, outside the lock.
	return true, os.RemoveAll(aside)
}

// detachDir moves dir out of its path under the publication mutex. Into trash,
// whose worker owns recursive unlink and crash recovery (tombstones stay outside
// templates/, so presence scans never advertise them); when trash is on another
// filesystem, to a hidden sibling, returned for the caller to unlink. A missing
// dir is already detached.
func detachDir(dir, trash string) (aside string, err error) {
	if err := os.MkdirAll(trash, 0o700); err != nil {
		return "", err
	}
	err = rename(dir, filepath.Join(trash, "tpl_"+rand.Text()))
	if err == nil || os.IsNotExist(err) {
		return "", nil
	}
	if !errors.Is(err, syscall.EXDEV) {
		return "", err
	}
	aside = filepath.Join(filepath.Dir(dir), "."+filepath.Base(dir)+".evicted-"+rand.Text())
	if err := rename(dir, aside); err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	return aside, nil
}
