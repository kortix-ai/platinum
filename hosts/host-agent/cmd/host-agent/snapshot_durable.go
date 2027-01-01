package main

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
)

// A durable snapshot outlives its sandbox (CP apps/api/src/snapshotsDurable.ts).
// It says so itself: snapshotVM writes "durable": true into its snap-meta.json
// when the CP's sandbox.snapshot payload asks for it. Deleting the sandbox then
// keeps that snapshot's dir, snapshots/<sandbox>/<snapshot>/, and removes the
// rest, so a later create from the snapshot (a sandbox.clone whose source is
// gone) still finds its disk.
//
// The snapshot records it, not a list the CP sends with the delete: a snapshot
// still being taken when the sandbox is deleted would be missing from any list
// computed when the delete was queued. Such a snapshot may finish and be kept:
// snapshotVM writes snap-meta.json only after the disk copy, so a dir marked
// durable always holds a whole snapshot, and the CP records the row when the
// command completes. A dir without that mark is removed, as before.
//
// What removes a durable snapshot: its own snapshot.delete, or the orphan sweep
// once no snapshots row points at the sandbox (snapshot_orphan_sweep.go, whose
// verdict comes from the CP's rows).

// durableSnapshotsWireVersion is advertised in every heartbeat (durableSnapshotsV):
// this agent records durable in snap-meta.json and its sandbox.delete keeps
// such dirs. The CP marks a snapshot durable only on a host that says so, so a
// host still on an older agent (which would delete the dir) never gets one.
const durableSnapshotsWireVersion = 1

// snapshotIsDurable reports whether the snapshot dir's snap-meta.json marks it
// durable. A missing or unreadable meta is not durable: the old behaviour.
func snapshotIsDurable(snapDir string) bool {
	b, err := os.ReadFile(filepath.Join(snapDir, "snap-meta.json"))
	if err != nil {
		return false
	}
	var m struct {
		Durable bool `json:"durable"`
	}
	if json.Unmarshal(b, &m) != nil {
		return false
	}
	return m.Durable
}

// removeSnapshotsKeepingDurable removes snapshots/<sandboxID>/ except the
// durable snapshots in it. Without any, it is the RemoveAll it always was.
func removeSnapshotsKeepingDurable(sandboxID string) {
	releaseSnapshot := lockSnapshotFiles(sandboxID)
	defer releaseSnapshot()
	base := filepath.Join(dataRoot, "snapshots", sandboxID)
	entries, err := os.ReadDir(base)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[host-agent] sandbox.delete %s: read snapshots/ failed: %v", sandboxID, err)
		}
		return
	}
	kept := 0
	for _, e := range entries {
		p := filepath.Join(base, e.Name())
		if e.IsDir() && snapshotIsDurable(p) {
			kept++ // with its warm/ (snapshot_warm.go), which belongs to it
			continue
		}
		// A warm capture of it is cancelled and waited out first (snapshot_warm.go).
		warmDone := quiesceWarm(p)
		if err := os.RemoveAll(p); err != nil {
			log.Printf("[host-agent] sandbox.delete %s: remove snapshots/%s failed: %v", sandboxID, e.Name(), err)
		}
		warmDone()
	}
	if kept == 0 {
		if err := os.Remove(base); err != nil && !os.IsNotExist(err) {
			log.Printf("[host-agent] sandbox.delete %s: remove snapshots/ failed: %v", sandboxID, err)
		}
		return
	}
	log.Printf("[host-agent] sandbox.delete %s: kept %d durable snapshot(s)", sandboxID, kept)
}
