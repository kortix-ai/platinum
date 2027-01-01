package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

// The sandboxes this agent knows may have volume mounts. Stop, delete,
// restore and a failed start ask the daemon for a sandbox's mounts only when
// it is listed here: a sandbox without volumes never waits on the daemon, so
// a wedged daemon cannot slow its lifecycle.
//
// The set is a superset. A sandbox is noted before any device of it opens,
// seeded at startup from the daemon's durable mount state (so an agent
// restart cannot lose a mount that still needs its final commit), and
// dropped only when the daemon answers that it holds nothing for it, open or
// closed.
var (
	volKnownMu  sync.Mutex
	volKnown    = map[string]uint64{}
	volKnownSeq uint64

	// volDaemonSlow is set when a mount listing failed, and cleared when
	// one succeeds: while it is set, a volume sandbox's lifecycle waits at
	// most volListSlow on the daemon instead of volListBudget.
	volDaemonSlow atomic.Bool
)

const (
	volListBudget = 10 * time.Second
	volListSlow   = time.Second
)

// volNoteSandbox records that sandboxID may have volume mounts. Called before
// a device of it opens.
func volNoteSandbox(sandboxID string) {
	if sandboxID == "" {
		return
	}
	volKnownMu.Lock()
	volKnownSeq++
	volKnown[sandboxID] = volKnownSeq
	volKnownMu.Unlock()
}

// volKnownMark is the sandbox's mark, and whether it is listed.
func volKnownMark(sandboxID string) (uint64, bool) {
	volKnownMu.Lock()
	defer volKnownMu.Unlock()
	seq, ok := volKnown[sandboxID]
	return seq, ok
}

func volMayHaveMounts(sandboxID string) bool {
	_, ok := volKnownMark(sandboxID)
	return ok
}

// volForget drops the sandbox once the daemon held nothing for it, unless a
// device was opened for it since the listing began (its mark moved).
func volForget(sandboxID string, mark uint64) {
	volKnownMu.Lock()
	if volKnown[sandboxID] == mark {
		delete(volKnown, sandboxID)
	}
	volKnownMu.Unlock()
}

// volListTimeout bounds one mount listing: short once the daemon has failed
// to answer, so a volume sandbox's lifecycle fails fast instead of hanging.
func volListTimeout() time.Duration {
	if volDaemonSlow.Load() {
		return volListSlow
	}
	return volListBudget
}

// volSeedKnownFromDisk notes every sandbox the daemon's durable mount state
// names (data/vol/mounts/<mount>/<gen>/state.json). It reads files only, so
// it works with the daemon down or wedged.
func volSeedKnownFromDisk() {
	paths, _ := filepath.Glob(filepath.Join(volDataDir(), "mounts", "*", "*", "state.json"))
	for _, p := range paths {
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var st struct {
			SandboxID string `json:"sandboxId"`
		}
		if json.Unmarshal(b, &st) == nil {
			volNoteSandbox(st.SandboxID)
		}
	}
}
