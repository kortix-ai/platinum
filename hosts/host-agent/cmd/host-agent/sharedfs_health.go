package main

// Shared-volume health in the heartbeat (sharedfsHealth), for alert-cron
// (apps/api/src/sharedfsHealth.ts). The supervisor (sharedfs.go) measures it
// on every reconcile, every 30 s:
//
//   restarts   clients started again for a volume this agent had already
//              started or found serving, in the last hour: one that keeps
//              exiting is started again every 30 s, a restart loop.
//   unmounted  volumes an attachment names whose serving client has not been
//              mounted for over a minute: its sandboxes' mounts serve nothing.
//   hung       volumes whose client is mounted and has left a question
//              without an answer for over a minute, although metad can be
//              reached: whoever touches such a mount waits.
//   lost       acknowledged ops a client recorded as never applied (client2
//              loss.go: <cache>/lost/*.jsonl, one line per op) in records
//              written in the last 24 h.
//   metadUp    a TCP connect to one of PT_SHAREDFS_METAD answered.

import (
	"bytes"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	sharedfsRestartWindow = time.Hour
	sharedfsDownGrace     = time.Minute
	sharedfsLostWindow    = 24 * time.Hour
)

var (
	sharedfsHealthMu sync.Mutex
	// volumes this agent started or found serving (a later start is a restart)
	sharedfsSeen = map[string]bool{}
	// when each restart happened, in the window
	sharedfsRestarts []time.Time
	// wanted volumes not mounted, since when
	sharedfsDownSince = map[string]time.Time{}
	// the last measurement, for the heartbeat; nil before the first
	sharedfsHealthLast map[string]any
)

// sharedfsNoteStart records a start of the volume's serving client.
func sharedfsNoteStart(volumeID string) {
	sharedfsHealthMu.Lock()
	defer sharedfsHealthMu.Unlock()
	if sharedfsSeen[volumeID] {
		sharedfsRestarts = append(sharedfsRestarts, time.Now())
	}
	sharedfsSeen[volumeID] = true
}

// sharedfsNoteStopped forgets a volume whose clients this agent stopped on
// purpose (its last attachment left): the next start is a fresh one, not a
// restart. A sandbox resume detaches and reattaches its share, which stops and
// starts the client within a second.
func sharedfsNoteStopped(volumeID string) {
	sharedfsHealthMu.Lock()
	delete(sharedfsSeen, volumeID)
	sharedfsHealthMu.Unlock()
}

// sharedfsNoteServing records a client found mounted or still mounting.
func sharedfsNoteServing(volumeID string) {
	sharedfsHealthMu.Lock()
	sharedfsSeen[volumeID] = true
	sharedfsHealthMu.Unlock()
}

// sharedfsMeasure takes the measurement after a reconcile of want.
func sharedfsMeasure(want map[string]bool) {
	now := time.Now()
	sharedfsHealthMu.Lock()
	keep := sharedfsRestarts[:0]
	for _, t := range sharedfsRestarts {
		if now.Sub(t) < sharedfsRestartWindow {
			keep = append(keep, t)
		}
	}
	sharedfsRestarts = keep
	restarts := len(keep)
	unmounted := 0
	for v := range sharedfsDownSince {
		if !want[v] {
			delete(sharedfsDownSince, v)
		}
	}
	for v := range want {
		if sharedfsMounted(sharedfsRoot(v)) {
			delete(sharedfsDownSince, v)
			sharedfsSeen[v] = true
			continue
		}
		since, ok := sharedfsDownSince[v]
		if !ok {
			sharedfsDownSince[v] = now
		} else if now.Sub(since) >= sharedfsDownGrace {
			unmounted++
		}
	}
	sharedfsHealthMu.Unlock()
	up := sharedfsMetadUp(sharedfsMetad)
	hung := 0
	if up {
		for v := range want {
			// No wait for the answer: the next measurement finds the question
			// still open.
			if _, answered, since := sharedfsAsk(sharedfsRoot(v), 0); !answered && now.Sub(since) >= sharedfsDownGrace {
				hung++
			}
		}
	}
	h := map[string]any{
		"restarts":  restarts,
		"unmounted": unmounted,
		"hung":      hung,
		"serving":   len(want),
		"lost":      sharedfsLostOps(filepath.Join(dataRoot, "sharedfs"), now.Add(-sharedfsLostWindow)),
		"metadUp":   up,
		"at":        now.Unix(),
	}
	sharedfsHealthMu.Lock()
	sharedfsHealthLast = h
	sharedfsHealthMu.Unlock()
}

// sharedfsHealthBeat is the last measurement (nil before the first).
func sharedfsHealthBeat() map[string]any {
	sharedfsHealthMu.Lock()
	defer sharedfsHealthMu.Unlock()
	return sharedfsHealthLast
}

// sharedfsLostOps counts the ops in loss records modified since `since`,
// in both slots of every volume under root.
func sharedfsLostOps(root string, since time.Time) int {
	n := 0
	for _, pat := range []string{"*/cache/lost/*.jsonl", "*/" + sharedfsSlotB + "/cache/lost/*.jsonl"} {
		files, _ := filepath.Glob(filepath.Join(root, pat))
		for _, f := range files {
			st, err := os.Stat(f)
			if err != nil || st.ModTime().Before(since) {
				continue
			}
			b, err := os.ReadFile(f)
			if err != nil {
				continue
			}
			n += bytes.Count(b, []byte{'\n'})
		}
	}
	return n
}

// sharedfsMetadUp: a TCP connect to one of the metad addresses succeeds.
func sharedfsMetadUp(list string) bool {
	for _, a := range strings.Split(list, ",") {
		if a = strings.TrimSpace(a); a == "" {
			continue
		}
		c, err := net.DialTimeout("tcp", a, 2*time.Second)
		if err == nil {
			c.Close()
			return true
		}
	}
	return false
}
