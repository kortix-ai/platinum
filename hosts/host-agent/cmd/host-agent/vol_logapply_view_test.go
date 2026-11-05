package main

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func viewTestVid(b byte) [16]byte { return [16]byte{0x01, b} }

func viewTestIndex(t *testing.T, st volimg.BlockStore, files map[string][16]byte) *volimg.Index {
	t.Helper()
	ops := []volimg.EntryOp{{Entry: &volimg.Entry{Path: "", Type: volimg.TypeDir, Mode: 0o40755}}}
	ino := uint64(10)
	for p, vid := range files {
		ino++
		ops = append(ops, volimg.EntryOp{Entry: &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Size: 1, Vid: vid, Ino: ino, MtimeNs: int64(ino) * 1e9}})
	}
	x, err := volimg.WriteIndex(context.Background(), st, "org", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	return x
}

// A view applies an entry only over a version the entry's writer started
// from: never over one the log already brought further, and never where it
// cannot tell what the view holds.
func TestVolViewLogExactBase(t *testing.T) {
	ctx := context.Background()
	const mountID = "mnt_viewlog_base"
	v1, v2, v3, v4 := viewTestVid(1), viewTestVid(2), viewTestVid(3), viewTestVid(4)
	shown := viewTestIndex(t, volimg.NewMemStore(), map[string][16]byte{"f": v1, "g": v1})
	fe, _, _ := shown.Lookup(ctx, "f")
	untouched := volLocal{exists: true, size: 1, ino: fe.Ino, mtimeNs: fe.MtimeNs, raw: "1|11|regular file|x"}
	logged := volLocal{exists: true, size: 1, ino: 99, mtimeNs: 5, raw: "1|99|regular file|y"}
	done := map[string]volSyncedFile{"g": {vid: v3, raw: logged.raw}}
	eff := func(p string, vid [16]byte, bases ...[16]byte) *volLogEff {
		e := &volLogEff{volLogEntry: volLogEntry{Path: p, Op: "put", Vid: volimg.VidString(vid)}, bases: map[string]bool{}}
		for _, b := range bases {
			e.bases[volimg.VidString(b)] = true
		}
		return e
	}
	for _, tc := range []struct {
		name        string
		e           *volLogEff
		local       volLocal
		apply, kept bool
	}{
		{"the shown version, untouched", eff("f", v2, v1), untouched, true, false},
		{"the shown version, changed under it (a part-way catch-up)", eff("f", v2, v1), logged, false, true},
		{"over the log's own copy", eff("g", v4, v3), logged, true, false},
		{"an older entry never goes over the log's newer copy", eff("g", v2, v1), logged, false, true},
		{"the log's copy, no longer as written", eff("g", v4, v3), untouched, false, true},
		{"already there", eff("g", v3, v2), logged, false, false},
	} {
		cur, known := volLogCurOf(ctx, mountID, shown, done, tc.e.Path, tc.local)
		apply, kept := volLogOverBase(tc.e, cur, known, tc.local)
		if apply != tc.apply || kept != tc.kept {
			t.Errorf("%s: apply=%v kept=%v, want %v %v", tc.name, apply, kept, tc.apply, tc.kept)
		}
	}
}

// A view's catch-up holds a log-applied path back while head lags, keeps
// the record (across a host agent restart) after its commit moved past the
// path, and brings the path to head once head has the version, or the
// record runs out, even when no later diff names it.
func TestVolViewLogHoldsBackThenConverges(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev })
	ctx := context.Background()
	const mountID = "mnt_viewlog_conv"
	t.Cleanup(func() { volViewLogForget(mountID) })
	mi := vold.MountInfo{}
	mi.MountID, mi.Generation = mountID, 3
	if volViewLogOf(mi) == nil {
		t.Fatal("no view state")
	}
	v2, v3 := viewTestVid(2), viewTestVid(3)
	st := volimg.NewMemStore()
	lagging := viewTestIndex(t, st, map[string][16]byte{"p": v2})
	caught := viewTestIndex(t, st, map[string][16]byte{"p": v3})
	pe, _, _ := lagging.Lookup(ctx, "p")

	// The log put v3 at p.
	if err := volViewLogRecord(mountID, mi.Generation, []vold.AdoptEntry{{Path: "p", Vid: volimg.VidString(v3)}}); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	// A catch-up toward a head that still has v2: held back.
	owed, settled, waiting, err := volViewOwed(ctx, mountID, lagging, []volimg.Change{{Path: "p", M: pe}}, now)
	if err != nil || len(owed) != 0 || len(settled) != 0 || waiting != 0 {
		t.Fatalf("named by the diff: owed=%v settled=%v waiting=%d err=%v", owed, settled, waiting, err)
	}
	out, held := volLogHoldBack(mountID, []volimg.Change{{Path: "p", M: pe}}, now)
	if len(out) != 0 || held != 1 {
		t.Fatalf("head's older v2 not held back: %d changes, %d held", len(out), held)
	}

	// The view's commit moved to that head; the next head leaves p alone.
	// A restarted host agent still has the record.
	volViewLogMu.Lock()
	delete(volViewLogs, mountID)
	volViewLogMu.Unlock()
	volLogMu.Lock()
	delete(volLogRecs, mountID)
	volLogMu.Unlock()
	volViewLogOf(mi)
	owed, settled, waiting, _ = volViewOwed(ctx, mountID, lagging, nil, now)
	if len(owed) != 0 || waiting != 1 || !volViewLogOwes(mountID) {
		t.Fatalf("lagging head, no diff: owed=%v waiting=%d, want it waiting", owed, waiting)
	}

	// Head catches up without the diff naming p: brought to head, settled.
	owed, settled, waiting, _ = volViewOwed(ctx, mountID, caught, nil, now)
	if len(owed) != 1 || owed[0].Path != "p" || owed[0].M == nil || owed[0].M.Vid != v3 || len(settled) != 1 || waiting != 0 {
		t.Fatalf("caught-up head: owed=%v settled=%v waiting=%d", owed, settled, waiting)
	}
	volViewLogSettle(mountID, mi.Generation, settled)
	if volViewLogOwes(mountID) {
		t.Fatal("record not settled")
	}
	if _, err := os.Stat(volViewLogFile(mountID)); !os.IsNotExist(err) {
		t.Fatalf("record file left behind: %v", err)
	}

	// Head never gets v3 (the merge kept v2): once the record runs out,
	// the view goes back to head's v2.
	if err := volViewLogRecord(mountID, mi.Generation, []vold.AdoptEntry{{Path: "p", Vid: volimg.VidString(v3)}}); err != nil {
		t.Fatal(err)
	}
	owed, _, waiting, _ = volViewOwed(ctx, mountID, lagging, nil, now.Add(volLogHoldFor+time.Second))
	if len(owed) != 1 || owed[0].M == nil || owed[0].M.Vid != v2 || waiting != 0 {
		t.Fatalf("expired record: owed=%v waiting=%d, want head's v2", owed, waiting)
	}

	// A new generation is a new device: the old one's records do not apply.
	next := mi
	next.Generation = 4
	if volViewLogOf(next) == nil || volViewLogOwes(mountID) {
		t.Fatal("records of the old generation kept")
	}
	if volViewLogOf(mi) != nil {
		t.Fatal("an older generation's read reset the view's state")
	}
}

// A file the log put on a view and its writer then moved away (the put and
// the move folded into one merge, so head never held it): the view removes
// the source on the move, guarded by the version the move took from it, and
// never one the view holds at another version.
func TestVolViewLogMoveRemovesItsSource(t *testing.T) {
	ctx := context.Background()
	const mountID = "mnt_viewlog_mv"
	v1, v2 := viewTestVid(1), viewTestVid(2)
	shown := viewTestIndex(t, volimg.NewMemStore(), map[string][16]byte{"keep": v1})
	logged := volLocal{exists: true, size: 1, ino: 99, mtimeNs: 5, raw: "1|99|regular file|y"}
	done := map[string]volSyncedFile{"w/a": {vid: v2, raw: logged.raw}}
	mv := &volLogEff{volLogEntry: volLogEntry{Seq: 7, Path: "w/b", Op: "mv", SrcPath: "w/a", SrcBaseVid: volimg.VidString(v2)}}
	mkdir := &volLogEff{volLogEntry: volLogEntry{Seq: 8, Path: "w/d", Op: "mkdir"}}
	srcs, skipped := volViewMoveSources([]*volLogEff{mv, mkdir})
	if len(srcs) != 1 || skipped != 1 || srcs[0].Path != "w/a" || srcs[0].Op != "del" {
		t.Fatalf("move sources = %+v (skipped %d), want the removal of w/a", srcs, skipped)
	}
	cur, known := volLogCurOf(ctx, mountID, shown, done, "w/a", logged)
	if apply, _ := volLogOverBase(srcs[0], cur, known, logged); !apply {
		t.Fatalf("the view holds the log's copy of w/a (cur %q known %v) but the move does not remove it", cur, known)
	}
	other := volLocal{exists: true, size: 1, ino: 5, mtimeNs: 9, raw: "1|5|regular file|z"}
	cur, known = volLogCurOf(ctx, mountID, shown, done, "w/a", other)
	if apply, _ := volLogOverBase(srcs[0], cur, known, other); apply {
		t.Fatal("the move removed a source the view holds at another version")
	}
}

// A view's catch-up stages head's version of p and q, and in one of its
// yields a change-log batch looks at both: it puts q (recorded before its
// rename) and leaves p alone (its entry's base is a version it cannot place,
// since the catch-up forgot p's copy). The catch-up drops its rename of q,
// never of p. Dropped, p kept its old version under a commit that names
// head's, with nothing owed: stale for good (rig soak 2026-11-03, 24 files of
// one read-only mount).
func TestVolViewCatchUpDropsOnlyWhatTheLogWrote(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev })
	const mountID = "mnt_viewlog_drop"
	t.Cleanup(func() { volViewLogForget(mountID) })
	mi := vold.MountInfo{}
	mi.MountID, mi.Generation = mountID, 2
	if volViewLogOf(mi) == nil {
		t.Fatal("no view state")
	}
	v2, v3 := viewTestVid(2), viewTestVid(3)
	// An earlier batch's put of p, before the catch-up began.
	if err := volViewLogRecord(mountID, mi.Generation, []vold.AdoptEntry{{Path: "p", Vid: volimg.VidString(v2)}}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Millisecond)
	touched, untrack := volLogTrackExact(mountID)
	defer untrack()
	wrote := volViewLogWroteSince(mountID, touched, time.Now())

	// The batch in the yield: it looks at p, q and their folder, and puts q.
	volLogTouch(mountID, []string{"d", "d/p", "d/q", "p", "q"})
	if err := volViewLogRecord(mountID, mi.Generation, []vold.AdoptEntry{{Path: "q", Vid: volimg.VidString(v3)}, {Path: "d/q", Vid: volimg.VidString(v3)}}); err != nil {
		t.Fatal(err)
	}
	for p, want := range map[string]bool{"q": true, "d/q": true, "p": false, "d/p": false, "r": false} {
		if got := wrote(p); got != want {
			t.Errorf("log wrote %s = %v, want %v", p, got, want)
		}
	}
}

// A record a change-log batch makes while a catch-up stages (one of its
// yields) is a change the catch-up never saw: the catch-up's landing drops
// only the records it settled, as it read them.
func TestVolViewLogSettleKeepsANewerRecord(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev })
	ctx := context.Background()
	const mountID = "mnt_viewlog_resettle"
	t.Cleanup(func() { volViewLogForget(mountID) })
	mi := vold.MountInfo{}
	mi.MountID, mi.Generation = mountID, 1
	if volViewLogOf(mi) == nil {
		t.Fatal("no view state")
	}
	v2, v3 := viewTestVid(2), viewTestVid(3)
	st := volimg.NewMemStore()
	headV2 := viewTestIndex(t, st, map[string][16]byte{"p": v2})
	headV3 := viewTestIndex(t, st, map[string][16]byte{"p": v3})
	if err := volViewLogRecord(mountID, mi.Generation, []vold.AdoptEntry{{Path: "p", Vid: volimg.VidString(v2)}}); err != nil {
		t.Fatal(err)
	}
	owed, settled, waiting, err := volViewOwed(ctx, mountID, headV2, nil, time.Now())
	if err != nil || len(owed) != 1 || len(settled) != 1 || waiting != 0 {
		t.Fatalf("owed=%v settled=%v waiting=%d err=%v", owed, settled, waiting, err)
	}
	// The batch in the catch-up's yield puts v3 at p.
	if err := volViewLogRecord(mountID, mi.Generation, []vold.AdoptEntry{{Path: "p", Vid: volimg.VidString(v3)}}); err != nil {
		t.Fatal(err)
	}
	volViewLogSettle(mountID, mi.Generation, settled)
	if r, ok := volLogRecFor(mountID, "p"); !ok || r.vid != v3 {
		t.Fatalf("the batch's record of p was dropped by a catch-up that settled the one before it (%v %v)", r, ok)
	}
	if !volViewLogOwes(mountID) {
		t.Fatal("the view owes nothing for p")
	}
	// The next catch-up, once head has v3, settles it.
	owed, settled, _, _ = volViewOwed(ctx, mountID, headV3, nil, time.Now())
	if len(owed) != 1 || owed[0].M == nil || owed[0].M.Vid != v3 {
		t.Fatalf("owed=%v", owed)
	}
	volViewLogSettle(mountID, mi.Generation, settled)
	if volViewLogOwes(mountID) {
		t.Fatal("record not settled")
	}
}
