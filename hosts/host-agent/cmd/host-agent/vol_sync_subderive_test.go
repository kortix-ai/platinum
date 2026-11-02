package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A sub_path mount's sync under a head that moves on every read and whose
// folder image is always still being derived (prod 2026-11-03: 743 head
// reads of one mount answered 503 over 83 minutes, each sync retrying for
// 15 s and then deferring). The head read names the commit the mount shows,
// and the control plane answers at once: an earlier head's image that
// contains it, which the sync applies, or "deriving", which ends the sync
// with no retry of the host's own (the CP sends the next sync when the
// folder's image lands). The sync is never held on the derivation and never
// loops on it.
func TestVolSyncNeverWaitsOnASubPathDerive(t *testing.T) {
	prevRun := volSyncRetryRun
	var retries atomic.Int32
	volSyncRetryRun = func(string, string) { retries.Add(1) }
	t.Cleanup(func() { volSyncRetryRun = prevRun })

	rig := newSettleRig(t, "sbx_subderive", "vm_subderive", false)
	var reads, noFrom atomic.Int32
	var move atomic.Int32 // the head moves on every read
	var lastRead atomic.Int64
	rig.head = func(w http.ResponseWriter, r *http.Request, waitMs int) {
		reads.Add(1)
		lastRead.Store(time.Now().UnixNano())
		n := move.Add(1)
		head := fmt.Sprintf("vc_head%03d", n)
		from := r.URL.Query().Get("from")
		if from == "" {
			// What an older control plane answers: the 503 a host retried.
			noFrom.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			fmt.Fprint(w, volDerivingBody)
			return
		}
		if from != "vc_base" {
			t.Errorf("from = %q, want the commit the mount shows (vc_base)", from)
		}
		if n%2 == 0 {
			// An earlier head's image of the folder that holds the mount's
			// commit; its index is the mount's, so the sync has nothing to
			// write and ends at that commit.
			_ = json.NewEncoder(w).Encode(vold.HeadResp{Head: vold.CommitRef{CommitID: "vc_older", ImageSha: "x", IndexSha: "b", SubPath: "proj"},
				Behind: true, HeadCommitID: head})
			return
		}
		_ = json.NewEncoder(w).Encode(vold.HeadResp{Deriving: true, HeadCommitID: head})
	}
	for i := 0; i < 8; i++ {
		before := reads.Load()
		r := rig.sync(t)
		// From the head read on (the rig's commit step spends 3 s on a guest
		// it does not have), the sync ends at once.
		if d := time.Since(time.Unix(0, lastRead.Load())); d > time.Second {
			t.Fatalf("sync %d ended %v after its head read: held on the derivation", i, d)
		}
		if n := reads.Load() - before; n != 1 {
			t.Fatalf("sync %d read head %d times", i, n)
		}
		switch r["deferred"] {
		case "deriving":
			if r["mountedCommitId"] != nil {
				t.Fatalf("sync %d = %v", i, r)
			}
		case nil:
			if r["mountedCommitId"] != "vc_older" || r["headCommitId"] == nil {
				t.Fatalf("sync %d = %v, want it caught up to vc_older with head named", i, r)
			}
		default:
			t.Fatalf("sync %d = %v, want applied or deferred=deriving", i, r)
		}
	}
	if noFrom.Load() != 0 {
		t.Fatalf("%d head reads did not name the mount's commit", noFrom.Load())
	}
	// One head read per sync: no 503 retry loop inside a read.
	if got := reads.Load(); got != 8 {
		t.Fatalf("%d head reads for 8 syncs", got)
	}
	// And no deferral loop of the host's own: the CP sends the next sync.
	volSyncRetryMu.Lock()
	pending := volSyncRetries[rig.mount]
	volSyncRetryMu.Unlock()
	if pending != nil || retries.Load() != 0 {
		t.Fatalf("the host scheduled its own retry (pending=%v ran=%d)", pending != nil, retries.Load())
	}
	if d, again := volSyncDeferred(fmt.Errorf("sync: head: %w", errVolHeadDerivingQueued)); d != "deriving" || again {
		t.Fatalf("deferred=%q again=%v, want deriving/false", d, again)
	}
}

// An older control plane ignores from and answers 503 while it derives: the
// sync behaves as before (waits the read's budget, then defers and retries).
func TestVolSyncSubPathDeriveOldControlPlane(t *testing.T) {
	prevRun := volSyncRetryRun
	volSyncRetryRun = func(string, string) {}
	t.Cleanup(func() { volSyncRetryRun = prevRun })
	prevB, prevD, prevM := volHeadDeriveBudget, volHeadDeriveDelay, volHeadDeriveMax
	volHeadDeriveBudget, volHeadDeriveDelay, volHeadDeriveMax = 200*time.Millisecond, 10*time.Millisecond, 20*time.Millisecond
	t.Cleanup(func() { volHeadDeriveBudget, volHeadDeriveDelay, volHeadDeriveMax = prevB, prevD, prevM })

	rig := newSettleRig(t, "sbx_subderive_old", "vm_subderive_old", false)
	rig.head = func(w http.ResponseWriter, r *http.Request, waitMs int) {
		w.WriteHeader(http.StatusServiceUnavailable)
		fmt.Fprint(w, volDerivingBody)
	}
	if r := rig.sync(t); r["deferred"] != "deriving" {
		t.Fatalf("sync = %v, want deferred=deriving", r)
	}
}

// Against an earlier head's image (Behind), a record of what the log applied
// never runs out: that image may predate the writer's commit the log applied
// ahead of it, however long ago, and taking it would roll the file back (or
// remove it) until the next sync. Against the head, the record runs out at
// volLogHoldFor as before. The same for a read-only view (volViewOwed).
func TestVolLogHoldNeverRunsOutAgainstAnEarlierImage(t *testing.T) {
	const mount = "vm_logbehind"
	t.Cleanup(func() { volLogMu.Lock(); delete(volLogRecs, mount); volLogMu.Unlock() })
	older := volimg.VidOf("vc_01M3WFYCJCNZN6Z7P83HT1FEPW")
	logged := volimg.VidOf("vc_01M3WG2Y0J81Q8ZQ5J0Y3W8C2B")
	now := time.Now()
	note := func() {
		volLogNote(mount, map[string]volLogRec{
			"put": {op: "put", vid: logged, at: now.Add(-2 * volLogHoldFor)},
			"del": {op: "del", vid: older, at: now.Add(-2 * volLogHoldFor)},
		})
	}
	changes := func() []volimg.Change {
		return []volimg.Change{{Path: "put", M: logFile("put", older)}, {Path: "del", M: logFile("del", older)}}
	}
	note()
	if out, held := volLogHoldBack(mount, changes(), volLogHoldClock(now, true)); held != 2 || len(out) != 0 {
		t.Fatalf("behind: held %d, applied %d; want both held", held, len(out))
	}
	if _, ok := volLogRecFor(mount, "put"); !ok {
		t.Fatal("the record went against an earlier image")
	}
	// A view's catch-up keeps them waiting too, instead of bringing the
	// paths to the earlier image's state.
	idx := testLogIndex(t, logFile("del", older), logFile("put", older))
	owed, settled, waiting, err := volViewOwed(context.Background(), mount, idx, nil, volLogHoldClock(now, true))
	if err != nil || len(owed) != 0 || len(settled) != 0 || waiting != 2 {
		t.Fatalf("view behind: owed=%d settled=%d waiting=%d err=%v; want 2 waiting", len(owed), len(settled), waiting, err)
	}
	if out, held := volLogHoldBack(mount, changes(), volLogHoldClock(now, false)); held != 0 || len(out) != 2 {
		t.Fatalf("at head: held %d, applied %d; want the run-out records applied", held, len(out))
	}
}
