package main

// The payload of volume.logapply and volume.sync, and the durable change-log
// cursors of the mounts they apply into.
//
//	volume.logapply {sandboxId, mountId, from, cursor?, prev?, last?, entries?}
//	                 -> {applied, kept, skipped, cursor}
//	volume.sync     {sandboxId, mountId}
//	                 -> {mountedCommitId, applied, conflicts}
//
// Change-log cursors are durable: the cursor a mount's applies have reached
// is kept in <dataRoot>/vol-sync/<mount>.logcursor.json, behind every entry a
// run deferred, so an agent restart resumes where it was instead of at the
// next append (which skipped what lay between until the next volume.sync).
// Re-reading entries is harmless: an entry lands only over the version its
// writer's chain started from.

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// volApplyTarget is a volume.logapply or volume.sync payload: a sandbox's
// mount.
type volApplyTarget struct {
	SandboxID string `json:"sandboxId"`
	MountID   string `json:"mountId"`
	// ReplicaID named a node replica of a block volume. Those are not served
	// any more; a payload naming one is refused.
	ReplicaID string `json:"replicaId,omitempty"`
	From      int64  `json:"from,omitempty"`
	Cursor    int64  `json:"cursor,omitempty"`
	// The append's rows, when the control plane sent them with the command
	// (VolCapability 13, sent from 14): every entry after Prev up to Last, as
	// a log read would serve them (vol_logapply.go volLogRun.keep).
	Prev    int64         `json:"prev,omitempty"`
	Last    int64         `json:"last,omitempty"`
	Entries []volLogEntry `json:"entries,omitempty"`
}

// plain is the payload of a run the host starts itself (a follow-up): the
// same mount, without the command's rows (the log has them, and the cursor
// has usually moved past them).
func (p volApplyTarget) plain() json.RawMessage {
	p.Prev, p.Last, p.Entries = 0, 0, nil
	b, _ := json.Marshal(p)
	return b
}

// volParseApplyTarget reads the payload.
func volParseApplyTarget(op string, payload json.RawMessage) (volApplyTarget, error) {
	var p volApplyTarget
	bad := fmt.Errorf("%s: invalid payload", op)
	if err := json.Unmarshal(payload, &p); err != nil {
		return p, bad
	}
	if p.ReplicaID != "" {
		return p, fmt.Errorf("%s: node replicas are not served on this host", op)
	}
	if validateIdentifier("sandbox_id", p.SandboxID) != nil || p.MountID == "" {
		return p, bad
	}
	return p, nil
}

// ---- durable change-log cursors ----

func volLogCursorPath(mountID string) string { return volSyncStatePath(mountID, "logcursor") }

var (
	volLogCursorLoaded sync.Map // mountID -> true once read this process
	volLogCursorSaved  = map[string]int64{}
	volLogCursorSweep  sync.Once
)

// volLogCursorMaxAge: a cursor file not written for this long belongs to a
// mount that is gone; the first load of a process removes it.
const volLogCursorMaxAge = 7 * 24 * time.Hour

// volLogCursorLoad reads the mount's kept cursor once per process, unless a
// cursor is already known (this process's own is newer).
func volLogCursorLoad(mountID string) {
	volLogCursorSweep.Do(volLogCursorSweepOld)
	if _, loaded := volLogCursorLoaded.LoadOrStore(mountID, true); loaded {
		return
	}
	b, err := os.ReadFile(volLogCursorPath(mountID))
	if err != nil {
		return
	}
	var f struct {
		Cursor int64 `json:"cursor"`
	}
	if json.Unmarshal(b, &f) != nil || f.Cursor <= 0 {
		return
	}
	volLogMu.Lock()
	defer volLogMu.Unlock()
	if _, ok := volLogCursors[mountID]; !ok {
		volLogCursors[mountID] = f.Cursor
		volLogCursorSaved[mountID] = f.Cursor
	}
}

// volLogSafeCursorLocked is the cursor to keep: the run's own, but never
// past an entry it deferred (re-read after a restart, not skipped).
// Under volLogMu.
func volLogSafeCursorLocked(mountID string) int64 {
	cur := volLogCursors[mountID]
	for _, e := range volLogPending[mountID] {
		if e.first > 0 && e.first-1 < cur {
			cur = e.first - 1
		}
	}
	return max(cur, 0)
}

// volLogCursorSave keeps the mount's safe cursor, when it moved. It returns
// that cursor.
func volLogCursorSave(mountID string) int64 {
	volLogMu.Lock()
	cur := volLogSafeCursorLocked(mountID)
	same := volLogCursorSaved[mountID] == cur
	volLogMu.Unlock()
	if same || cur <= 0 {
		return cur
	}
	b, _ := json.Marshal(map[string]int64{"cursor": cur})
	p := volLogCursorPath(mountID)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err == nil {
		err = writeFileAtomic(p, b, 0o600)
		if err != nil {
			log.Printf("[host-agent] %s: keep the change-log cursor: %v", mountID, err)
			return cur
		}
	}
	volLogMu.Lock()
	volLogCursorSaved[mountID] = cur
	volLogMu.Unlock()
	return cur
}

// volLogCursorDrop forgets a mount that ended: its next start opens at head.
func volLogCursorDrop(mountID string) {
	volLogMu.Lock()
	delete(volLogCursors, mountID)
	delete(volLogCursorSaved, mountID)
	volLogMu.Unlock()
	_ = os.Remove(volLogCursorPath(mountID))
}

func volLogCursorSweepOld() {
	ms, _ := filepath.Glob(filepath.Join(dataRoot, "vol-sync", "*.logcursor.json"))
	for _, m := range ms {
		if st, err := os.Stat(m); err == nil && time.Since(st.ModTime()) > volLogCursorMaxAge {
			_ = os.Remove(m)
		}
	}
}
