package main

import (
	"context"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// statC is statAll's batched stat (with the ctime) over paths of g.
func (g nsGuest) statC(paths ...string) map[string]volLocal {
	g.t.Helper()
	args := []string{"-c", volStatAllScript, "sh"}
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

// runLines executes the planned steps as runNS does and returns its answer lines.
func (g nsGuest) runLines(steps []volNSStep) []string {
	g.t.Helper()
	args := volNSArgs(g.abs, steps, nil)
	out, err := exec.Command(args[0], args[1:]...).Output()
	if err != nil {
		g.t.Fatalf("step script: %v", err)
	}
	return strings.Split(strings.TrimRight(string(out), "\n"), "\n")
}

func nsVid(t *testing.T, s string) [16]byte {
	t.Helper()
	v, err := volimg.ParseULID(s)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func nsIndex(t *testing.T, entries ...*volimg.Entry) *volimg.Index {
	t.Helper()
	ops := []volimg.EntryOp{{Entry: &volimg.Entry{Path: "", Type: volimg.TypeDir, Mode: 0o40755}}}
	for _, e := range entries {
		ops = append(ops, volimg.EntryOp{Entry: e})
	}
	idx, err := volimg.WriteIndex(context.Background(), volimg.NewMemStore(), "org", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	return idx
}

// A reader whose commit holds a writer's folder gets, in one log run, the
// writer's removal of it, its mkdir again and its removal again. Its next
// commit finds its base's folder gone: that removal is the writer's, so the
// commit sends no rmdir to the log (and is foreign-only). The mkdir's record
// by inode, written after the run, used to replace the removal recorded
// ahead of it, and the reader logged the rmdir as its own: applied by the
// writer's lagging log run, it removed the writer's folder made since.
func TestVolLogNSReaderCommitsNoRmdirOfALoggedRemoval(t *testing.T) {
	ctx := context.Background()
	v0, v1 := vidAt(1_000, 'a'), vidAt(3_000, 'b')
	g := newNSGuest(t)
	g.mkdir("w/e05")
	locals := g.statC("w", "w/e05")
	l := locals["w/e05"]
	if l.ctimeNs == 0 {
		t.Skip("no ctime from this stat")
	}
	base := nsIndex(t,
		&volimg.Entry{Path: "w", Type: volimg.TypeDir, Mode: 0o40755, Ino: locals["w"].ino, Vid: nsVid(t, v0)},
		&volimg.Entry{Path: "w/e05", Type: volimg.TypeDir, Mode: 0o40755, Ino: l.ino, CtimeNs: l.ctimeNs, Vid: nsVid(t, v0)})
	entries := []volLogEntry{
		{Seq: 1, Op: "rmdir", Path: "w/e05", BaseVid: v0},
		{Seq: 2, Op: "mkdir", Path: "w/e05", Vid: v1},
		{Seq: 3, Op: "rmdir", Path: "w/e05", BaseVid: v1},
	}
	steps, _ := volLogPlanNS(entries, locals, versions{}.cur, func(p string, l volLocal) volNSFolder {
		return volLogFolderOf(ctx, nil, base, p, l)
	})
	var planned []string
	for _, s := range steps {
		planned = append(planned, string(s.kind))
	}
	if strings.Join(planned, "") != "RKR" {
		t.Fatalf("planned %v, want R K R", planned)
	}
	// vold keeps the last record per path: those written ahead, then the
	// ones the answers leave.
	recs := map[string]vold.AdoptEntry{}
	for _, r := range volNSRecords(steps, 1) {
		recs[r.Path] = r
	}
	lines := g.runLines(steps)
	for i, l := range lines {
		if !strings.HasPrefix(l, "OK") {
			t.Fatalf("step %d answered %q", i, l)
		}
	}
	for _, r := range volNSMadeRecords(steps, lines, time.Now(), nil) {
		r.PlacedAt = 1 // reported
		recs[r.Path] = r
	}
	if g.exists("w/e05") {
		t.Fatal("the folder is still there")
	}
	var adopt []vold.AdoptEntry
	gone := map[string]bool{}
	for _, r := range recs {
		adopt = append(adopt, r)
		if r.Gone {
			gone[r.Path] = true
		}
	}
	// The reader's next commit: its base's folder is gone, nothing else.
	commit := "vc_01M6FA961XT6QG09SV3CC5AWMN"
	ops := []volimg.EntryOp{{Del: true, Path: "w/e05"}}
	volAdoptOps(ops, adopt, nil)
	if got := volLogChanges(ctx, base, ops, commit, gone); len(got) != 0 {
		t.Fatalf("the reader logged %+v as its own (records %+v)", got, recs)
	}
	if fo, _ := volForeignOnly(ctx, base, ops, commit, adopt, true); !fo {
		t.Errorf("a commit of the log's removal alone is not foreign-only (records %+v)", recs)
	}
}

// A writer removes its folder and makes it again; ext4 gives the new one the
// removed one's inode number. Until its next commit lands, the mount's
// commit still holds the removed folder under that number. A late rmdir of
// the removed folder's version (or a mount's stale one) must leave the new
// folder alone: it is not the committed folder (its ctime is the mkdir's).
// The committed folder itself, untouched, is still removed.
func TestVolLogNSStaleRmdirSparesAFolderMadeAgain(t *testing.T) {
	ctx := context.Background()
	v1 := vidAt(2_000, 'w')
	g := newNSGuest(t)
	g.mkdir("w/e05")
	locals := g.statC("w/e05")
	l := locals["w/e05"]
	if l.ctimeNs == 0 {
		t.Skip("no ctime from this stat")
	}
	entries := []volLogEntry{{Seq: 1, Op: "rmdir", Path: "w/e05", BaseVid: v1}}
	plan := func(ctimeNs int64) ([]volNSStep, map[string]int) {
		mIdx := nsIndex(t,
			&volimg.Entry{Path: "w", Type: volimg.TypeDir, Mode: 0o40755},
			&volimg.Entry{Path: "w/e05", Type: volimg.TypeDir, Mode: 0o40755, Ino: l.ino, CtimeNs: ctimeNs, Vid: nsVid(t, v1)})
		return volLogPlanNS(entries, locals, versions{}.cur, func(p string, l volLocal) volNSFolder {
			return volLogFolderOf(ctx, nil, mIdx, p, l)
		})
	}
	// Committed as the folder removed 5 s before this one was made.
	steps, n := plan(l.ctimeNs - 5*int64(time.Second))
	if len(steps) != 0 || n["kept"] != 1 {
		t.Fatalf("a removal of the committed folder planned against the one made again: %+v %v", steps, n)
	}
	if !g.exists("w/e05") {
		t.Fatal("the folder made again is gone")
	}
	steps, _ = plan(l.ctimeNs)
	if len(steps) != 1 || steps[0].kind != 'R' {
		t.Fatalf("the committed folder, untouched, is not removed: %+v", steps)
	}
	if lines := g.runLines(steps); lines[0] != "OK" || g.exists("w/e05") {
		t.Fatalf("answers %v, still there %v", lines, g.exists("w/e05"))
	}
}

// A receiver's record of a folder the log made names it by inode alone.
// The writer removed that folder and made it again; the receiver's commit
// since holds the folder under the same inode at a newer version, and the
// guest's folder has changed after that commit (a folder made inside it).
// A late rmdir of the record's old version must leave the folder alone:
// planned against the record, it removed the folder, and the receiver's next
// commit took it out of head for every mount, its writer's too.
func TestVolLogNSStaleRecordSparesAFolderTheCommitHoldsNewer(t *testing.T) {
	ctx := context.Background()
	vOld, vNew := vidAt(1_000, 'a'), vidAt(4_000, 'b')
	g := newNSGuest(t)
	g.mkdir("w/e04")
	locals := g.statC("w/e04")
	l := locals["w/e04"]
	if l.ctimeNs == 0 {
		t.Skip("no ctime from this stat")
	}
	copied := map[string]vold.AdoptEntry{"w/e04": {Path: "w/e04", Vid: vOld, Dir: true, Ino: l.ino, LogAt: 1}}
	entries := []volLogEntry{{Seq: 9, Op: "rmdir", Path: "w/e04", BaseVid: vOld}}
	plan := func(mVid string, ctimeNs int64) ([]volNSStep, map[string]int) {
		mIdx := nsIndex(t,
			&volimg.Entry{Path: "w", Type: volimg.TypeDir, Mode: 0o40755},
			&volimg.Entry{Path: "w/e04", Type: volimg.TypeDir, Mode: 0o40755, Ino: l.ino, CtimeNs: ctimeNs, Vid: nsVid(t, mVid)})
		return volLogPlanNS(entries, locals, versions{}.cur, func(p string, l volLocal) volNSFolder {
			return volLogFolderOf(ctx, copied, mIdx, p, l)
		})
	}
	// The commit holds it newer, as it was before the guest changed it.
	if steps, n := plan(vNew, l.ctimeNs-5*int64(time.Second)); len(steps) != 0 || n["kept"] != 1 {
		t.Fatalf("a late rmdir of the record's old version planned against the folder the commit holds newer: %+v %v", steps, n)
	}
	// The record's own version, committed and changed since: still the
	// record's folder, removed as before.
	if steps, _ := plan(vOld, l.ctimeNs-5*int64(time.Second)); len(steps) != 1 || steps[0].kind != 'R' {
		t.Fatalf("the record's folder is not removed: %+v", steps)
	}
	// The commit's newer folder, untouched since: its version decides (newer
	// than the rmdir's base, so kept), as before.
	if steps, n := plan(vNew, l.ctimeNs); len(steps) != 0 || n["kept"] != 1 {
		t.Fatalf("the committed newer folder is not kept: %+v %v", steps, n)
	}
	if !g.exists("w/e04") {
		t.Fatal("the folder is gone")
	}
}

// A writer removes its folder and makes it again a moment later; ext4 gives
// the new one the removed one's inode number. A sync whose head removed the
// old folder (the mount's commit, from before the mkdir, still holds it) must
// leave the new one alone: it removed it by the number, and the writer's next
// commit took the folder out of head for every mount, its writer's too. The
// committed folder itself, untouched, is still removed.
func TestVolSyncSparesAFolderMadeAgainUnderItsInode(t *testing.T) {
	g := newNSGuest(t)
	g.mkdir("w/e04")
	l := g.statC("w/e04")["w/e04"]
	if l.ctimeNs == 0 {
		t.Skip("no ctime from this stat")
	}
	committed := func(ino uint64, ctimeNs int64) *volimg.Entry {
		return &volimg.Entry{Path: "w/e04", Type: volimg.TypeDir, Mode: 0o40755, Ino: ino, CtimeNs: ctimeNs}
	}
	for _, c := range []struct {
		name string
		b    *volimg.Entry
		keep bool
	}{
		{"the committed folder, untouched", committed(l.ino, l.ctimeNs), false},
		{"made again under the committed folder's inode", committed(l.ino, l.ctimeNs-5*int64(time.Second)), true},
		{"made again under another inode", committed(l.ino+1, l.ctimeNs), true},
		{"a commit that indexed no ctime", committed(l.ino, 0), false},
	} {
		if got := volSyncFolderMadeAgain(c.b, l); got != c.keep {
			t.Errorf("%s: made again %v, want %v", c.name, got, c.keep)
		}
	}
}
