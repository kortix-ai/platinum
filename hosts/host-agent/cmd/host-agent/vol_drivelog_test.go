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
// plain files, and the new folders they are in. A sync's adopted copy, a
// removed tree, a type change and a SQLite database go through the merge.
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
		{Entry: logDir("fresh", own)},                 // new directory: logged
		{Entry: logFile("fresh/x", own)},              // ... and its files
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
		{"fresh", "mkdir", volimg.VidString(own), ""},
		{"fresh/x", "put", volimg.VidString(own), ""},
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

func inoFile(p string, vid [16]byte, ino uint64, size uint64) *volimg.Entry {
	return &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Size: size, MtimeNs: 1e18 + int64(ino), Ino: ino, Igen: 7, Vid: vid, Nlink: 1}
}

func inoDir(p string, vid [16]byte, ino uint64) *volimg.Entry {
	return &volimg.Entry{Path: p, Type: volimg.TypeDir, Mode: 0o40755, Ino: ino, Igen: 7, Vid: vid}
}

// A file moved unchanged is one mv entry carrying both paths; a move that
// also edited, a rewrite under a new inode, and a move a sync made are not.
// An empty folder made or removed goes on the log; a folder moved or
// removed with its contents stays with the merge, whole.
func TestVolLogChangesMovesAndFolders(t *testing.T) {
	const commit = "vc_01M3WG3BS070W35862W6HM9S96"
	own := volimg.VidOf(commit)
	old := volimg.VidOf("vc_01M3WFYCJCNZN6Z7P83HT1FEPW")
	base := testLogIndex(t,
		inoDir("d", old, 2),
		inoFile("d/a", old, 10, 5), inoFile("d/c", old, 12, 5), inoFile("d/tmp", old, 14, 5), inoFile("d/over", old, 13, 5),
		inoFile("d/rew", old, 15, 5), inoFile("d/g", old, 16, 5), inoFile("d/sq", old, 17, 5),
		inoDir("empty", old, 20), inoDir("full", old, 21), inoFile("full/x", old, 22, 5), inoDir("old", old, 23),
	)
	edited := inoFile("d/c2", own, 12, 9)
	ops := []volimg.EntryOp{
		{Del: true, Path: "d/a"}, {Entry: inoFile("d/a2", own, 10, 5)}, // moved: mv
		{Del: true, Path: "d/c"}, {Entry: edited}, // moved and edited: put + del
		{Del: true, Path: "d/tmp"}, {Del: true, Path: "d/over"}, {Entry: inoFile("d/over", own, 14, 5)}, // moved over a file: mv with its base
		{Del: true, Path: "d/rew"}, {Entry: inoFile("d/rew", own, 99, 5)}, // rewritten under a new inode: put, not a move or a delete
		{Del: true, Path: "d/g"}, {Entry: inoFile("d/h", own, 16, 5)}, // a sync removed d/g: d/h is a plain create
		{Del: true, Path: "d/sq"}, {Entry: inoFile("d/x.sqlite", own, 17, 5)}, // moved onto a database name: neither
		{Del: true, Path: "empty"},                             // removed, empty in the base: rmdir
		{Del: true, Path: "full/x"}, {Del: true, Path: "full"}, // removed with its contents: neither
		{Del: true, Path: "old"}, {Entry: inoDir("renamed", own, 23)}, {Entry: inoFile("renamed/k", own, 30, 5)}, // folder moved: none of it
		{Entry: inoDir("new", own, 40)}, {Entry: inoDir("new/sub", own, 42)}, {Entry: inoFile("new/sub/f", own, 41, 5)}, // made: mkdir, mkdir, put
	}
	got := volLogChanges(context.Background(), base, ops, commit, map[string]bool{"d/g": true})
	type row struct{ op, path, base, src, srcBase string }
	var rows []row
	for _, g := range got {
		rows = append(rows, row{g.Op, g.Path, g.BaseVid, g.SrcPath, g.SrcBaseVid})
	}
	ov := volimg.VidString(old)
	want := []row{
		{"mkdir", "new", "", "", ""},
		{"mkdir", "new/sub", "", "", ""},
		{"mv", "d/a2", "", "d/a", ov},
		{"put", "d/c2", "", "", ""},
		{"del", "d/c", ov, "", ""},
		{"mv", "d/over", ov, "d/tmp", ov},
		{"put", "d/rew", ov, "", ""},
		{"put", "d/h", "", "", ""},
		{"put", "new/sub/f", "", "", ""},
		{"rmdir", "empty", ov, "", ""},
	}
	sortRows := func(rs []row) {
		sort.Slice(rs, func(i, j int) bool {
			if rs[i].op != rs[j].op {
				return rs[i].op < rs[j].op
			}
			return rs[i].path < rs[j].path
		})
	}
	if len(got) < 3 || got[0].Path != "new" || got[1].Path != "new/sub" || got[len(got)-1].Op != "rmdir" {
		t.Errorf("folders out of order: %+v", rows)
	}
	sortRows(rows)
	sortRows(want)
	if len(rows) != len(want) {
		t.Fatalf("got %d changes, want %d:\n%+v", len(rows), len(want), rows)
	}
	for i := range want {
		if rows[i] != want[i] {
			t.Errorf("change %d = %+v, want %+v", i, rows[i], want[i])
		}
	}
}

// A sub_path writer's commit is indexed from its subdir down while the log's
// paths are volume-absolute: the receiver looks the path up with the subdir
// cut off. Looked up as it is, children/c1/out/a.txt would find the nested
// folder of the same name inside the subdir, which here holds the same vid
// (a copy kept its version) with other bytes.
func TestVolLogWriterEntryCutsTheWritersSubdir(t *testing.T) {
	ctx := context.Background()
	vid := volimg.VidOf("vc_01M3WG3BS070W35862W6HM9S96")
	vs := volimg.VidString(vid)
	right := logFile("out/a.txt", vid)
	nested := logFile("children/c1/out/a.txt", vid)
	nested.Size = 9
	sub := testLogIndex(t, logDir("out", vid), right, logDir("children", vid), logDir("children/c1", vid), logDir("children/c1/out", vid), nested)

	e := volLogEntry{Path: "children/c1/out/a.txt", Op: "put", Vid: vs, CommitSubPath: "children/c1"}
	if we := volLogWriterEntry(ctx, sub, e); we == nil || we.Size != 5 || we.Path != "out/a.txt" {
		t.Fatalf("subdir writer's entry = %+v, want out/a.txt of its commit", we)
	}
	// A whole-volume writer's commit holds the path as it is.
	e.CommitSubPath = ""
	if we := volLogWriterEntry(ctx, sub, e); we == nil || we.Size != 9 {
		t.Fatalf("whole-volume writer's entry = %+v, want the path as logged", we)
	}
	// Outside the writer's subdir (or the subdir itself): nothing to find.
	for _, p := range []string{"children/c10/out/a.txt", "children/c1", "out/a.txt"} {
		if we := volLogWriterEntry(ctx, sub, volLogEntry{Path: p, Vid: vs, CommitSubPath: "children/c1"}); we != nil {
			t.Errorf("%s under children/c1 = %+v, want none", p, we)
		}
	}
	// Another version at the path is not the entry's.
	other := volLogEntry{Path: "children/c1/out/a.txt", Vid: volimg.VidString(volimg.VidOf("vc_01M3WFYCJCNZN6Z7P83HT1FEPW")), CommitSubPath: "children/c1"}
	if we := volLogWriterEntry(ctx, sub, other); we != nil {
		t.Errorf("another vid = %+v, want none", we)
	}
}
