package main

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestStopFreezeVerdicts(t *testing.T) {
	cases := []struct {
		err  error
		want stopQuiesce
	}{
		{nil, stopQuiesceFrozen},
		{errors.New("guest err: unknown op: fs_freeze"), stopQuiesceUnsupported},
		{errors.New("read unix @->/var/platinum/data/vms/sbx_x/vsock.sock: i/o timeout"), stopQuiesceRefused},
		{errors.New("guest err: FIFREEZE /: device or resource busy"), stopQuiesceRefused},
		{errors.New("dial guest: connection refused"), stopQuiesceRefused},
	}
	for _, c := range cases {
		if got := classifyStopFreeze(c.err); got != c.want {
			t.Errorf("classifyStopFreeze(%v) = %s, want %s", c.err, got, c.want)
		}
	}
}

// THE INCIDENT: a guest whose block I/O is dead never answers the freeze. That
// verdict is "refused", nothing is synced (sync would hang for the same
// reason), and the caller stops disk-only.
func TestStopFreezeRefusedDoesNotSync(t *testing.T) {
	synced := 0
	verdict, err := freezeGuestForStopSnapshotWith(
		func(map[string]any) error { return errors.New("read unix: i/o timeout") },
		func() { synced++ },
		func(time.Duration) { t.Fatal("no sleep on a hard failure") },
	)
	if verdict != stopQuiesceRefused || err == nil || synced != 0 {
		t.Fatalf("verdict=%s err=%v synced=%d", verdict, err, synced)
	}
}

// A backup may be holding the freeze at the instant the stop arrives (its hold
// is 15 s). The stop waits it out and takes its own freeze rather than
// snapshotting a filesystem that is about to thaw under it.
func TestStopFreezeWaitsOutABackupsFreeze(t *testing.T) {
	sends, slept := 0, time.Duration(0)
	verdict, err := freezeGuestForStopSnapshotWith(
		func(p map[string]any) error {
			sends++
			if p["op"] != "fs_freeze" || p["freeze_timeout_ms"] != stopFreezeHoldMs {
				t.Fatalf("unexpected payload %v", p)
			}
			if sends <= 2 {
				return errors.New("guest err: filesystem already frozen")
			}
			return nil
		},
		func() { t.Fatal("a frozen guest is not synced") },
		func(d time.Duration) { slept += d },
	)
	if verdict != stopQuiesceFrozen || err != nil || sends != 3 || slept != 8*time.Second {
		t.Fatalf("verdict=%s err=%v sends=%d slept=%s", verdict, err, sends, slept)
	}
}

func TestStopFreezeGivesUpOnAFreezeThatNeverClears(t *testing.T) {
	sends := 0
	verdict, err := freezeGuestForStopSnapshotWith(
		func(map[string]any) error { sends++; return errors.New("guest err: filesystem already frozen") },
		func() {},
		func(time.Duration) {},
	)
	if verdict != stopQuiesceRefused || err == nil || sends != 5 {
		t.Fatalf("verdict=%s err=%v sends=%d", verdict, err, sends)
	}
}

// A guest agent that predates fs_freeze keeps the old stop, plus a sync.
func TestStopFreezeUnsupportedAgentSyncsInstead(t *testing.T) {
	synced := 0
	verdict, _ := freezeGuestForStopSnapshotWith(
		func(map[string]any) error { return errors.New("guest err: unknown op: fs_freeze") },
		func() { synced++ },
		func(time.Duration) {},
	)
	if verdict != stopQuiesceUnsupported || synced != 1 {
		t.Fatalf("verdict=%s synced=%d", verdict, synced)
	}
}

// The flag rides in stop-meta.json so the resume — on this host or another —
// knows to thaw. Absent on a snapshot taken without a freeze, so an older
// agent's meta reads exactly as before.
func TestStopMetaCarriesFsFrozen(t *testing.T) {
	b, _ := json.Marshal(stopSnapMeta{IP: "10.0.0.1", FsFrozen: true})
	if !strings.Contains(string(b), `"fs_frozen":true`) {
		t.Fatalf("fs_frozen missing: %s", b)
	}
	var m stopSnapMeta
	if err := json.Unmarshal(b, &m); err != nil || !m.FsFrozen {
		t.Fatalf("round trip lost the flag: %v %+v", err, m)
	}
	b, _ = json.Marshal(stopSnapMeta{IP: "10.0.0.1"})
	if strings.Contains(string(b), "fs_frozen") {
		t.Fatalf("fs_frozen must be omitted when false: %s", b)
	}
}

// slowGuest is a guest whose disk drains dirty pages at rate bytes/s on a
// simulated clock. Its freeze RPC answers only if the flush FIFREEZE must do fits
// inside stopFreezeRPCTimeout — the prod failure: a guest with a lot of dirty data
// on a busy host disk is slow, not wedged, and the 10 s read gave up on it.
type slowGuest struct {
	t       time.Duration
	dirty   int64
	rate    int64 // bytes/s the guest's disk accepts; 0 = block I/O is dead
	syncing chan error
	syncs   int
}

func (g *slowGuest) now() time.Time { return time.Unix(0, 0).Add(g.t) }
func (g *slowGuest) sleep(d time.Duration) {
	g.t += d
	g.dirty -= g.rate * int64(d/time.Second)
	if g.dirty <= 0 {
		g.dirty = 0
		if g.syncing != nil {
			select {
			case g.syncing <- nil:
			default:
			}
		}
	}
}
func (g *slowGuest) readDirty() (int64, error) { return g.dirty, nil }
func (g *slowGuest) startSync() <-chan error {
	g.syncs++
	g.syncing = make(chan error, 1)
	return g.syncing
}
func (g *slowGuest) freeze(map[string]any) error {
	if g.rate == 0 || time.Duration(g.dirty/g.rate)*time.Second > stopFreezeRPCTimeout {
		return errors.New("read unix @->/run/platinum/vm/x/vsock.sock: i/o timeout")
	}
	g.dirty = 0
	return nil
}
func (g *slowGuest) preflush() stopPreflush {
	return preflushGuestForStopWith(g.readDirty, g.startSync, g.now, g.sleep)
}
func (g *slowGuest) stopFreeze() (stopQuiesce, error) {
	return freezeGuestForStopSnapshotWith(g.freeze, func() {}, g.sleep)
}

// The prod case (2026-10-13: up to 33 such stops per host per day): 2 GiB dirty on
// a host disk that drains this guest at 50 MiB/s is a 41 s flush. The freeze alone
// times out and the stop discards the RAM; flushed first, the same guest freezes.
func TestStopSlowFlushingGuestKeepsItsRAM(t *testing.T) {
	before := &slowGuest{dirty: 2 << 30, rate: 50 << 20}
	if v, _ := before.stopFreeze(); v != stopQuiesceRefused {
		t.Fatalf("freeze alone on a 41 s flush: verdict=%s, want refused (the bug this pre-flush fixes)", v)
	}

	g := &slowGuest{dirty: 2 << 30, rate: 50 << 20}
	pf := g.preflush()
	if pf.Outcome != "flushed" || pf.DirtyBefore != 2<<30 || pf.DirtyAfter != 0 || g.syncs != 1 {
		t.Fatalf("pre-flush %+v syncs=%d", pf, g.syncs)
	}
	if pf.Elapsed > stopPreflushMax {
		t.Fatalf("pre-flush took %s, over its %s budget", pf.Elapsed, stopPreflushMax)
	}
	if v, err := g.stopFreeze(); v != stopQuiesceFrozen || err != nil {
		t.Fatalf("freeze after pre-flush: verdict=%s err=%v, want frozen", v, err)
	}
}

// A guest whose block I/O is dead makes no progress: the pre-flush gives up after
// the stall window, not the full budget, and the freeze still refuses it — that
// guest keeps its disk-only stop, only a few seconds later.
func TestStopPreflushAbandonsADeadGuestQuickly(t *testing.T) {
	g := &slowGuest{dirty: 2 << 30, rate: 0}
	pf := g.preflush()
	if pf.Outcome != "stalled" {
		t.Fatalf("outcome %s, want stalled", pf.Outcome)
	}
	if pf.Elapsed < stopPreflushStall || pf.Elapsed > stopPreflushStall+2*stopPreflushPoll {
		t.Fatalf("gave up after %s, want ~%s", pf.Elapsed, stopPreflushStall)
	}
	if v, _ := g.stopFreeze(); v != stopQuiesceRefused {
		t.Fatalf("dead guest verdict=%s, want refused", v)
	}
}

// A guest that is still flushing at the budget is cut off there: the stop's
// control-plane slack (120 s) must still hold the freeze, pause and snapshot.
func TestStopPreflushIsBounded(t *testing.T) {
	g := &slowGuest{dirty: 20 << 30, rate: 50 << 20}
	pf := g.preflush()
	if pf.Outcome != "timeout" || pf.Elapsed < stopPreflushMax || pf.Elapsed > stopPreflushMax+stopPreflushPoll {
		t.Fatalf("pre-flush %+v, want timeout at %s", pf, stopPreflushMax)
	}
}

// The common stop has little dirty data: no sync, one meminfo read, and a guest
// whose meminfo cannot be read is left to the freeze exactly as before.
func TestStopPreflushSkipsWhatTheFreezeCanFlush(t *testing.T) {
	g := &slowGuest{dirty: 32 << 20, rate: 50 << 20}
	if pf := g.preflush(); pf.Outcome != "skipped" || g.syncs != 0 || pf.Elapsed != 0 {
		t.Fatalf("pre-flush %+v syncs=%d", pf, g.syncs)
	}
	pf := preflushGuestForStopWith(
		func() (int64, error) { return 0, errors.New("guest vsock unreachable") },
		func() <-chan error { t.Fatal("no sync when dirty is unreadable"); return nil },
		g.now, func(time.Duration) { t.Fatal("no wait when dirty is unreadable") })
	if pf.Outcome != "unreadable" {
		t.Fatalf("outcome %s, want unreadable", pf.Outcome)
	}
}

// On a saturated host one meminfo read can miss its deadline while the flush is fine: that
// read is no verdict, and the flush still completes. Two misses in a row hand the guest to
// the freeze at once instead of holding the stop for the whole budget.
func TestStopPreflushRidesOutOneSlowRead(t *testing.T) {
	g := &slowGuest{dirty: 1 << 30, rate: 100 << 20}
	reads := 0
	flaky := func() (int64, error) {
		reads++
		if reads == 3 {
			g.sleep(5 * time.Second) // the read that timed out
			return 0, errors.New("read unix: i/o timeout")
		}
		return g.readDirty()
	}
	if pf := preflushGuestForStopWith(flaky, g.startSync, g.now, g.sleep); pf.Outcome != "flushed" {
		t.Fatalf("one slow read: %+v, want flushed", pf)
	}

	dead := &slowGuest{dirty: 1 << 30, rate: 100 << 20}
	n := 0
	gone := func() (int64, error) {
		if n++; n == 1 {
			return dead.readDirty()
		}
		dead.sleep(5 * time.Second)
		return 0, errors.New("guest vsock unreachable")
	}
	pf := preflushGuestForStopWith(gone, dead.startSync, dead.now, dead.sleep)
	if pf.Outcome != "unreadable" || pf.Elapsed > 15*time.Second {
		t.Fatalf("agent gone: %+v, want unreadable within ~12 s", pf)
	}
}
