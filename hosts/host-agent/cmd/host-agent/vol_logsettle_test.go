package main

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// settleRig makes the settle waits short and counts the syncs it runs; atHead
// says whether a sync leaves the mount at head.
func logSettleRig(t *testing.T, atHead func(n int64) bool) *atomic.Int64 {
	t.Helper()
	prevAfter, prevMax, prevSpread, prevRun := volLogSettleAfter, volLogSettleMax, volLogSettleSpread, volSyncRetryRun
	volLogSettleAfter, volLogSettleMax, volLogSettleSpread = 40*time.Millisecond, 80*time.Millisecond, 20*time.Millisecond
	var n atomic.Int64
	volSyncRetryRun = func(_, m string) {
		start := time.Now()
		if atHead(n.Add(1)) {
			volSyncAtHead(m, start)
		}
	}
	t.Cleanup(func() {
		volLogSettleAfter, volLogSettleMax, volLogSettleSpread, volSyncRetryRun = prevAfter, prevMax, prevSpread, prevRun
	})
	return &n
}

func waitSettleDone(t *testing.T, mount string) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		volLogSettleMu.Lock()
		_, owed := volLogSettles[mount]
		volLogSettleMu.Unlock()
		if !owed {
			return
		}
	}
	t.Fatal("the settle never ended")
}

func TestVolLogRunOwesSettle(t *testing.T) {
	for _, c := range []struct {
		total map[string]int
		want  bool
	}{
		{map[string]int{}, false},
		{map[string]int{"applied": 1}, true}, // the guest changed: the case head never sees again
		{map[string]int{"kept": 1}, true},
		{map[string]int{"skipped": 2, "notLive": 2}, false},
		{map[string]int{"skipped": 3, "notLive": 2}, true},
		{map[string]int{"dropped": 1}, true},
	} {
		if got := volLogRunOwesSettle(c.total); got != c.want {
			t.Errorf("volLogRunOwesSettle(%v) = %v, want %v", c.total, got, c.want)
		}
	}
}

// A run that changed the guest after the mount's last sync: the mount is
// synced once its log is quiet, once.
func TestVolLogSettleSyncsOnceQuiet(t *testing.T) {
	const mount = "vm_settle_once"
	n := logSettleRig(t, func(int64) bool { return true })
	t.Cleanup(func() { volLogSettle("", mount, false) })
	volSyncAtHead(mount, time.Now().Add(-time.Minute)) // the sync before the run
	volLogSettle("sbx", mount, true)
	time.Sleep(20 * time.Millisecond)
	volLogSettle("sbx", mount, true) // another run before the wait is over: it starts again
	t0 := time.Now()
	waitSettleDone(t, mount)
	if got := n.Load(); got != 1 {
		t.Fatalf("%d syncs, want 1", got)
	}
	if d := time.Since(t0); d < 30*time.Millisecond {
		t.Fatalf("synced %s after the last run, want the quiet wait", d)
	}
	time.Sleep(150 * time.Millisecond)
	if got := n.Load(); got != 1 {
		t.Fatalf("%d syncs once settled, want 1", got)
	}
}

// A sync that started after the run ended and reached head (the control
// plane's, after the writer's merge) settles it: no sync of its own.
func TestVolLogSettleSkipsWhenALaterSyncReachedHead(t *testing.T) {
	const mount = "vm_settle_skip"
	n := logSettleRig(t, func(int64) bool { return true })
	t.Cleanup(func() { volLogSettle("", mount, false) })
	volLogSettle("sbx", mount, true)
	time.Sleep(time.Millisecond)
	volSyncAtHead(mount, time.Now())
	time.Sleep(150 * time.Millisecond)
	waitSettleDone(t, mount)
	if got := n.Load(); got != 0 {
		t.Fatalf("%d syncs, want none", got)
	}
}

// A sync at head that started before the run ended does not hold what the
// run did: the settle still syncs.
func TestVolLogSettleASyncFromBeforeTheRunDoesNotCount(t *testing.T) {
	const mount = "vm_settle_before"
	n := logSettleRig(t, func(int64) bool { return true })
	t.Cleanup(func() { volLogSettle("", mount, false) })
	started := time.Now()
	volLogSettle("sbx", mount, true)
	volSyncAtHead(mount, started) // ran while the run applied, reported head after it
	waitSettleDone(t, mount)
	if got := n.Load(); got != 1 {
		t.Fatalf("%d syncs, want 1", got)
	}
}

// A settle sync that does not reach head (failed, behind, coalesced into an
// older one) is tried again until one does: nothing else would sync a mount
// the control plane holds at head.
func TestVolLogSettleRetriesUntilAtHead(t *testing.T) {
	const mount = "vm_settle_retry"
	n := logSettleRig(t, func(n int64) bool { return n >= 3 })
	t.Cleanup(func() { volLogSettle("", mount, false) })
	volLogSettle("sbx", mount, true)
	waitSettleDone(t, mount)
	if got := n.Load(); got != 3 {
		t.Fatalf("%d syncs, want 3 (two short of head, then at head)", got)
	}
}

// A mount that ended drops what it was owed.
func TestVolLogSettleDroppedWhenTheMountEnds(t *testing.T) {
	const mount = "vm_settle_gone"
	n := logSettleRig(t, func(int64) bool { return true })
	volLogSettle("sbx", mount, true)
	volLogSettle("sbx", mount, false)
	time.Sleep(150 * time.Millisecond)
	if got := n.Load(); got != 0 {
		t.Fatalf("%d syncs of an ended mount, want none", got)
	}
}

// After a host agent restart, a mount whose log cursor moved lately is owed
// a settle; one long quiet, or a sub_path mount (the log never applies to
// it), is not.
func TestVolLogSettleStartup(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	n := logSettleRig(t, func(int64) bool { return true })
	write := func(mount string, age time.Duration) {
		p := volLogCursorPath(mount)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(`{"cursor":7}`), 0o600); err != nil {
			t.Fatal(err)
		}
		at := time.Now().Add(-age)
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
	}
	write("vm_recent", time.Minute)
	write("vm_old", 2*volLogSettleRecent)
	write("vm_sub", time.Minute)
	mi := func(id, sub string) vold.MountInfo {
		m := vold.MountInfo{}
		m.MountID, m.SandboxID, m.SubPath = id, "sbx_"+id, sub
		return m
	}
	t.Cleanup(func() {
		for _, m := range []string{"vm_recent", "vm_old", "vm_sub", "vm_none"} {
			volLogSettle("", m, false)
		}
	})
	volLogSettleStartup([]vold.MountInfo{mi("vm_recent", ""), mi("vm_old", ""), mi("vm_sub", "pkg"), mi("vm_none", "")})
	waitSettleDone(t, "vm_recent")
	if got := n.Load(); got != 1 {
		t.Fatalf("%d settle syncs after a restart, want 1 (the mount the log applied to lately)", got)
	}
}

// A sync that applied its head drops the entries a run put off that the
// mount's runs had read when the sync started (by seq, never by clock), and
// keeps those read since and those of other mounts.
func TestVolLogDropSuperseded(t *testing.T) {
	const mount, other = "vm_drop_superseded", "vm_drop_other"
	eff := func(first, last int64) *volLogEff {
		return &volLogEff{volLogEntry: volLogEntry{Seq: last, Path: "f", Op: "put"}, first: first, last: last}
	}
	volLogMu.Lock()
	volLogPending[mount] = []*volLogEff{eff(1, 3), eff(4, 12), eff(9, 10), eff(11, 11)}
	volLogPending[other] = []*volLogEff{eff(1, 2)}
	volLogMu.Unlock()
	t.Cleanup(func() {
		volLogMu.Lock()
		delete(volLogPending, mount)
		delete(volLogPending, other)
		volLogMu.Unlock()
	})
	if n := volLogDropSuperseded(mount, 0); n != 0 {
		t.Fatalf("dropped %d with no read mark", n)
	}
	if n := volLogDropSuperseded(mount, 11); n != 3 {
		t.Fatalf("dropped %d, want 3", n)
	}
	volLogMu.Lock()
	var left []int64
	for _, e := range volLogPending[mount] {
		left = append(left, e.last)
	}
	nOther := len(volLogPending[other])
	volLogMu.Unlock()
	if len(left) != 1 || left[0] != 12 || nOther != 1 {
		t.Fatalf("left %v (other %d), want [12] (folded past the mark) and the other mount's untouched", left, nOther)
	}
	if n := volLogDropSuperseded("vm_none", 11); n != 0 {
		t.Fatalf("dropped %d of a mount with nothing put off", n)
	}
}

// The head a sync applied is what the mount's log reads name, until the
// mount closes.
func TestVolSyncAppliedHead(t *testing.T) {
	const mount = "vm_applied_head"
	out := map[string]any{}
	volSyncApplied(out, "vc_earlier", true)
	if out["appliedCommitId"] != nil {
		t.Fatalf("an earlier head's image named as applied: %v", out)
	}
	volSyncApplied(out, "vc_head", false)
	if out["appliedCommitId"] != "vc_head" {
		t.Fatalf("out = %v", out)
	}
	volSyncNoteApplied(mount, "vc_head")
	if h := volLogAppliedHead(mount); h != "vc_head" {
		t.Fatalf("applied head %q", h)
	}
	volLogSettleForget(mount)
	if h := volLogAppliedHead(mount); h != "" {
		t.Fatalf("a closed mount still names %q", h)
	}
}
