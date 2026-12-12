package cas

// A seed is a private, immutable reflink of VERIFIED template bytes, not the
// live template: SwapPrepared may add a journal while retaining its manifest
// sidecars. One seed lives beside each template and is evicted with its dir.
// The record binds the exact manifest to the seed's inode version. Existing
// hosts with no record simply assemble every chunk as before.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
)

const seedSuffix = ".cas-seed"

// RemoveTemplateSeed releases the private reflink when the host evicts a
// template rootfs (not all evictors remove the containing directory).
func RemoveTemplateSeed(rootfsPath string) {
	_ = os.Remove(rootfsPath + seedSuffix)
	_ = os.Remove(rootfsPath + seedSuffix + ".json")
}

// Tests substitute a byte copy to exercise overlay semantics even on ext4.
// Production always uses the whole-file reflink and never a full data copy.
var seedClone = cloneSeed

type seedVersion struct {
	Device   uint64
	Inode    uint64
	Size     int64
	Modified int64
	Changed  int64
}

type seedRecord struct {
	Version  seedVersion
	Manifest *Manifest
}

func sameSeed(a, b os.FileInfo) bool {
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime() == b.ModTime() && seedChangeTime(a) == seedChangeTime(b)
}

// rememberTemplateSeed must be called with the SAME descriptor/version whose
// bytes produced manifest. A mutation during hashing or the clone rejects it.
// Reflink refusal is harmless: seeding is optional and never copies gigabytes.
func rememberTemplateSeed(src *os.File, before os.FileInfo, rootfsPath string, manifest *Manifest) {
	if !before.Mode().IsRegular() || manifest.Validate() != nil || manifest.TotalSize != before.Size() {
		return
	}
	after, err := src.Stat()
	if err != nil || !sameSeed(before, after) {
		return
	}
	seedPath := rootfsPath + seedSuffix
	tmp, err := os.CreateTemp(filepath.Dir(rootfsPath), ".cas-seed-tmp-*")
	if err != nil {
		return
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if seedClone(tmp, src) != nil {
		return
	}
	after, err = src.Stat()
	if err != nil || !sameSeed(before, after) {
		return
	}
	if tmp.Chmod(0400) != nil || tmp.Sync() != nil {
		return
	}
	if os.Rename(tmp.Name(), seedPath) != nil {
		return
	}
	info, err := tmp.Stat()
	if err != nil {
		return
	}
	captured := seedRecord{Version: seedFingerprint(info), Manifest: manifest}
	record, err := json.Marshal(captured)
	if err != nil {
		return
	}
	// A crash or racing publisher can only leave an unmatched fingerprint,
	// which is a miss, never permission to trust the new inode's old manifest.
	if writeIdentitySidecar(seedPath+".json", record) == nil {
		scheduleSeedCompaction(seedPath, captured)
	}
}

// seedTemplate tries at most 16 cached template records and only clones one
// when most chunks match. Callers clear changed-to-zero ranges BEFORE workers
// run; failed preparation truncates the private output back to an empty file.
func seedTemplate(ctx context.Context, root string, dst *os.File, target *Manifest) (*Manifest, error) {
	return seedTemplateFromRecords(ctx, dst, target, loadSeedRecords(ctx, root))
}

type loadedSeedRecord struct {
	path   string
	record seedRecord
}

// Loading records neither opens the seed inode nor mutates the output. The
// caller still checks its exact fingerprint immediately around the clone.
func loadSeedRecords(ctx context.Context, root string) []loadedSeedRecord {
	if root == "" {
		return nil
	}
	dir, err := os.Open(root)
	if err != nil {
		return nil
	}
	defer dir.Close()
	entries, err := dir.ReadDir(16)
	if err != nil && err != io.EOF {
		return nil
	}
	var records []loadedSeedRecord
	// Optional seeds must not turn speculative reads into unbounded retention.
	left := maxManifestBytes
	for _, entry := range entries {
		if ctx.Err() != nil || left <= 0 {
			break
		}
		if !entry.IsDir() {
			continue
		}
		p := filepath.Join(root, entry.Name(), "rootfs.ext4"+seedSuffix)
		f, err := os.Open(p + ".json")
		if err != nil {
			continue
		}
		raw, err := io.ReadAll(io.LimitReader(f, left+1))
		f.Close()
		left -= int64(len(raw))
		if err != nil || left < 0 {
			continue
		}
		var r seedRecord
		if json.Unmarshal(raw, &r) != nil || r.Manifest == nil || r.Manifest.Validate() != nil {
			continue
		}
		records = append(records, loadedSeedRecord{p, r})
	}
	return records
}

// Every speculative loader is cancelled and joined by its owner, including
// failed manifest fetches, before a materialize can finish.
func startSeedRecordLoad(ctx context.Context, root string) (func() []loadedSeedRecord, func()) {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	var records []loadedSeedRecord
	go func() { defer close(done); records = loadSeedRecords(ctx, root) }()
	return func() []loadedSeedRecord { <-done; return records }, func() { cancel(); <-done }
}

func seedTemplateFromRecords(ctx context.Context, dst *os.File, target *Manifest, records []loadedSeedRecord) (*Manifest, error) {
	type candidate struct {
		path    string
		record  seedRecord
		matches int
	}
	var choices []candidate
	for _, loaded := range records {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		p, r := loaded.path, loaded.record
		if r.Manifest.TotalSize != target.TotalSize || r.Manifest.ChunkSize != target.ChunkSize {
			continue
		}
		matches := 0
		for i, sha := range target.Chunks {
			if sha == r.Manifest.Chunks[i] {
				matches++
			}
		}
		if matches*5 < target.ChunkCount*4 {
			continue
		}
		choices = append(choices, candidate{p, r, matches})
	}
	sort.Slice(choices, func(i, j int) bool { return choices[i].matches > choices[j].matches })
	for _, c := range choices {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		src, err := os.Open(c.path)
		if err != nil {
			continue
		}
		before, err := src.Stat()
		if err != nil || !before.Mode().IsRegular() || seedFingerprint(before) != c.record.Version {
			src.Close()
			continue
		}
		err = seedClone(dst, src)
		after, statErr := src.Stat()
		src.Close()
		if err == nil && statErr == nil && sameSeed(before, after) {
			// A hole in the NEW snapshot must erase any data inherited from the
			// template. Otherwise zero-skip silently resurrects deleted bytes.
			fullZero := zeroChunkSHA(target.ChunkSize)
			tailZero := zeroChunkSHA(target.chunkSizeFor(target.ChunkCount - 1))
			for i, sha := range target.Chunks {
				if sha == c.record.Manifest.Chunks[i] {
					continue
				}
				zero := fullZero
				if target.chunkSizeFor(i) != target.ChunkSize {
					zero = tailZero
				}
				if sha == zero {
					if err = clearSeedRange(dst, int64(i)*int64(target.ChunkSize), int64(target.chunkSizeFor(i))); err != nil {
						break
					}
				}
			}
			if err == nil {
				return c.record.Manifest, nil
			}
		}
		// A clone/punch failure must not leave stale bytes for the zero skip.
		if err := dst.Truncate(0); err != nil {
			return nil, fmt.Errorf("reset failed seed: %w", err)
		}
		if err := dst.Truncate(target.TotalSize); err != nil {
			return nil, fmt.Errorf("resize reset seed: %w", err)
		}
	}
	return nil, nil
}
