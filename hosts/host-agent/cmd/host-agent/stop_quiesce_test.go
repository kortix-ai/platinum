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
