package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// nsGuest is a directory standing in for a guest's mount: the batched stat
// and the step script run on it with the local sh, as the guest runs them.
type nsGuest struct {
	t    *testing.T
	root string
}

func newNSGuest(t *testing.T) nsGuest {
	t.Helper()
	if out, err := exec.Command("stat", "-c", "%i", "/").CombinedOutput(); err != nil {
		t.Skipf("no GNU or busybox stat here: %v %s", err, out)
	}
	return nsGuest{t: t, root: t.TempDir()}
}

func (g nsGuest) abs(p string) string { return filepath.Join(g.root, p) }

func (g nsGuest) write(p, body string) {
	g.t.Helper()
	if err := os.MkdirAll(filepath.Dir(g.abs(p)), 0o755); err != nil {
		g.t.Fatal(err)
	}
	if err := os.WriteFile(g.abs(p), []byte(body), 0o644); err != nil {
		g.t.Fatal(err)
	}
}

func (g nsGuest) mkdir(p string) {
	g.t.Helper()
	if err := os.MkdirAll(g.abs(p), 0o755); err != nil {
		g.t.Fatal(err)
	}
}

// stat runs statAll's batched stat over paths.
func (g nsGuest) stat(paths ...string) map[string]volLocal {
	g.t.Helper()
	args := []string{"-c", `for p in "$@"; do l=$(stat -c '%s|%i|%F|%y' -- "$p" 2>/dev/null) || { echo MISSING; continue; }; if [ -L "$p" ]; then printf '%s|%s\n' "$l" "$(readlink -- "$p")"; else printf '%s\n' "$l"; fi; done`, "sh"}
	for _, p := range paths {
		args = append(args, g.abs(p))
	}
	out, err := exec.Command("sh", args...).Output()
	if err != nil {
		g.t.Fatal(err)
	}
	lines := strings.Split(strings.TrimRight(string(out), "\n"), "\n")
	m := map[string]volLocal{}
	for i, p := range paths {
		m[p] = volParseLocal(lines[i])
	}
	return m
}

// run executes the planned steps the way runNS does and returns its answers.
func (g nsGuest) run(steps []volNSStep) []string {
	g.t.Helper()
	args := volNSArgs(g.abs, steps, nil)
	out, err := exec.Command(args[0], args[1:]...).Output()
	if err != nil {
		g.t.Fatalf("step script: %v", err)
	}
	var tags []string
	for _, l := range strings.Split(strings.TrimRight(string(out), "\n"), "\n") {
		tag, _, _ := strings.Cut(l, " ")
		tags = append(tags, tag)
	}
	return tags
}

func (g nsGuest) exists(p string) bool {
	_, err := os.Lstat(g.abs(p))
	return err == nil
}

// versions is a cur oracle: the version the guest holds at a file path, by
// the stat line it had when that version was known.
type versions map[string]struct{ vid, raw string }

func (v versions) cur(p string, l volLocal) (string, bool) {
	k, ok := v[p]
	if !ok {
		return "", !l.exists && !l.isLink
	}
	if l.raw != "" && l.raw == k.raw {
		return k.vid, true
	}
	return "", false
}

// folders is a folder oracle: the version this mount knows a folder by.
type folders map[string]volNSFolder

func (f folders) of(p string, l volLocal) volNSFolder {
	if !l.exists || !l.isDir {
		return volNSFolder{}
	}
	return f[p]
}

func mvEntry(seq int64, src, dst, vid, srcBase, base string) volLogEntry {
	return volLogEntry{Seq: seq, Op: "mv", Path: dst, Vid: vid, BaseVid: base, SrcPath: src, SrcBaseVid: srcBase}
}

// A chain of moves applies in one guest call; a move whose source the guest
// edited, or onto a path that appeared meanwhile, is refused by its guard
// and so is everything after it that depends on it. A folder removal
// refuses a folder the guest put a file in; a made folder takes the files
// moved into it.
func TestVolLogNSAppliesGuardedInOrder(t *testing.T) {
	g := newNSGuest(t)
	g.write("a", "one")
	g.write("x", "two")
	g.write("y", "three")
	g.mkdir("d")
	g.mkdir("e")
	paths := []string{"a", "b", "c", "x", "keep", "keep/x", "y", "z", "d", "e", "m", "m/y"}
	locals := g.stat(paths...)
	known := versions{
		"a": {"V1", locals["a"].raw},
		"x": {"X1", locals["x"].raw},
		"y": {"Y1", locals["y"].raw},
	}
	entries := []volLogEntry{
		mvEntry(1, "a", "b", "V2", "V1", ""),      // a -> b
		mvEntry(2, "b", "c", "V3", "V2", ""),      // -> c
		mvEntry(3, "x", "keep/x", "X2", "X1", ""), // keep is not here: kept at plan
		{Seq: 4, Op: "mkdir", Path: "m", Vid: "M1"},
		mvEntry(5, "y", "m/y", "Y2", "Y1", ""), // into the folder just made
		{Seq: 6, Op: "rmdir", Path: "d", BaseVid: "D0"},
		{Seq: 7, Op: "rmdir", Path: "e", BaseVid: "E0"},
	}
	dirs := folders{"d": {vid: "D0", known: true}, "e": {vid: "E0", known: true}}
	steps, n := volLogPlanNS(entries, locals, known.cur, dirs.of)
	if n["kept"] != 1 || len(steps) != 6 {
		t.Fatalf("planned %d steps, %v; want 6 and one kept", len(steps), n)
	}
	if steps[1].expSrc != locals["a"].raw {
		t.Errorf("the chain's second move expects %q at b, want a's stat %q", steps[1].expSrc, locals["a"].raw)
	}
	// Between the plan and the guest call: another process puts a file in
	// e, and edits y.
	g.write("e/new", "mine")
	g.write("y", "three, edited")
	tags := g.run(steps)
	if want := []string{"OK", "OK", "OK", "KEPT", "OK", "KEPT"}; strings.Join(tags, " ") != strings.Join(want, " ") {
		t.Fatalf("answers %v, want %v", tags, want)
	}
	if g.exists("a") || g.exists("b") || !g.exists("c") {
		t.Error("the chain did not end at c")
	}
	if b, _ := os.ReadFile(g.abs("c")); string(b) != "one" {
		t.Errorf("c = %q", b)
	}
	if !g.exists("m") || g.exists("m/y") || !g.exists("y") {
		t.Error("an edited source was moved")
	}
	if g.exists("d") || !g.exists("e/new") {
		t.Error("rmdir: d should be gone and e kept with the new file")
	}

	// The same entries again (a host agent restarted after applying them,
	// its records gone): nothing the guest has now matches a base, so
	// nothing runs a second time.
	locals = g.stat(paths...)
	after := versions{"c": {"V3", locals["c"].raw}}
	steps, _ = volLogPlanNS(entries, locals, after.cur, dirs.of)
	for _, s := range steps {
		if s.kind != 'K' && s.kind != 'R' {
			t.Errorf("replayed a move: %+v", s.e)
		}
	}
	if tags := g.run(steps); strings.Contains(strings.Join(tags, " "), "OK") {
		t.Errorf("a replay changed the guest: %v", tags)
	}
}

// A move onto a path another writer created, or that the guest has as
// another version, is not planned; one onto the version the writer
// replaced is, and the guard still refuses it if that changed meanwhile.
func TestVolLogNSMoveOntoAnExistingPath(t *testing.T) {
	g := newNSGuest(t)
	g.write("tmp", "new")
	g.write("over", "old")
	g.write("taken", "someone else's")
	g.write("src2", "s")
	locals := g.stat("tmp", "over", "taken", "src2")
	known := versions{
		"tmp":  {"T1", locals["tmp"].raw},
		"over": {"O1", locals["over"].raw},
		"src2": {"S1", locals["src2"].raw},
	}
	steps, n := volLogPlanNS([]volLogEntry{
		mvEntry(1, "src2", "taken", "S2", "S1", ""), // taken appeared: the writer thought it absent
		mvEntry(2, "tmp", "over", "T2", "T1", "O1"), // an atomic save over over
	}, locals, known.cur, folders{}.of)
	if n["kept"] != 1 || len(steps) != 1 || steps[0].e.Path != "over" || steps[0].expDst != locals["over"].raw {
		t.Fatalf("steps %+v, %v", steps, n)
	}
	g.write("over", "old, edited by the guest")
	if tags := g.run(steps); tags[0] != "KEPT" || !g.exists("tmp") {
		t.Fatalf("moved over a changed file: %v", tags)
	}
}

// A move is recorded before it runs, at both paths: the source as gone (the
// commit's delete is not this mount's own), the destination as the writer's
// version by the inode the file keeps. Last record per path wins.
func TestVolLogNSRecords(t *testing.T) {
	raw := "3|1234|regular file|2026-10-03 10:00:00.123456789 +0000"
	steps := []volNSStep{
		{e: mvEntry(1, "a", "b", "V2", "V1", ""), kind: 'M', expSrc: raw, expDst: "MISSING"},
		{e: mvEntry(2, "b", "c", "V3", "V2", ""), kind: 'M', expSrc: raw, expDst: "MISSING"},
		{e: volLogEntry{Op: "rmdir", Path: "d", BaseVid: "D0"}, kind: 'R'},
	}
	recs := volNSRecords(steps, 1)
	got := map[string]string{}
	for _, r := range recs {
		got[r.Path] = r.Vid
		if r.Gone {
			got[r.Path] += " gone"
		} else if r.Ino != 1234 || r.Size != 3 {
			t.Errorf("%s: ino %d size %d", r.Path, r.Ino, r.Size)
		}
	}
	want := map[string]string{"a": "V1 gone", "b": "V2 gone", "c": "V3", "d": "D0 gone"}
	if len(got) != len(want) {
		t.Fatalf("records %v", got)
	}
	for p, w := range want {
		if got[p] != w {
			t.Errorf("%s: %q, want %q", p, got[p], w)
		}
	}
}

// A folder the log makes is recorded as the writer's before the guest makes
// it. A host agent killed between the mkdir and the record by inode left a
// folder the next commit indexed with its own vid: the log sent it back as
// this mount's mkdir, and the merge kept it after its writer removed it.
func TestVolLogNSRecordsFolderAhead(t *testing.T) {
	writer := "01M4288RG02QBJB9TCRXZNJERQ"
	steps := []volNSStep{{e: volLogEntry{Op: "mkdir", Path: "w/rw0/d2/d1", Vid: writer}, kind: 'K'}}
	recs := volNSRecords(steps, 1)
	// Only these records exist: the run was cut off before its records by inode.
	dir := &volimg.Entry{Path: "w/rw0/d2/d1", Type: volimg.TypeDir, Ino: 4242, Mode: 0o755}
	volAdoptOps([]volimg.EntryOp{{Path: dir.Path, Entry: dir}}, recs, nil)
	if got := volimg.VidString(dir.Vid); got != writer {
		t.Fatalf("made folder indexed as %q, want the writer's %q (records %+v)", got, writer, recs)
	}
	// A file the guest put there instead is not the writer's folder.
	f := &volimg.Entry{Path: "w/rw0/d2/d1", Type: volimg.TypeFile, Size: 1}
	volAdoptOps([]volimg.EntryOp{{Path: f.Path, Entry: f}}, recs, nil)
	if f.Vid != ([16]byte{}) {
		t.Fatalf("a file adopted as the writer's folder")
	}
}

// vidAt is a version made at unix ms t.
func vidAt(t int64, tag byte) string {
	var v [16]byte
	for i := 0; i < 6; i++ {
		v[i] = byte(t >> (40 - 8*i))
	}
	v[15] = tag
	return volimg.VidString(v)
}

// A writer removes an empty folder X it had at version v1. The log takes
// that to a mount only while the mount's X is that folder: the same version
// or an older one. One made again since (a newer version), or one this
// mount does not know (made in the guest, not committed), stays, as the
// merge keeps a folder made again after a remover's base.
func TestVolLogNSRmdirOnlyTheFolderTheWriterRemoved(t *testing.T) {
	v0, v1, v3 := vidAt(1_000, 'a'), vidAt(2_000, 'b'), vidAt(4_000, 'c')
	g := newNSGuest(t)
	for _, p := range []string{"same", "older", "remade", "unknown", "logmade"} {
		g.mkdir(p)
	}
	paths := []string{"same", "older", "remade", "unknown", "logmade", "late"}
	locals := g.stat(paths...)
	dirs := folders{
		"same":    {vid: v1, known: true},
		"older":   {vid: v0, known: true}, // the mount's own version, its times moved before v1
		"remade":  {vid: v3, known: true}, // made again after the writer's base
		"logmade": {vid: v1, known: true, logMade: true},
	}
	var entries []volLogEntry
	for i, p := range paths[:5] {
		entries = append(entries, volLogEntry{Seq: int64(i + 1), Op: "rmdir", Path: p, BaseVid: v1})
	}
	// A folder the run makes and a later entry removes: its version is the
	// mkdir's.
	entries = append(entries,
		volLogEntry{Seq: 6, Op: "mkdir", Path: "late", Vid: v1},
		volLogEntry{Seq: 7, Op: "rmdir", Path: "late", BaseVid: v1})
	steps, n := volLogPlanNS(entries, locals, versions{}.cur, dirs.of)
	if n["kept"] != 2 {
		t.Errorf("kept %d at plan, want 2 (remade, unknown): %v", n["kept"], n)
	}
	var planned []string
	for _, s := range steps {
		planned = append(planned, string(s.kind)+" "+s.e.Path)
		if s.kind == 'R' && (s.dirVid != "") != (s.e.Path == "logmade" || s.e.Path == "late") {
			t.Errorf("%s: kept-folder version %q", s.e.Path, s.dirVid)
		}
	}
	if want := "R same,R older,R logmade,K late,R late"; strings.Join(planned, ",") != want {
		t.Fatalf("planned %v, want %s", planned, want)
	}
	g.run(steps)
	for p, want := range map[string]bool{"same": false, "older": false, "logmade": false, "late": false, "remade": true, "unknown": true} {
		if g.exists(p) != want {
			t.Errorf("%s exists %v, want %v", p, !want, want)
		}
	}
}

// A removal the guest refuses (something is in the folder now) leaves the
// folder the log made recorded as the writer's, not as gone: else the next
// commit indexed it with this mount's own vid, a folder its base lacked,
// and the merge brought it back at head after its writer removed it.
func TestVolLogNSRefusedRmdirKeepsTheWritersFolder(t *testing.T) {
	writer := vidAt(2_000, 'w')
	g := newNSGuest(t)
	g.mkdir("e05")
	locals := g.stat("e05")
	dirs := folders{"e05": {vid: writer, known: true, logMade: true}}
	steps, _ := volLogPlanNS([]volLogEntry{{Seq: 1, Op: "rmdir", Path: "e05", BaseVid: writer}}, locals, versions{}.cur, dirs.of)
	if len(steps) != 1 {
		t.Fatalf("steps %+v", steps)
	}
	recs := volNSRecords(steps, 1) // ahead: e05 gone
	g.write("e05/new", "a file the guest put there")
	if tags := g.run(steps); tags[0] != "KEPT" {
		t.Fatalf("answers %v", tags)
	}
	kept, ok := volNSKeptFolder(steps[0], time.Now())
	if !ok {
		t.Fatal("no record for the refused removal's folder")
	}
	recs = append(recs, kept) // last record per path wins
	dir := &volimg.Entry{Path: "e05", Type: volimg.TypeDir, Ino: locals["e05"].ino, Mode: 0o40755}
	volAdoptOps([]volimg.EntryOp{{Path: dir.Path, Entry: dir}}, []vold.AdoptEntry{recs[len(recs)-1]}, nil)
	if got := volimg.VidString(dir.Vid); got != writer {
		t.Fatalf("kept folder indexed as %q, want the writer's %q", got, writer)
	}
	// A folder the mount's own commit holds is no copy: a refused removal
	// leaves it to that commit's version (no record).
	own := volNSStep{e: volLogEntry{Op: "rmdir", Path: "x", BaseVid: writer}, kind: 'R'}
	if _, ok := volNSKeptFolder(own, time.Now()); ok {
		t.Error("a committed folder re-recorded as a copy")
	}
}

// The log made X here (recorded as v1). Head then removed X and made it
// again (v2); this mount's sync, finding a folder at X, only gave it head's
// mode and owner. A writer that never saw v2 then logs its removal of v1.
// The folder is head's v2 now: the removal is refused, as the merge keeps
// v2. Known either way: the sync's record of the folder it brought to v2,
// or this mount's commit of it at v2, wins over the older record.
func TestVolLogNSRmdirAfterASyncBroughtTheFolderToANewerVersion(t *testing.T) {
	ctx := context.Background()
	v1, v2 := vidAt(1_000, 'a'), vidAt(3_000, 'b')
	g := newNSGuest(t)
	g.mkdir("X")
	locals := g.stat("X")
	l := locals["X"]
	made := vold.AdoptEntry{Path: "X", Vid: v1, Dir: true, Ino: l.ino}
	v2e, _ := volimg.ParseULID(v2)
	empty, err := volimg.WriteIndex(ctx, volimg.NewMemStore(), "org", nil, []volimg.EntryOp{{Entry: &volimg.Entry{Path: "", Type: volimg.TypeDir, Mode: 0o40755}}})
	if err != nil {
		t.Fatal(err)
	}
	stale := []volLogEntry{{Seq: 1, Op: "rmdir", Path: "X", BaseVid: v1}}
	plan := func(copied map[string]vold.AdoptEntry, mIdx *volimg.Index) []volNSStep {
		steps, _ := volLogPlanNS(stale, locals, versions{}.cur, func(p string, l volLocal) volNSFolder {
			return volLogFolderOf(ctx, copied, mIdx, p, l)
		})
		return steps
	}
	if steps := plan(map[string]vold.AdoptEntry{"X": made}, empty); len(steps) != 1 {
		t.Fatalf("the log's own folder at v1 is the writer's to remove: %+v", steps)
	}

	// The sync's record replaces the log's (vold keeps the last per path).
	synced, ok := volSyncedFolder("X", &volimg.Entry{Path: "X", Type: volimg.TypeDir, Mode: 0o40755, Vid: v2e}, l)
	if !ok || synced.Vid != v2 || synced.Ino != l.ino {
		t.Fatalf("sync record %+v", synced)
	}
	if steps := plan(map[string]vold.AdoptEntry{"X": synced}, empty); len(steps) != 0 {
		t.Fatalf("a stale removal planned against head's newer folder: %+v", steps)
	}

	// Or the record still names v1, and the mount's commit holds X at v2.
	mIdx, err := volimg.WriteIndex(ctx, volimg.NewMemStore(), "org", nil, []volimg.EntryOp{
		{Entry: &volimg.Entry{Path: "", Type: volimg.TypeDir, Mode: 0o40755}},
		{Entry: &volimg.Entry{Path: "X", Type: volimg.TypeDir, Mode: 0o40755, Ino: l.ino, Vid: v2e}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if steps := plan(map[string]vold.AdoptEntry{"X": made}, mIdx); len(steps) != 0 {
		t.Fatalf("an outdated record let a stale removal through: %+v", steps)
	}
}

// A log round with folders and moves. An agent whose swaps can be moves gets
// those, each with the versions the plan was made on, and in their place among
// the folders. A file it could not move yet stays for the next sync, one that a
// program has touched since is not recorded as the writer's, and when it does
// not answer, what was done before is recorded all the same. Of two moves to one
// name the last that was made has the record. An older agent gets the script for
// all of it.
func TestVolLogMovesGoThroughSwapFiles(t *testing.T) {
	type (
		tree   = map[string]string
		counts = map[string]int
		file   struct {
			vid     byte
			ctimeNs int64
		}
		placed = map[string]file // what the daemon has as the writer's, in place
	)
	const was, is = -9, -8 // the ctime of a file that was not moved, or the script moved
	caps := []string{volGuestMoveCap}
	all := tree{"n/a": "old a", "c": "old d"}
	for _, tc := range []struct {
		name   string
		caps   []string
		answer []string // for a -> n/a, b -> c and d -> c
		moved  bool     // by the agent; else by the script
		tree   tree
		n      counts
		placed placed
		slow   time.Duration // what the first call takes
	}{
		{"moved", caps, []string{"OK 77", "OK 78", "OK 79"}, true, all, counts{"applied": 5}, placed{"n/a": {11, 77}, "c": {13, 79}}, 0},
		{"touched since", caps, []string{"OK 77", "OK 78", "OK 0"}, true, all, counts{"applied": 5}, placed{"n/a": {11, 77}, "c": {13, volSwapTouched}}, 0},
		{"touched before the next", caps, []string{"OK 0", "OK 0", "KEPT"}, true, tree{"n/a": "old a", "c": "old b", "d": "old d"}, counts{"applied": 4, "kept": 1}, placed{"n/a": {11, volSwapTouched}, "c": {12, volSwapTouched}, "d": {4, was}}, 0},
		{"in use", caps, []string{"OK 77", "BUSY", "KEPT"}, true, tree{"n/a": "old a", "b": "old b", "c": "old c", "d": "old d"}, counts{"applied": 3, "kept": 2}, placed{"n/a": {11, 77}, "b": {2, was}, "c": {3, was}, "d": {4, was}}, 0},
		{"no time for the last", caps, []string{"OK 77", "OK 78", "AGAIN"}, true, tree{"n/a": "old a", "c": "old b", "d": "old d"}, counts{"applied": 4, "kept": 1}, placed{"n/a": {11, 77}, "c": {12, 78}, "d": {4, was}}, 0},
		{"no answer", caps, nil, true, tree{"a": "old a", "b": "old b", "c": "old c", "d": "old d"}, counts{"applied": 1}, placed{}, 0},
		{"no time left", caps, nil, true, tree{"a": "old a", "b": "old b", "c": "old c", "d": "old d"}, counts{"applied": 1}, placed{"a": {1, was}, "b": {2, was}, "c": {3, was}}, 8 * time.Second},
		{"another filesystem", caps, []string{errVolNoSwap.Error()}, false, all, counts{"applied": 5}, placed{"n/a": {11, is}, "c": {13, is}}, 0},
		{"an older agent", nil, nil, false, all, counts{"applied": 5}, placed{"n/a": {11, is}, "c": {13, is}}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const sbx, mount = "sbx_moves", "vm_moves"
			d := newSwapDrive(t, sbx, mount)
			var base []*volimg.Entry
			for i, p := range []string{"a", "b", "c", "d"} {
				e := d.has(p)
				if err := os.WriteFile(filepath.Join(d.root, p), []byte("old "+p), 0o644); err != nil {
					t.Fatal(err)
				}
				s := swapStamp(t, filepath.Join(d.root, p))
				e.Vid, e.Size, e.MtimeNs, e.CtimeNs = [16]byte{byte(i + 1)}, 5, s.MtimeNs, s.CtimeNs
				base = append(base, e)
			}
			if err := os.Mkdir(filepath.Join(d.root, "gone"), 0o755); err != nil {
				t.Fatal(err)
			}
			s := swapStamp(t, filepath.Join(d.root, "gone"))
			base = append(base, &volimg.Entry{Path: "gone", Type: volimg.TypeDir, Mode: 0o40755, Vid: [16]byte{9}, Ino: s.Ino, CtimeNs: s.CtimeNs})
			d.base = d.commit("vc_base", base...)
			before := d.commit("vc_before", d.file("c", 12, 5))
			head := d.commit("vc_head", &volimg.Entry{Path: "n", Type: volimg.TypeDir, Mode: 0o40755, Vid: [16]byte{10}}, d.file("n/a", 11, 5), d.file("c", 13, 5))
			info := d.rig.info
			d.rig.info = func(mi *vold.MountInfo) { info(mi); mi.Policy.DriveLog = true }
			vid := func(b byte) string { return volimg.VidString([16]byte{b}) }
			entries := []volLogEntry{
				{Seq: 1, Path: "n", Op: "mkdir", Vid: vid(10), Commit: head},
				{Seq: 2, Path: "n/a", Op: "mv", Vid: vid(11), SrcPath: "a", SrcBaseVid: vid(1), Commit: head},
				{Seq: 3, Path: "c", Op: "mv", Vid: vid(12), BaseVid: vid(3), SrcPath: "b", SrcBaseVid: vid(2), Commit: before},
				{Seq: 4, Path: "c", Op: "mv", Vid: vid(13), BaseVid: vid(12), SrcPath: "d", SrcBaseVid: vid(4), Commit: head},
				{Seq: 5, Path: "gone", Op: "rmdir", BaseVid: vid(9)},
			}

			var mu sync.Mutex
			var daemon vold.Mount // the records of a real one
			d.rig.adopt = func(r *http.Request) {
				var b struct{ Adopt, Placed []vold.AdoptEntry }
				_ = json.NewDecoder(r.Body).Decode(&b)
				mu.Lock()
				defer mu.Unlock()
				daemon.Adopt(b.Adopt)
				daemon.Placed(b.Placed)
			}
			b := swapStamp(t, d.root+"/b") // it is at c by then, with the ctime it got there
			b.CtimeNs = 0
			if len(tc.answer) > 1 {
				if n, _ := fmt.Sscanf(tc.answer[1], "OK %d", &b.CtimeNs); n == 1 && b.CtimeNs == 0 {
					b.CtimeNs = volSwapTouched
				}
			}
			want := []volSwapReq{
				{Path: d.root + "/n/a", Tmp: d.root + "/a", Move: true, Staged: swapStamp(t, d.root+"/a")},
				{Path: d.root + "/c", Tmp: d.root + "/b", Move: true, Staged: swapStamp(t, d.root+"/b"), Expect: swapStamp(t, d.root+"/c")},
				{Path: d.root + "/c", Tmp: d.root + "/d", Move: true, Staged: swapStamp(t, d.root+"/d"), Expect: b},
			}
			for p, f := range tc.placed {
				if f.ctimeNs == was {
					tc.placed[p] = file{f.vid, swapStamp(t, filepath.Join(d.root, p)).CtimeNs}
				}
			}
			asked, scriptMoved := 0, false
			volStageGuest(t, sbx, append([]string{volGuestStageCap, volGuestSwapCap}, tc.caps...), func(files []volSwapReq) (lines []string, failed string) {
				at := asked
				if len(tc.answer) == 1 && at == 2 { // the script moved it
					b.CtimeNs = swapStamp(t, d.root+"/c").CtimeNs
				}
				if asked += len(files); tc.slow > 0 || at != 0 && at != 2 || !reflect.DeepEqual(files, want[at:2+at/2]) {
					t.Fatalf("asked %+v after %d, want %+v", files, at, want) // two moves to c go in two calls
				}
				lines = tc.answer[min(at, len(tc.answer)):min(asked, len(tc.answer))]
				if len(tc.answer) == 1 {
					return nil, tc.answer[0]
				}
				for i, l := range lines {
					if strings.HasPrefix(l, "OK") {
						_ = os.Rename(files[i].Tmp, files[i].Path)
					}
				}
				return lines, ""
			}, func(cmd []string) {
				if cmd[2] != volNSScript {
					return
				}
				scriptMoved = scriptMoved || slices.Contains(cmd, "M")
				t.Cleanup(monoclock.Advance(tc.slow))
			})
			st := &volLogRunState{gate: volLogGate{mountID: mount}}
			_, n, err := volLogApply(context.Background(), st, sbx, mount, volLogFold(nil, entries), 0, func() bool { return false })
			st.gate.drop()

			if answered := tc.answer != nil || tc.caps == nil; (err == nil) != answered || scriptMoved == tc.moved {
				t.Errorf("%v; the script moved: %v", err, scriptMoved)
			}
			for p, f := range tc.placed {
				if f.ctimeNs == is {
					tc.placed[p] = file{f.vid, swapStamp(t, filepath.Join(d.root, p)).CtimeNs}
				}
			}
			for k, v := range tc.n {
				if n[k] != v {
					t.Errorf("counted %v, want %v", n, tc.n)
				}
			}
			mu.Lock()
			defer mu.Unlock()
			records := reflect.ValueOf(&daemon).Elem().FieldByName("adopt") // by path; nothing gives them all
			got := placed{}
			for _, k := range records.MapKeys() {
				if r := records.MapIndex(k); r.FieldByName("PlacedAt").Int() != 0 {
					v, _ := volimg.ParseULID(r.FieldByName("Vid").String())
					got[k.String()] = file{v[0], r.FieldByName("CtimeNs").Int()}
				}
			}
			if !reflect.DeepEqual(got, tc.placed) {
				t.Errorf("the daemon has in place %v, want %v", got, tc.placed)
			}
			if r := daemon.AdoptedFolders(); len(r) != 1 || r[0].Path != "n" || r[0].Ino == 0 {
				t.Errorf("the folder made is recorded as %+v", r)
			}
			done, _ := volSynced.Load(mount)
			for p, f := range tc.placed {
				if got, ok := done.(map[string]volSyncedFile)[p]; ok != (f.vid > 9 && f.ctimeNs != volSwapTouched) || ok && got.vid[0] != f.vid {
					t.Errorf("%s known as the writer's: %v %v", p, ok, got.vid)
				}
			}
			files := tree{}
			for _, p := range []string{"a", "b", "c", "d", "n/a"} {
				if b, err := os.ReadFile(filepath.Join(d.root, p)); err == nil {
					files[p] = string(b)
				}
			}
			if !reflect.DeepEqual(files, tc.tree) {
				t.Errorf("%v, want %v", files, tc.tree)
			}
			if _, e := os.Stat(d.root + "/gone"); (e == nil) != (err != nil) {
				t.Errorf("the folder that goes last: %v", e)
			}
		})
	}
}

// The script moves a file of a guest whose agent cannot. What a program puts at
// a name that was free, or saves at the old one, right before a command of the
// move, is kept.
func TestVolNSScriptMoveKeepsWhatAProgramDoes(t *testing.T) {
	for _, tc := range []struct {
		name, at, program string
		said              string
		want              string
	}{
		{"nobody comes", "", "", "OK", "dst=moved"},
		{"a file at the new name", "ln", "printf mine > dst", "KEPT", "dst=mine src=moved"},
		{"a link to nothing at the new name", "ln", "ln -s nothing dst", "KEPT", "dst->nothing src=moved"},
		{"a folder at the new name", "ln", "mkdir dst", "KEPT", "dst/ src=moved"},
		{"a link to a folder at the new name", "ln", "mkdir to; ln -s to dst", "KEPT", "dst->to src=moved to/"},
		{"saved at the old name", "mv", "printf mine > new; mv new src", "OK", "dst=mine"},
		{"saved at the old name later", "ln", "printf mine > src", "OK", "dst=moved src=mine"},
		{"removed at the old name", "mv", "rm src", "KEPT", ""},
		{"a folder at the old name", "mv", "rm src; mkdir src", "KEPT", "src/"},
		{"a file at either name", "ln", "printf mine > src; printf mine > dst", "KEPT", "dst=mine conflict=moved src=mine"},
		{"removed at the new name", "rm", "rm dst", "OK", ""},
		{"the mv fails", "mv", "exit 1", "KEPT", "src=moved"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, bin, path := t.TempDir(), t.TempDir(), os.Getenv("PATH")
			if tc.at != "" {
				if err := os.WriteFile(filepath.Join(bin, tc.at), []byte("#!/bin/sh\nPATH='"+path+"'\n[ -e "+bin+"/came ] || { : > "+bin+"/came; cd "+root+" && "+tc.program+"; }\nexec "+tc.at+" \"$@\"\n"), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(root+"/src", []byte("moved"), 0o644); err != nil {
				t.Fatal(err)
			}
			exp := volParseLocal(volGuardSh(t, volStatAllScript, root+"/src")).raw
			args := volNSArgs(func(p string) string { return filepath.Join(root, p) }, []volNSStep{{kind: 'M', e: volLogEntry{Op: "mv", Path: "dst", SrcPath: "src"}, expSrc: exp, expDst: "MISSING"}}, nil)
			t.Setenv("PATH", bin+":"+path)
			out := volGuardSh(t, args[2], args[4:]...)
			t.Setenv("PATH", path)
			if said, _, _ := strings.Cut(out, " "); said != tc.said {
				t.Errorf("it says %q, want %s", out, tc.said)
			}
			var has []string
			es, err := os.ReadDir(root)
			if err != nil {
				t.Fatal(err)
			}
			for _, e := range es {
				p := filepath.Join(root, e.Name())
				if strings.HasPrefix(e.Name(), "dst (conflict ") {
					b, _ := os.ReadFile(p)
					has = append(has, "conflict="+string(b))
				} else if to, err := os.Readlink(p); err == nil {
					has = append(has, e.Name()+"->"+to)
				} else if b, err := os.ReadFile(p); err == nil {
					has = append(has, e.Name()+"="+string(b))
				} else {
					has = append(has, e.Name()+"/")
				}
			}
			if got := strings.Join(has, " "); got != tc.want {
				t.Errorf("there is %q, want %q", got, tc.want)
			}
		})
	}
}

// volStageGuest is a guest with these capabilities. swap answers swap_files:
// lines, or an error, or, with neither, not at all; ran sees every command.
func volStageGuest(t *testing.T, sandboxID string, caps []string, swap func(files []volSwapReq) (lines []string, failed string), ran func(cmd []string)) {
	fakeGuest(t, sandboxID, func(req map[string]json.RawMessage, c net.Conn) {
		var op string
		_ = json.Unmarshal(req["op"], &op)
		switch op {
		case "agent_info":
			_ = writeJSON(c, volGuestResp{OK: true, Caps: append([]string{vold.GuestCap}, caps...)})
		case "exec":
			var cmd []string
			_ = json.Unmarshal(req["cmd"], &cmd)
			ran(cmd)
			volGuestExec(req, c)
		case "swap_files":
			var files []volSwapReq
			_ = json.Unmarshal(req["swaps"], &files)
			if lines, failed := swap(files); lines != nil || failed != "" {
				_ = writeJSON(c, volGuestFileResp{OK: failed == "", Error: failed, Results: lines})
			}
		default:
			t.Errorf("asked %s", op)
			_ = writeJSON(c, volGuestFileResp{Error: "unknown op: " + op})
		}
	})
}

// What an earlier step of the chunk moves has another ctime by then, so a later
// step on it expects none.
func TestVolLogPlanNSCtimes(t *testing.T) {
	g := newNSGuest(t)
	g.write("a", "one")
	g.write("b", "two")
	l := map[string]volLocal{}
	for p, s := range map[string]*volSwapStamp{"a": swapStamp(t, g.abs("a")), "b": swapStamp(t, g.abs("b"))} {
		x := g.stat(p)[p]
		x.ctimeNs, x.cline = s.CtimeNs, x.raw+"|"+time.Unix(0, s.CtimeNs).Format("2006-01-02 15:04:05.999999999 -0700")
		l[p] = x
	}
	known := versions{"a": {"A1", l["a"].raw}, "b": {"B1", l["b"].raw}}
	steps, _ := volLogPlanNS([]volLogEntry{mvEntry(1, "a", "c", "A2", "A1", ""), mvEntry(2, "b", "c", "B2", "B1", "A2"), mvEntry(3, "c", "d", "B3", "B2", "")}, l, known.cur, folders{}.of)
	if len(steps) != 3 {
		t.Fatalf("planned %+v", steps)
	}
	a, b := *swapStamp(t, g.abs("a")), *swapStamp(t, g.abs("b"))
	noCtime := func(s volSwapStamp) volSwapStamp { s.CtimeNs = 0; return s }
	if *steps[0].src != a || steps[0].dst != nil || *steps[1].src != b || *steps[1].dst != noCtime(a) || *steps[2].src != noCtime(b) || steps[2].dst != nil {
		t.Errorf("a %+v, b %+v: %+v", a, b, steps)
	}
}
