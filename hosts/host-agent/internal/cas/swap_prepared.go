package cas

import (
	"bytes"
	"fmt"
	"os"
)

// SwapPrepared replaces the materialized file at rootfsPath with an edited copy
// of itself, without racing a (re)materialize of the same path.
//
// copyTo copies rootfsPath to the destination it is given (a reflink, so it is
// O(1) and shares every block); prepare edits that copy. The copy then replaces
// rootfsPath by rename, but only if, at that instant:
//
//   - no materialize of rootfsPath is in flight. materializeFrom registers its
//     job under m.mu, and m.mu is held across this check and the rename, so a
//     materialize either finished before the check or starts after the swap
//     and re-evaluates the file it finds;
//   - rootfsPath is still the very file that was copied (same inode, size and
//     mtime) with the same manifest sidecars. Anything else means a newer
//     generation was published, or the file was evicted, while the copy was
//     being prepared, and the copy is of something superseded.
//
// Otherwise the copy is discarded and false is returned with a nil error: a
// lost race is not a failure, the next caller simply finds the newer file.
// Readers that opened the old file keep it; the next open gets the prepared
// one. The temp file never outlives the call.
//
// The edit must leave the file byte-for-byte equivalent for every reader that
// trusts the manifest sidecars — same size, same content as far as the
// consumer is concerned (the host-agent uses this to give a template's
// filesystem the journal every clone of it would otherwise write for itself).
func (m *Materializer) SwapPrepared(rootfsPath string, copyTo func(dst string) error, prepare func(tmp string) error) (bool, error) {
	tmp := rootfsPath + ".prepared.tmp"
	_ = os.Remove(tmp) // a crash mid-prepare leaves one behind
	before, err := os.Stat(rootfsPath)
	if err != nil {
		return false, err
	}
	sidecarsBefore := readSidecars(rootfsPath)
	if err := copyTo(tmp); err != nil {
		_ = os.Remove(tmp)
		return false, fmt.Errorf("copy %s: %w", rootfsPath, err)
	}
	if err := prepare(tmp); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	prepared, err := os.Stat(tmp)
	if err != nil || prepared.Size() != before.Size() {
		_ = os.Remove(tmp)
		if err == nil {
			err = fmt.Errorf("prepared copy is %d bytes, the original %d", prepared.Size(), before.Size())
		}
		return false, err
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.inflight[rootfsPath] != nil {
		_ = os.Remove(tmp)
		return false, nil
	}
	after, err := os.Stat(rootfsPath)
	if err != nil || !os.SameFile(before, after) || after.Size() != before.Size() ||
		!after.ModTime().Equal(before.ModTime()) || !bytes.Equal(sidecarsBefore, readSidecars(rootfsPath)) {
		_ = os.Remove(tmp)
		return false, nil
	}
	if err := os.Rename(tmp, rootfsPath); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	return true, nil
}

// readSidecars is the manifest identity materializeFrom trusts for rootfsPath:
// the ETag sidecar and the pinned-manifest sidecar, in that order.
func readSidecars(rootfsPath string) []byte {
	etag, _ := os.ReadFile(rootfsPath + ".manifest-etag")
	sha, _ := os.ReadFile(rootfsPath + ".manifest-sha256")
	return append(append(etag, 0), sha...)
}
