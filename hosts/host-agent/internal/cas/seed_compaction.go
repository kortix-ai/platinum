package cas

// A freshly assembled template can have thousands of extents. Reflinking that
// layout into the seed preserves its clone cost, even when restores patch only
// a handful of chunks. Rewrite the PRIVATE seed off the request path, using the
// same sparse byte verification and disk-space checks as template compaction.
import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
)

type seedCompactionJob struct {
	path   string
	record seedRecord
}

var seedCompactions = make(chan seedCompactionJob, 4)
var seedCompactionOnce sync.Once

func scheduleSeedCompaction(path string, record seedRecord) {
	seedCompactionOnce.Do(func() {
		go func() {
			for job := range seedCompactions {
				compactTemplateSeed(job, cloneSeed, templateFileExtents, compactTemplateFile)
			}
		}()
	})
	select {
	case seedCompactions <- seedCompactionJob{path, record}:
	default: // Optional optimization: bound both outstanding rewrites and records.
	}
}

func compactTemplateSeed(job seedCompactionJob, clone func(*os.File, *os.File) error, inspect func(string) (int, error), compact compactFileFunc) {
	src, err := os.Open(job.path)
	if err != nil {
		return
	}
	defer src.Close()
	before, err := src.Stat()
	if err != nil || !before.Mode().IsRegular() || seedFingerprint(before) != job.record.Version {
		return
	}
	extents, err := inspect(job.path)
	if err != nil || extents <= compactionExtentThreshold {
		return
	}

	// Work on a unique private path. Neither the compactor's atomic replacement
	// nor its temporary writable copy may change the published seed or its record.
	tmp, err := os.CreateTemp(filepath.Dir(job.path), ".cas-seed-compact-*")
	if err != nil {
		return
	}
	path := tmp.Name()
	defer os.Remove(path)
	defer tmp.Close()
	if clone(tmp, src) != nil {
		return
	}
	after, err := src.Stat()
	if err != nil || !sameSeed(before, after) {
		return
	}
	if tmp.Chmod(0400) != nil || tmp.Sync() != nil {
		return
	}
	result, err := compact(context.Background(), path, lowerCompactionIOPriority)
	if err != nil || result.skipped != "" {
		return
	}

	// Keep the NEW inode open across publication. Looking up job.path after the
	// rename could instead fingerprint a racing publisher's unrelated seed and
	// incorrectly bind our manifest to its bytes.
	ready, err := os.Open(path)
	if err != nil {
		return
	}
	defer ready.Close()
	current, err := os.Stat(job.path)
	if err != nil || seedFingerprint(current) != job.record.Version {
		return
	}
	if os.Rename(path, job.path) != nil {
		return
	}
	info, err := ready.Stat()
	if err != nil {
		return
	}
	record, err := json.Marshal(seedRecord{Version: seedFingerprint(info), Manifest: job.record.Manifest})
	if err != nil {
		return
	}
	// A racing publisher/crash leaves mismatched versions and thus a safe miss.
	_ = writeIdentitySidecar(job.path+".json", record)
}
