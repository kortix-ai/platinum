package cas

// One process-local, short-lived, read-only seed of a successfully uploaded
// memory image. It is optional: no format, disk identity or durable cache record
// changes. The unlinked descriptor owns its bytes independently of snapshot
// eviction. Every byte is checked against the uploaded manifest before admission.
import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"sync"
	"time"
)

const memorySeedMaxBytes int64 = 16 << 30
const memorySeedLifetime = 5 * time.Minute

type memorySeedEntry struct {
	file    *os.File
	version seedVersion
	digest  string
	expires time.Time
}

var memorySeeds struct {
	sync.Mutex
	entry *memorySeedEntry
}
var memorySeedCapture sync.Mutex

func clearMemorySeedLocked() {
	if memorySeeds.entry != nil {
		memorySeeds.entry.file.Close()
		memorySeeds.entry = nil
	}
}

func rememberMemorySeed(ctx context.Context, src *os.File, before os.FileInfo, manifest *Manifest) {
	if ctx.Err() != nil || !memorySeedCapture.TryLock() {
		return
	}
	defer memorySeedCapture.Unlock()
	if manifest.Validate() != nil || manifest.TotalSize <= 0 || manifest.TotalSize > memorySeedMaxBytes || !before.Mode().IsRegular() || before.Size() != manifest.TotalSize {
		return
	}
	if CacheAdmit != nil && !CacheAdmit() {
		return
	}
	after, err := src.Stat()
	if err != nil || !sameSeed(before, after) {
		return
	}
	tmp, err := os.CreateTemp(LocalChunkDir, ".memory-seed-*")
	if err != nil {
		return
	}
	defer func() { tmp.Close(); os.Remove(tmp.Name()) }()
	if seedClone(tmp, src) != nil {
		return
	}
	after, err = src.Stat()
	if err != nil || !sameSeed(before, after) {
		return
	}
	if verifyMemorySeed(ctx, tmp, manifest) != nil || tmp.Chmod(0400) != nil {
		return
	}
	// Keep only a read-only descriptor, unlink before publishing. A crash or
	// expiry needs no on-disk cleanup and no writer can mutate this descriptor.
	ro, err := os.Open(tmp.Name())
	if err != nil {
		return
	}
	if os.Remove(tmp.Name()) != nil {
		ro.Close()
		return
	}
	info, err := ro.Stat()
	if err != nil || info.Size() != manifest.TotalSize {
		ro.Close()
		return
	}
	_, digest, err := manifest.Encode()
	if err != nil || ctx.Err() != nil {
		ro.Close()
		return
	}
	memorySeeds.Lock()
	clearMemorySeedLocked()
	entry := &memorySeedEntry{ro, seedFingerprint(info), digest, time.Now().Add(memorySeedLifetime)}
	memorySeeds.entry = entry
	memorySeeds.Unlock()
	time.AfterFunc(memorySeedLifetime, func() {
		memorySeeds.Lock()
		defer memorySeeds.Unlock()
		if memorySeeds.entry == entry {
			clearMemorySeedLocked()
		}
	})
}

func verifyMemorySeed(ctx context.Context, f *os.File, manifest *Manifest) error {
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if info.Size() != manifest.TotalSize {
		return fmt.Errorf("memory seed size mismatch")
	}
	holes := newHoleCursor(f)
	buf := make([]byte, manifest.ChunkSize)
	for i, expected := range manifest.Chunks {
		if err := ctx.Err(); err != nil {
			return err
		}
		n := manifest.chunkSizeFor(i)
		off := int64(i) * int64(manifest.ChunkSize)
		if expected == zeroChunkSHA(n) && holes.covers(off, int64(n)) {
			continue
		}
		if _, err := f.ReadAt(buf[:n], off); err != nil {
			return err
		}
		sum := sha256.Sum256(buf[:n])
		if hex.EncodeToString(sum[:]) != expected {
			return fmt.Errorf("memory seed chunk %d mismatch", i)
		}
	}
	return nil
}

// cloneMemorySeed never leaves partial bytes on a miss. As with template
// seeds, an unsuccessful clone must be reset before zero-skip assembly runs.
func cloneMemorySeed(ctx context.Context, dst *os.File, digest string, size int64) (bool, error) {
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	memorySeeds.Lock()
	defer memorySeeds.Unlock()
	entry := memorySeeds.entry
	if entry == nil {
		return false, nil
	}
	if time.Now().After(entry.expires) {
		clearMemorySeedLocked()
		return false, nil
	}
	if entry.digest != digest || entry.version.Size != size {
		return false, nil
	}
	before, err := entry.file.Stat()
	if err != nil || seedFingerprint(before) != entry.version {
		clearMemorySeedLocked()
		return false, nil
	}
	err = seedClone(dst, entry.file)
	after, statErr := entry.file.Stat()
	if err == nil && statErr == nil && sameSeed(before, after) {
		return true, nil
	}
	clearMemorySeedLocked()
	if err := dst.Truncate(0); err != nil {
		return false, fmt.Errorf("reset memory seed: %w", err)
	}
	if err := dst.Truncate(size); err != nil {
		return false, fmt.Errorf("resize memory seed fallback: %w", err)
	}
	if _, err := dst.Seek(0, io.SeekStart); err != nil {
		return false, err
	}
	return false, nil
}
