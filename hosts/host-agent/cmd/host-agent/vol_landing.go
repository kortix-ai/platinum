package main

import (
	"context"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A stop whose volumes' final commits were durable on L1 and the L2 returns
// before their head CAS (vold AwaitFlushedBehind): the commit lands a moment
// later from the closed mount. Until it does, nothing but this host has the
// stop's last writes, so:
//   - the stop's completion lists those mounts (volLanding), and the control
//     plane holds each as a departing writer of its volume (unflushed) until
//     the daemon reports it landed: a mount on another host waits for it;
//   - the stop-snap upload publishes its refs only once they landed, since
//     vol-meta.json names the landing commits and another host can open
//     those only once they are recorded.

// volLandingSandboxes: sandboxes whose last stop left a final commit landing.
var volLandingSandboxes sync.Map

func volNoteLanding(sandboxID string) { volLandingSandboxes.Store(sandboxID, time.Now()) }

// volLandingMount is one entry of a stop completion's volLanding.
type volLandingMount struct {
	MountID    string `json:"mountId"`
	Generation int    `json:"generation"`
	CommitID   string `json:"commitId"`
	// Where the commit's request is pinned on the L2 (vold landing record):
	// the control plane has another host land it if this one goes silent.
	L2Sha  string `json:"l2Sha,omitempty"`
	L2Node string `json:"l2Node,omitempty"`
}

// volLandingRecords: the landing record of each mount generation whose stop
// was answered early, by "mountId/gen".
var volLandingRecords sync.Map

func volNoteLandingRecord(mountID string, gen int, rec vold.LandingRecord) {
	volLandingRecords.Store(fmt.Sprintf("%s/%d", mountID, gen), rec)
}

// volLandingNow lists the sandbox's mounts whose final commit is still
// landing, as the daemon has them now (nil once all landed, or when the
// stop answered none early). One local call, only after such a stop.
func volLandingNow(sandboxID string) []volLandingMount {
	if _, ok := volLandingSandboxes.Load(sandboxID); !ok {
		return nil
	}
	ms, err := volLandingList(sandboxID)
	if err != nil {
		log.Printf("[host-agent] %s: list the volume commits still landing: %v", sandboxID, err)
		return nil
	}
	if len(ms) == 0 {
		volLandingSandboxes.Delete(sandboxID)
	}
	return ms
}

func volLandingList(sandboxID string) ([]volLandingMount, error) {
	c := volClient()
	if c == nil {
		return nil, errVolUnavailable
	}
	ctx, cancel := context.WithTimeout(context.Background(), volListTimeout())
	defer cancel()
	ms, err := c.Mounts(ctx, sandboxID)
	if err != nil {
		return nil, err
	}
	var out []volLandingMount
	for _, m := range ms {
		if m.Landing != "" && !m.ReadOnly {
			e := volLandingMount{MountID: m.MountID, Generation: m.Generation, CommitID: m.Landing}
			if v, ok := volLandingRecords.Load(fmt.Sprintf("%s/%d", m.MountID, m.Generation)); ok {
				rec := v.(vold.LandingRecord)
				e.L2Sha, e.L2Node = rec.Sha, rec.Node
			}
			out = append(out, e)
		}
	}
	return out, nil
}

// volAwaitLanded waits, within ctx and at most wait, until none of the
// sandbox's final commits is still landing. False when one still is (or
// the daemon could not be asked): the caller then publishes nothing that
// names them.
func volAwaitLanded(ctx context.Context, sandboxID string, wait time.Duration) bool {
	if _, ok := volLandingSandboxes.Load(sandboxID); !ok {
		return true
	}
	end := time.Now().Add(wait)
	for {
		ms, err := volLandingList(sandboxID)
		if err == nil && len(ms) == 0 {
			volLandingSandboxes.Delete(sandboxID)
			return true
		}
		if time.Now().After(end) || ctx.Err() != nil {
			log.Printf("[host-agent] %s: volume commits still landing after %s (%v): %v", sandboxID, wait, err, ms)
			return false
		}
		select {
		case <-ctx.Done():
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// volLandingWait bounds how long a stop-snap upload waits for the stop's
// landing commits before it gives up publishing its refs.
var volLandingWait = 2 * time.Minute
