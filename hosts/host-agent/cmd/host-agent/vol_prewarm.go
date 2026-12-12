package main

// volume.prewarm (docs/internal/volume-node-share-plan.md, P4): pull a
// volume commit's blocks into this host's block cache before a mount
// reads them (vold/prewarm.go).
//
//	volume.prewarm {orgId, volumeId, commit, l2, maxBytes?, drop?}
//	            -> vold.PrewarmResult
//
// Advisory: the control plane never waits on it for a mount, and a failure
// costs only the cold reads it would have saved. The daemon runs a bounded
// number at once (VOLD_PREWARM_SLOTS) and joins a second request for the same
// image to the running one. A daemon that predates the route answers
// prewarm_unsupported.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// volPrewarmV is the heartbeat's volPrewarmV: 1 once the host runs
// volume.prewarm. A capability of its own, not a vol_v step.
const volPrewarmV = 1

// volConvertV is the heartbeat's volConvertV: 1 once the host runs
// volume.gateway.convert (volgw/convert.go), the format 1 to 2 converter;
// 2 once it also runs volume.format (a live mount moved to format 2);
// 3 once a conversion can take a base commit (only the delta is converted
// and verified).
// Like volPrewarmV, a capability of its own, not a vol_v step.
const volConvertV = 3

// volRedactV is the heartbeat's volRedactV: 1 once the host runs
// volume.gateway.redact (volgw/redact.go). A capability of its own.
const volRedactV = 1

const volPrewarmTimeout = 5 * time.Minute

func volCmdPrewarm(ctx context.Context, payload json.RawMessage) (any, error) {
	var p vold.PrewarmReq
	if err := json.Unmarshal(payload, &p); err != nil || p.OrgID == "" || p.VolumeID == "" || p.Commit.ImageSha == "" {
		return nil, fmt.Errorf("volume.prewarm: invalid payload")
	}
	c := volClient()
	if c == nil {
		return nil, errVolUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, volPrewarmTimeout)
	defer cancel()
	res, err := c.Prewarm(ctx, p)
	if errors.Is(err, vold.ErrNotFound) {
		return nil, &vold.CodedError{Code: "prewarm_unsupported", Msg: "the volume daemon on this host predates volume.prewarm"}
	}
	if err != nil {
		return nil, err
	}
	return res, nil
}

// volCmdIndex: volume.index {orgId, volumeId, commit, l2?, format?} queues
// the file index of a commit that was accepted without one (ptxp-v2 P1) and
// whose writing host never reported it. The daemon builds it from the image
// and reports it like its own late indexes; this answers once it is queued.
func volCmdIndex(ctx context.Context, payload json.RawMessage) (any, error) {
	var p vold.IndexCommitReq
	if err := json.Unmarshal(payload, &p); err != nil || p.OrgID == "" || p.VolumeID == "" || p.Commit.ImageSha == "" {
		return nil, fmt.Errorf("volume.index: invalid payload")
	}
	c := volClient()
	if c == nil {
		return nil, errVolUnavailable
	}
	n, err := c.IndexCommit(ctx, p)
	if errors.Is(err, vold.ErrNotFound) {
		return nil, &vold.CodedError{Code: "index_unsupported", Msg: "the volume daemon on this host predates volume.index"}
	}
	if err != nil {
		return nil, err
	}
	return map[string]int{"queued": n}, nil
}
