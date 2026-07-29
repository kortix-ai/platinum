package main

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// archiveStagingSweep reclaims stale tarballs under dataRoot/archive/.
//
// archive/<id>.tar.zst is meant to be transient: sandbox.archive tars into it,
// uploads it, and removes it (both a `defer os.Remove` and an explicit remove on
// the success path). A file that is still here hours later means the agent died
// between those points — which is exactly what the 2026-07-21 archive storm did.
// Nothing ever cleaned them up afterwards: 30 files / 167 GB were still sitting
// on the two prod hosts six days later.
//
// SAFETY — this is not a "delete old files" sweep, and it must not become one.
// Those 167 GB were not all junk. For 16 of them the upload never completed AND
// the jaildir was already gone, so the local tarball was the ONLY surviving copy
// of a production sandbox. A naive age-based cleaner would have destroyed them.
//
// So a tarball is removed only when its bytes are provably safe elsewhere:
//
//  1. S3 holds an object at the SAME key with the SAME size — the upload
//     finished and the local copy is redundant, or
//  2. the sandbox's own vms/<id> jaildir is still on disk — the archive failed
//     before RemoveAll, so the source is intact and the tarball is a by-product.
//
// Anything else is kept and logged, every cycle, so an operator sees it. A
// stranded tarball costs disk; a wrongly deleted one costs a customer's data.
//
// Fail-CLOSED everywhere: an S3 error, an unreadable dir, or a Stat that can't
// confirm existence all mean "keep". Ages out at archiveStagingGrace so we can
// never race an in-flight archive that is mid-upload.
const archiveStagingGrace = 6 * time.Hour

// stagingReclaimReason decides whether a staging tarball is safe to delete, and
// says why. Empty string = KEEP.
//
// Split out from the sweep so the rule can be tested without an object store —
// it is the whole safety argument, and getting it wrong destroys customer data
// rather than merely wasting disk. Every unknown resolves to KEEP.
func stagingReclaimReason(localSize, s3Size int64, s3Exists bool, s3Err error, jaildirExists bool) string {
	if s3Err != nil {
		// Could not ask the object store. An S3 blip must never cost us the only
		// copy, so this is NOT a fall-through to the jaildir check — we simply
		// decline to act this cycle.
		return ""
	}
	if s3Exists && s3Size == localSize {
		return "s3 copy matches"
	}
	// No S3 copy, or a partial one (a size mismatch means an interrupted upload —
	// treat it as absent, never as good). The tarball is still redundant if the
	// sandbox's own files are intact, which is the case when the archive failed
	// before its RemoveAll.
	if jaildirExists {
		return "jaildir intact"
	}
	return ""
}

func archiveStagingSweep() {
	base := filepath.Join(dataRoot, "archive")
	entries, err := os.ReadDir(base)
	if err != nil {
		return // no archive dir yet, or unreadable — nothing to do
	}
	if s3Client == nil {
		return // no object store configured: local tarballs are the master copy
	}
	cutoff := time.Now().Add(-archiveStagingGrace)

	var freed int64
	var kept int
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".tar.zst") {
			continue
		}
		fi, err := e.Info()
		if err != nil || fi.ModTime().After(cutoff) {
			continue // in flight, or we can't tell — keep
		}
		id := strings.TrimSuffix(name, ".tar.zst")
		if !sbxDirRe.MatchString(id) {
			continue // not a sandbox tarball we understand — never touch it
		}
		path := filepath.Join(base, name)

		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		size, _, exists, serr := s3Client.Stat(ctx, s3Client.Key("archives", name))
		cancel()
		jail := false
		if st, derr := os.Stat(filepath.Join(dataRoot, "vms", id)); derr == nil && st.IsDir() {
			jail = true
		}
		reason := stagingReclaimReason(fi.Size(), size, exists, serr, jail)
		if reason == "" {
			kept++
			log.Printf("[archive-sweep] KEEPING %s (%d bytes): no S3 copy and no jaildir — "+
				"this may be the ONLY copy of that sandbox; needs an operator", name, fi.Size())
			continue
		}
		sz := fi.Size()
		if err := os.Remove(path); err != nil {
			log.Printf("[archive-sweep] remove %s failed: %v", name, err)
			continue
		}
		freed += sz
		log.Printf("[archive-sweep] reclaimed %s (%d bytes, %s)", name, sz, reason)
	}
	if freed > 0 || kept > 0 {
		log.Printf("[archive-sweep] freed %d MiB; kept %d needing attention", freed/(1<<20), kept)
	}
}
