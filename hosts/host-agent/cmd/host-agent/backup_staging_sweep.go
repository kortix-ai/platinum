package main

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// backupStagingSweep reclaims stale staging files under dataRoot/backups/.
//
// A backup stages three transient files there — <id>.rootfs.ext4 (a reflink
// clone of the live rootfs), <id>.meta.json, <id>.tar.zst — and a single defer
// removes all three. An agent killed mid-backup (a roll's SIGKILL) skips that
// defer, and nothing ever cleaned up after it: found on prod 2026-08-21, a
// 27 GB clone from a host-agent roll EIGHT DAYS earlier, for a sandbox that
// had long been deleted. Same leak class, same backstop shape as
// reapBuildScratch and archiveStagingSweep.
//
// SAFETY — like the archive sweep, this must never become "delete old files".
// A staging clone is normally a pure by-product (the live rootfs is the
// source), but if the jaildir has since been removed AND no backup completed,
// the clone can be the only surviving copy of that sandbox's data. So a stale
// file group is removed only when its bytes are provably safe elsewhere:
//
//  1. the sandbox's vms/<id> jaildir is still on disk — the source is intact
//     and the staging files are by-products, or
//  2. S3 holds the sandbox's backup object (uploads are atomic: the object
//     exists only if a CompleteMultipartUpload/PUT finished) — a durable copy
//     of this data exists.
//
// Anything else is kept and logged every cycle so an operator sees it.
// Fail-CLOSED: an S3 error means "keep this cycle". The grace window keeps us
// from ever racing an in-flight backup (they finish in minutes; reflink
// clones are instant).
const backupStagingGrace = 6 * time.Hour

// backupStagingReclaimReason decides whether one sandbox's stale staging group
// is safe to delete, and says why. Empty string = KEEP. Split out so the
// safety rule is testable without a filesystem or object store — every
// unknown resolves to KEEP.
func backupStagingReclaimReason(jaildirExists, s3Exists bool, s3Err error) string {
	if jaildirExists {
		// The live rootfs the clone was taken from is still on this host; the
		// staging files are by-products regardless of what S3 says.
		return "jaildir intact"
	}
	if s3Err != nil {
		// Could not ask the object store, and the local source is gone. A
		// blip must never cost the only copy — decline to act this cycle.
		return ""
	}
	if s3Exists {
		return "s3 backup exists"
	}
	return ""
}

func backupStagingSweep() {
	base := filepath.Join(dataRoot, "backups")
	entries, err := os.ReadDir(base)
	if err != nil {
		return // no backups dir yet — nothing staged, nothing leaked
	}
	if s3Client == nil {
		return // no object store: cannot prove redundancy, so touch nothing
	}
	cutoff := time.Now().Add(-backupStagingGrace)

	// Group stale files by sandbox id so one verdict covers a whole group —
	// the meta.json must never outlive its rootfs by a different decision.
	stale := map[string][]string{}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() {
			continue
		}
		var id string
		for _, suf := range []string{".rootfs.ext4", ".meta.json", ".tar.zst"} {
			if strings.HasSuffix(name, suf) {
				id = strings.TrimSuffix(name, suf)
				break
			}
		}
		if id == "" || !sbxDirRe.MatchString(id) {
			continue // not a staging file we understand — never touch it
		}
		fi, err := e.Info()
		if err != nil || fi.ModTime().After(cutoff) {
			continue // in flight, or we can't tell — keep
		}
		stale[id] = append(stale[id], name)
	}

	var freed int64
	var kept int
	for id, names := range stale {
		jail := false
		if st, derr := os.Stat(filepath.Join(dataRoot, "vms", id)); derr == nil && st.IsDir() {
			jail = true
		}
		var s3Exists bool
		var s3Err error
		if !jail {
			// Only ask S3 when the local source is gone — the jaildir alone
			// already proves the staging files are by-products.
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			_, _, s3Exists, s3Err = s3Client.Stat(ctx, s3Client.Key("backups", id+".tar.zst"))
			cancel()
		}
		reason := backupStagingReclaimReason(jail, s3Exists, s3Err)
		if reason == "" && s3Err != nil {
			continue // could not ask S3 — decline to act this cycle, no log spam
		}
		if reason == "" {
			kept++
			log.Printf("[backup-sweep] KEEPING %s staging file(s) for %s: jaildir gone and no S3 backup — "+
				"this may be the ONLY copy of that sandbox; needs an operator", strings.Join(names, "+"), id)
			continue
		}
		for _, name := range names {
			path := filepath.Join(base, name)
			fi, err := os.Stat(path)
			if err != nil {
				continue
			}
			if err := os.Remove(path); err != nil {
				log.Printf("[backup-sweep] remove %s failed: %v", name, err)
				continue
			}
			freed += fi.Size()
			log.Printf("[backup-sweep] reclaimed %s (%d bytes, %s)", name, fi.Size(), reason)
		}
	}
	if freed > 0 || kept > 0 {
		log.Printf("[backup-sweep] freed %d MiB; kept %d group(s) needing attention", freed/(1<<20), kept)
	}
}
