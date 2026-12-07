package cas

import (
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
)

// EvictDir removes a template cache only between materializations. The existing
// publication mutex fences both registered writers and writers about to enter.
// A busy directory is left for a later heartbeat/command, not waited on: the
// heartbeat must keep reporting health while a multi-GB materialize runs.
func (m *Materializer) EvictDir(dir, trash string) (bool, error) {
	dir = filepath.Clean(dir)
	m.mu.Lock()
	defer m.mu.Unlock()

	for path := range m.inflight {
		rel, err := filepath.Rel(dir, path)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel) {
			return false, nil
		}
	}
	// The host's existing trash worker owns recursive unlink and crash recovery.
	// Keep tombstones outside templates/: presence scans must not advertise them.
	if err := os.MkdirAll(trash, 0o700); err != nil {
		return false, err
	}
	tomb := filepath.Join(trash, "tpl_"+rand.Text())
	if err := os.Rename(dir, tomb); err != nil {
		if os.IsNotExist(err) {
			return true, nil
		}
		return false, err
	}
	return true, nil
}
