package main

import (
	"context"
	"sort"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func testLogIndex(t *testing.T, entries ...*volimg.Entry) *volimg.Index {
	t.Helper()
	ops := []volimg.EntryOp{{Entry: &volimg.Entry{Path: "", Type: volimg.TypeDir, Mode: 0o40755}}}
	for _, e := range entries {
		ops = append(ops, volimg.EntryOp{Entry: e})
	}
	x, err := volimg.WriteIndex(context.Background(), volimg.NewMemStore(), "org", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	return x
}

func logFile(p string, vid [16]byte) *volimg.Entry {
	return &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Size: 5, Vid: vid, Nlink: 1}
}

func logDir(p string, vid [16]byte) *volimg.Entry {
	return &volimg.Entry{Path: p, Type: volimg.TypeDir, Mode: 0o40755, Vid: vid}
}

// The log carries only what replays safely file by file: the commit's own
// plain files under directories its base had. A sync's adopted copy, a new
// directory's files, a removed tree, a type change and a SQLite database go
// through the merge.
func TestVolLogChangesKeepsOnlyOrdinaryFiles(t *testing.T) {
	const commit = "vc_01M3WG3BS070W35862W6HM9S96"
	own := volimg.VidOf(commit)
	old := volimg.VidOf("vc_01M3WFYCJCNZN6Z7P83HT1FEPW")
	head := volimg.VidOf("vc_01M3WG2Y0J81Q8ZQ5J0Y3W8C2B")
	base := testLogIndex(t,
		logDir("d", old), logDir("d/.git", old), logFile("d/edit", old), logFile("d/gone", old), logFile("d/adopted", old), logFile("d/synced", old),
		logDir("tree", old), logFile("tree/a", old),
		logFile("was-file", old),
		logFile("db.sqlite", old), logFile("db.sqlite-wal", old),
	)
	ops := []volimg.EntryOp{
		{Entry: logFile("d/edit", own)},               // replace: logged
		{Entry: logFile("d/new", own)},                // create: logged
		{Del: true, Path: "d/gone"},                   // delete: logged
		{Entry: logFile("d/adopted", head)},           // a sync's copy: not
		{Entry: logFile("d/.pt-repl.sync1.tmp", own)}, // transient: not
		{Entry: logDir("fresh", own)},                 // new directory: not
		{Entry: logFile("fresh/x", own)},              // ... nor its files
		{Del: true, Path: "tree/a"},                   // a removed tree's file: not
		{Del: true, Path: "tree"},                     // the tree: not
		{Entry: logDir("was-file", own)},              // type change: not
		{Entry: logFile("db.sqlite", own)},            // SQLite database: not
		{Entry: logFile("db.sqlite-wal", own)},        // ... nor its sidecar
		{Entry: logFile("app.db", own)},               // named like a database: not
		{Entry: logFile("d/.git/index", own)},         // git internals: not
		{Entry: logFile("top", own)},                  // create at the root: logged
		{Del: true, Path: "d/synced"},                 // a sync applied another mount's delete: not
		{Del: true, Path: "d/edit"},                   // the old inode of the replace: not a delete
		{Del: true, Path: "d/adopted"},                // ... nor of a sync's copy
	}
	got := volLogChanges(context.Background(), base, ops, commit, map[string]bool{"d/synced": true})
	sort.Slice(got, func(i, j int) bool { return got[i].Path < got[j].Path })
	want := []struct{ path, op, vid, base string }{
		{"d/edit", "put", volimg.VidString(own), volimg.VidString(old)},
		{"d/gone", "del", "", volimg.VidString(old)},
		{"d/new", "put", volimg.VidString(own), ""},
		{"top", "put", volimg.VidString(own), ""},
	}
	if len(got) != len(want) {
		t.Fatalf("got %d changes, want %d: %+v", len(got), len(want), got)
	}
	for i, w := range want {
		g := got[i]
		if g.Path != w.path || g.Op != w.op || g.Vid != w.vid || g.BaseVid != w.base {
			t.Errorf("change %d = %+v, want %+v", i, g, w)
		}
	}
}

// A sync holds back what the log brought further than head, until head has
// that version or a newer one, and never past volLogHoldFor.
func TestVolLogHoldBackUntilHeadCatchesUp(t *testing.T) {
	const mount = "vm_logtest"
	t.Cleanup(func() { volLogMu.Lock(); delete(volLogRecs, mount); volLogMu.Unlock() })
	older := volimg.VidOf("vc_01M3WFYCJCNZN6Z7P83HT1FEPW")
	logged := volimg.VidOf("vc_01M3WG2Y0J81Q8ZQ5J0Y3W8C2B")
	newer := volimg.VidOf("vc_01M3WG3BS070W35862W6HM9S96")
	now := time.Now()
	volLogNote(mount, map[string]volLogRec{
		"a": {op: "put", vid: logged, at: now}, // head still older: held
		"b": {op: "put", vid: logged, at: now}, // head has it: applied, record done
		"c": {op: "put", vid: logged, at: now}, // head lacks it (merge not in yet): held
		"d": {op: "del", vid: older, at: now},  // head still has the removed version: held
		"e": {op: "del", vid: older, at: now},  // head rewrote it since: applied
		"f": {op: "put", vid: logged, at: now.Add(-2 * volLogHoldFor)},
	})
	changes := []volimg.Change{
		{Path: "a", M: logFile("a", older)},
		{Path: "b", M: logFile("b", logged)},
		{Path: "c", Del: true},
		{Path: "d", M: logFile("d", older)},
		{Path: "e", M: logFile("e", newer)},
		{Path: "f", M: logFile("f", older)},
		{Path: "g", M: logFile("g", older)},
	}
	out, held := volLogHoldBack(mount, changes, now)
	var paths []string
	for _, ch := range out {
		paths = append(paths, ch.Path)
	}
	if held != 3 || len(paths) != 4 || paths[0] != "b" || paths[1] != "e" || paths[2] != "f" || paths[3] != "g" {
		t.Fatalf("held %d, applied %v; want 3 held and [b e f g]", held, paths)
	}
	if _, ok := volLogRecFor(mount, "b"); ok {
		t.Error("b's record outlived head catching up")
	}
	if _, ok := volLogRecFor(mount, "a"); !ok {
		t.Error("a's record went before head caught up")
	}
}

// Entries of one path fold only along one writer's chain; a second writer's
// entry with another base leaves the path to the merge.
func TestVolLogFoldChains(t *testing.T) {
	es := []volLogEntry{
		{Seq: 1, Path: "x", Op: "put", Vid: "V1", BaseVid: "V0"},
		{Seq: 2, Path: "x", Op: "put", Vid: "V2", BaseVid: "V1"},
		{Seq: 3, Path: "y", Op: "put", Vid: "W1", BaseVid: ""},
		{Seq: 4, Path: "y", Op: "put", Vid: "W2", BaseVid: "Z9"},
		{Seq: 5, Path: "z", Op: "del", BaseVid: "Q1"},
	}
	got := volLogFold(es)
	if len(got) != 3 {
		t.Fatalf("got %d paths", len(got))
	}
	if x := got[0]; x.Vid != "V2" || x.base != "V0" || x.skip {
		t.Errorf("x = %+v", x)
	}
	if y := got[1]; !y.skip {
		t.Errorf("y folded across two writers: %+v", y)
	}
	if z := got[2]; z.Op != "del" || z.base != "Q1" {
		t.Errorf("z = %+v", z)
	}
}

// A host agent restarted between a log apply and head catching up still
// holds a sync back: the records come back from vold with the mount.
func TestVolLogRestoreAfterRestartHoldsOlderCopy(t *testing.T) {
	const mount = "vm_logrestore"
	t.Cleanup(func() {
		volLogMu.Lock()
		delete(volLogRecs, mount)
		volLogMu.Unlock()
		volLogRestored.Delete(mount)
	})
	older := volimg.VidOf("vc_01M3WFYCJCNZN6Z7P83HT1FEPW")
	logged := volimg.VidOf("vc_01M3WG2Y0J81Q8ZQ5J0Y3W8C2B")
	now := time.Now()
	mi := vold.MountInfo{MountStats: vold.MountStats{MountID: mount}, LogApplied: []vold.AdoptEntry{
		{Path: "a", Vid: volimg.VidString(logged), LogAt: now.UnixMilli()},
		{Path: "d", Vid: volimg.VidString(older), Gone: true, LogAt: now.UnixMilli()},
	}}
	volLogRestore(mi) // the process just started: nothing in memory
	changes := []volimg.Change{{Path: "a", M: logFile("a", older)}, {Path: "d", M: logFile("d", older)}, {Path: "z", M: logFile("z", older)}}
	out, held := volLogHoldBack(mount, changes, now)
	if held != 2 || len(out) != 1 || out[0].Path != "z" {
		t.Fatalf("held %d, applied %v; want a and d held after the restart", held, out)
	}
	// Past the window the record decides nothing.
	out, held = volLogHoldBack(mount, changes[:2], now.Add(2*volLogHoldFor))
	if held != 0 || len(out) != 2 {
		t.Fatalf("expired: held %d applied %d", held, len(out))
	}
}
