package main

// Node replica host commands. A node replica is one read/write mount of a
// volume per host that no VM attaches: the volume daemon mounts its device
// with the host kernel (vold/replica.go), so the mount outlives restarts of
// this agent and of the daemon.
//
//	volume.replica.open  {replica: {replicaId, volumeId, orgId, epoch, commit,
//	                      baseCommitId, s3Prefix, policy}}
//	                  -> {replicaId, epoch, mountpoint, mountedCommitId}
//	volume.replica.close {replicaId, epoch, commit: bool}
//	                  -> {commit: CommitResult | null}
//
// A stale epoch fails with code replica_fenced. Opening the same replica and
// epoch again returns the mount already there.

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// volReplicaOpenResult is volume.replica.open's result.
type volReplicaOpenResult struct {
	ReplicaID       string `json:"replicaId"`
	Epoch           int    `json:"epoch"`
	Mountpoint      string `json:"mountpoint"`
	MountedCommitID string `json:"mountedCommitId"`
	BaseCommitID    string `json:"baseCommitId,omitempty"`
}

func volCmdReplicaOpen(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		Replica *vold.ReplicaSpec `json:"replica"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || p.Replica == nil || p.Replica.ReplicaID == "" ||
		p.Replica.VolumeID == "" || p.Replica.OrgID == "" || p.Replica.Epoch <= 0 {
		return nil, fmt.Errorf("volume.replica.open: invalid payload")
	}
	c := volClient()
	if c == nil {
		return nil, errVolUnavailable
	}
	ri, err := c.OpenReplica(ctx, *p.Replica)
	if err != nil {
		return nil, err
	}
	return volReplicaOpenResult{ReplicaID: ri.ReplicaID, Epoch: ri.Epoch, Mountpoint: ri.Mountpoint,
		MountedCommitID: ri.MountedCommitID, BaseCommitID: ri.BaseCommitID}, nil
}

func volCmdReplicaClose(ctx context.Context, payload json.RawMessage) (any, error) {
	var p vold.ReplicaCloseReq
	if err := json.Unmarshal(payload, &p); err != nil || p.ReplicaID == "" || p.Epoch <= 0 {
		return nil, fmt.Errorf("volume.replica.close: invalid payload")
	}
	c := volClient()
	if c == nil {
		return nil, errVolUnavailable
	}
	// Its applies (volume.logapply, volume.sync) stop first and are waited
	// for: none may hold the filesystem (a jail's bind of it) while the
	// daemon unmounts it, and none starts until the close is over.
	defer volReplicaGateOf(p.ReplicaID).drain(30 * time.Second)()
	// Its stream ends with it (vol_seq.go).
	volSeqStop(p.ReplicaID)
	// No attachment of this replica is live any more (the control plane
	// closes it after its last): end the sessions still holding its root,
	// dormant ones included, or the unmount is refused as busy.
	if rs, err := c.Replicas(ctx); err == nil {
		for _, r := range rs {
			if r.ReplicaID == p.ReplicaID {
				volShareReleaseRoot(r.VolumeID)
			}
		}
	}
	res, err := c.CloseReplica(ctx, p)
	if err != nil {
		return nil, err
	}
	volSyncedForget(p.ReplicaID)
	return res, nil
}
