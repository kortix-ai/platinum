package main

// A node replica as a drive-sync participant
// (docs/internal/volume-node-share-plan.md, P2). The control plane sends a
// replica the same volume.logapply and volume.sync a private drive mount gets,
// with the replica named instead of a sandbox:
//
//	volume.logapply {replicaId, mountId: replicaId, epoch, from, cursor?}
//	                 -> {applied, kept, skipped, cursor}
//	volume.sync     {replicaId, mountId: replicaId, epoch}
//	                 -> {mountedCommitId, applied, conflicts} (as for a mount)
//
// Both run the mount's own code with the replica's owner id
// (vold.ReplicaOwner) as the sandbox: vold holds the replica as a mount, and
// the guest verbs run on this host against the replica's mountpoint
// (vol_replica_local.go). What a replica adds:
//
//   - The epoch fences: a command for an epoch this host no longer holds (the
//     replica closed or reopened) is skipped, never applied to the new one.
//   - Its applies and its close never overlap (volReplicaGate): a close
//     cancels the applies and waits for them before the daemon unmounts.
//   - Each change lands in the replica's host filesystem, and nodefs tells
//     the node's sandboxes that cache the paths (volShareInvalidate).
//
// Change-log cursors are durable, for replicas and mounts alike: the cursor
// a mount's applies have reached is kept in <dataRoot>/vol-sync/<mount>.
// logcursor.json, behind every entry a run deferred, so an agent restart
// resumes where it was instead of at the next append (which skipped what lay
// between until the next volume.sync). Re-reading entries is harmless: an
// entry lands only over the version its writer's chain started from.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// volApplyTarget is a volume.logapply or volume.sync payload: a sandbox's
// mount, or a node replica (ReplicaID; SandboxID is then its owner id).
type volApplyTarget struct {
	SandboxID string `json:"sandboxId"`
	MountID   string `json:"mountId"`
	ReplicaID string `json:"replicaId,omitempty"`
	Epoch     int    `json:"epoch,omitempty"`
	From      int64  `json:"from,omitempty"`
	Cursor    int64  `json:"cursor,omitempty"`
	// The append's rows, when the control plane sent them with the command
	// (VolCapability 13): every entry after Prev up to Last, as a log read
	// would serve them.
	Prev    int64         `json:"prev,omitempty"`
	Last    int64         `json:"last,omitempty"`
	Entries []volLogEntry `json:"entries,omitempty"`
}

// inline is the command's own rows, for a run whose cursor is at or past
// Prev and short of Last (else it reads the log: a gap, or a follow-up run
// of a command whose rows were applied): those after the cursor, and where
// the cursor goes. The run reads the log after them all the same
// (volCmdLogApply).
func (p volApplyTarget) inline(after int64) (entries []volLogEntry, last int64, ok bool) {
	if len(p.Entries) == 0 || after < p.Prev || after >= p.Last {
		return nil, after, false
	}
	for _, e := range p.Entries {
		if e.Seq > after {
			entries = append(entries, e)
		}
	}
	return entries, max(after, p.Last), true
}

func (p volApplyTarget) replica() bool { return p.ReplicaID != "" }

// volParseApplyTarget reads the payload. A follow-up this host sends itself
// names a replica by its owner id as the sandbox.
func volParseApplyTarget(op string, payload json.RawMessage) (volApplyTarget, error) {
	var p volApplyTarget
	bad := fmt.Errorf("%s: invalid payload", op)
	if err := json.Unmarshal(payload, &p); err != nil {
		return p, bad
	}
	if id := volReplicaIDOf(p.SandboxID); id != "" && p.ReplicaID == "" {
		p.ReplicaID = id
	}
	if p.ReplicaID != "" {
		if p.MountID == "" {
			p.MountID = p.ReplicaID
		}
		if p.MountID != p.ReplicaID || !strings.HasPrefix(p.ReplicaID, "vnr_") || validateIdentifier("replica_id", p.ReplicaID) != nil {
			return p, bad
		}
		p.SandboxID = vold.ReplicaOwner(p.ReplicaID)
		return p, nil
	}
	if validateIdentifier("sandbox_id", p.SandboxID) != nil || p.MountID == "" {
		return p, bad
	}
	return p, nil
}

// volReplicaApplyBegin admits an apply to a replica: open on this host at the
// payload's epoch (0: whichever it holds), and not closing. skip names why
// not; release ends the apply. ctx is cancelled by a close.
func volReplicaApplyBegin(ctx context.Context, p volApplyTarget) (_ context.Context, release func(), skip string) {
	c := volClient()
	if c == nil {
		return ctx, func() {}, "unavailable"
	}
	mi, err := c.Mount(ctx, p.ReplicaID, 0)
	switch {
	case errors.Is(err, vold.ErrNotFound) || errors.Is(err, vold.ErrClosed):
		return ctx, func() {}, "replica_gone"
	case err != nil:
		return ctx, func() {}, "unavailable"
	case mi.SandboxID != p.SandboxID || mi.Closed:
		return ctx, func() {}, "replica_gone"
	case p.Epoch > 0 && mi.Generation != p.Epoch:
		return ctx, func() {}, "replica_fenced"
	}
	ctx, release, ok := volReplicaGateOf(p.ReplicaID).enter(ctx)
	if !ok {
		return ctx, release, "replica_closing"
	}
	return ctx, release, ""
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

// volLogCursorDrop forgets a mount that ended: its next life (a replica's
// next epoch, a mount's next start) opens at head.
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
