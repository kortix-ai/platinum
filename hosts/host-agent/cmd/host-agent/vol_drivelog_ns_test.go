package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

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
	steps, n := volLogPlanNS(entries, locals, known.cur)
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
	steps, _ = volLogPlanNS(entries, locals, after.cur)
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
	}, locals, known.cur)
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
