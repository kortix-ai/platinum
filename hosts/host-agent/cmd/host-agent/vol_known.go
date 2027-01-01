package main

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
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
	// volKnownUnsure: a mount's state could not be read at the seeding, so any
	// sandbox may be the one that it belongs to, until the daemon has listed
	// what it holds.
	volKnownUnsure bool
	// volNodesSeen: volNodes of each sandbox at its last look, until the daemon has
	// listed what it holds.
	volNodesSeen = map[string][]string{}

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
	return seq, ok || volKnownUnsure
}

// volKnowListed takes a list of all the daemon's mounts for what the seeding
// could not read.
func volKnowListed(ms []vold.MountInfo) {
	volKnownMu.Lock()
	unsure := volKnownUnsure
	clear(volNodesSeen)
	volKnownMu.Unlock()
	if !unsure {
		return
	}
	for _, m := range ms {
		volNoteSandbox(m.SandboxID)
	}
	volKnownMu.Lock()
	volKnownUnsure = false
	volKnownMu.Unlock()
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
// names.
func volSeedKnownFromDisk() {
	unread := volEachStateOnDisk(func(b []byte) error {
		var st struct {
			SandboxID string `json:"sandboxId"`
		}
		if err := json.Unmarshal(b, &st); err != nil {
			return err
		}
		volNoteSandbox(st.SandboxID)
		return nil
	})
	volKnownMu.Lock()
	volKnownUnsure = len(unread) > 0
	volKnownMu.Unlock()
}

// volNodes are the device nodes in a sandbox's jail, "<mount>.g<generation>"
// (vold.DeviceNames): the daemon makes one for each mount it opens, and takes it away as it
// closes the mount. A jail can go with its VM before the volumes close: the nodes are then
// those of the last look.
func volNodes(sandboxID string) []string {
	ents, err := os.ReadDir(filepath.Join(jailDirFor(sandboxID), "vol"))
	volKnownMu.Lock()
	defer volKnownMu.Unlock()
	if err != nil {
		return volNodesSeen[sandboxID]
	}
	nodes := make([]string, len(ents))
	for i, e := range ents {
		nodes[i] = e.Name()
	}
	volNodesSeen[sandboxID] = nodes
	return nodes
}

// volEachStateOnDisk hands read the state of every mount the daemon keeps
// (data/vol/mounts/<mount>/<gen>/state.json). It reads files only, so it works
// with the daemon down or wedged. unread are the files and folders that are there and
// cannot be read: they do not say which sandbox they belong to.
func volEachStateOnDisk(read func(b []byte) error) (unread []string) {
	look := func(path string, err error) bool {
		if err != nil && !os.IsNotExist(err) {
			log.Printf("[host-agent] volumes: %s cannot be read, there may be mounts that this host does not see: %v", path, err)
			unread = append(unread, path)
		}
		return err == nil
	}
	list := func(dir string) (sub []string) {
		ents, err := os.ReadDir(dir)
		look(dir, err)
		for _, e := range ents {
			if e.IsDir() {
				sub = append(sub, filepath.Join(dir, e.Name()))
			}
		}
		return sub
	}
	for _, mount := range list(filepath.Join(volDataDir(), "mounts")) {
		for _, gen := range list(mount) {
			p := filepath.Join(gen, "state.json")
			if b, err := os.ReadFile(p); look(p, err) {
				look(p, read(b))
			}
		}
	}
	return unread
}
