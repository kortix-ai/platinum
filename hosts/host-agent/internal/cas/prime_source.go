package cas

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
)

// replaceable in deterministic fault/cancellation tests, like primeLocal.
var cloneSourceForCache = cloneSourceRange

// primeSourceRange returns true when the cache is populated or deliberately
// refused. False requests the unchanged byte-copy primer. The source descriptor
// belongs to ChunkAndUpload and cannot close until all primers join. A source
// may have changed since its ReadAt: verify the private clone, never the live
// source, before publishing under the uploaded digest. Subsequent source writes
// are isolated by filesystem CoW. No fsync or durability contract is added.
func primeSourceRange(sha string, data []byte, src *os.File, offset int64) bool {
	if len(sha) != 64 || len(data) == 0 || offset < 0 {
		return false
	}
	dst := LocalChunkPath(sha)
	if _, err := os.Stat(dst); err == nil {
		return true
	}
	if CacheAdmit != nil && !CacheAdmit() {
		return true
	}
	dir := filepath.Dir(dst)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return false
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(dst)+".tmp.")
	if err != nil {
		return false
	}
	defer func() { tmp.Close(); os.Remove(tmp.Name()) }()
	if err := cloneSourceForCache(tmp, src, offset, int64(len(data))); err != nil {
		return false
	}
	fi, err := tmp.Stat()
	if err != nil || fi.Size() != int64(len(data)) {
		return false
	}
	h := sha256.New()
	if _, err := io.Copy(h, tmp); err != nil {
		return false
	}
	if hex.EncodeToString(h.Sum(nil)) != sha {
		return false
	}
	if err := tmp.Chmod(0644); err != nil {
		return false
	}
	if err := tmp.Close(); err != nil {
		return false
	}
	return os.Rename(tmp.Name(), dst) == nil
}
