package volimg

import (
	"context"
	"reflect"
	"testing"
)

// Review cases for the folder-removal / folder-resurrect rules. Each logs
// what the planner does and fails only where noted as a finding, so the
// file runs the same on main and on the PR.

func rat(n byte, tag string) string { return string([]byte{0, 1, 0, 0, 0, n}) + tag }

type rjob struct {
	sub  string
	opts PlanOpts
	B, M spec
}

func revRun(t *testing.T, H spec, jobs []rjob) (spec, [][]string, [][]string) {
	t.Helper()
	ctx := context.Background()
	st := NewMemStore()
	h := NewHeadView(buildIndex(t, st, copySpec(H)))
	var sk, ov [][]string
	for _, j := range jobs {
		b := buildIndex(t, st, copySpec(j.B))
		m := buildIndex(t, st, copySpec(j.M))
		ch, err := Diff(ctx, b, m)
		if err != nil {
			t.Fatal(err)
		}
		p, err := PlanJobOpts(ctx, h, b, m, ch, j.sub, j.opts)
		if err != nil {
			t.Fatal(err)
		}
		sk = append(sk, reports(p.Skipped))
		ov = append(ov, reports(p.Overwritten))
	}
	return flatten(t, h), sk, ov
}

func expectHead(t *testing.T, got, want spec, sk, ov [][]string) {
	t.Helper()
	t.Logf("head=%v skipped=%v overwritten=%v", got, sk, ov)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("FINDING: head %v, want %v", got, want)
	}
}

// 1. Git: the job removed a file in X/Y (X/Y's times moved, X untouched);
// head had removed X entirely. The PR keeps X/Y removed but X is brought
// back by ensureDir (R4) for the X/Y write it then skips: an empty X the
// remover deleted comes back.
func TestReviewGitNestedTimesOnlyResurrectsParent(t *testing.T) {
	v1, side := rat(1, "base"), rat(4, "side")
	got, sk, ov := revRun(t, spec{}, []rjob{{
		B: spec{"X": "d:" + v1, "X/Y": "d:" + v1, "X/Y/a": "f:" + v1},
		M: spec{"X": "d:" + v1, "X/Y": "d:" + side},
	}})
	expectHead(t, got, spec{}, sk, ov)
}

// Same, sub_path.
func TestReviewSubPathNestedTimesOnlyResurrectsParent(t *testing.T) {
	v1, side := rat(1, "base"), rat(4, "side")
	got, sk, ov := revRun(t, spec{"s": "d:" + v1}, []rjob{{
		sub: "s",
		B:   spec{"X": "d:" + v1, "X/Y": "d:" + v1, "X/Y/a": "f:" + v1},
		M:   spec{"X": "d:" + v1, "X/Y": "d:" + side},
	}})
	expectHead(t, got, spec{"s": "d:" + v1}, sk, ov)
}

// Drive mode, nested: sameCopy runs before ensureDir, so nothing comes back.
func TestReviewDriveNestedTimesOnly(t *testing.T) {
	v1, side := rat(1, "base"), rat(4, "side")
	got, sk, ov := revRun(t, spec{}, []rjob{{
		opts: PlanOpts{KeepBoth: true, SideVid: vidOf(side)},
		B:    spec{"X": "d:" + v1, "X/Y": "d:" + v1, "X/Y/a": "f:" + v1},
		M:    spec{"X": "d:" + v1, "X/Y": "d:" + side},
	}})
	expectHead(t, got, spec{}, sk, ov)
}

// 2. Git: A removes X (merged first). B, whose base had X, ran
// `rm -rf X && mkdir X` (a new, empty folder: new inode, same mode) and
// commits after A. B's acked mkdir: kept on main (R1), dropped on the PR,
// since sameDirMeta ignores Ino/Igen.
func TestReviewGitRemadeEmptyFolderAfterRemoval(t *testing.T) {
	v1, sideA, sideB := rat(1, "base"), rat(3, "A"), rat(4, "B")
	got, sk, ov := revRun(t, spec{"X": "d:" + v1}, []rjob{
		{B: spec{"X": "d:" + v1}, M: spec{"": "d:" + sideA}},                    // A: rmdir X
		{B: spec{"X": "d:" + v1}, M: spec{"": "d:" + sideB, "X": "d:" + sideB}}, // B: rmdir X; mkdir X
	})
	expectHead(t, got, spec{"X": "d:" + sideB}, sk, ov)
}

// 3. Git: two writers both clean up X. B removes X/a only (X's times move:
// head's X takes B's vid through R12). A, whose base had X and X/a, runs
// rm -rf X after. Main: X gone. PR: X/a gone, empty X kept
// (delete_lost_to_newer_remote).
func TestReviewGitConcurrentCleanupLeavesEmptyFolder(t *testing.T) {
	v1, sideA, sideB := rat(1, "base"), rat(3, "A"), rat(2, "B")
	got, sk, ov := revRun(t, spec{"X": "d:" + v1, "X/a": "f:" + v1}, []rjob{
		{B: spec{"X": "d:" + v1, "X/a": "f:" + v1}, M: spec{"X": "d:" + sideB}}, // B: rm X/a
		{B: spec{"X": "d:" + v1, "X/a": "f:" + v1}, M: spec{"": "d:" + sideA}},  // A: rm -rf X
	})
	expectHead(t, got, spec{}, sk, ov)
}

// 3b. Git: another writer made and removed a temp file in X/Y (X/Y re-vid'd
// by R12, nothing else). A's rm -rf X removes its seen files but leaves the
// X/Y skeleton.
func TestReviewGitRmRfAfterNetZeroChurn(t *testing.T) {
	v1, sideA, sideB := rat(1, "base"), rat(3, "A"), rat(2, "B")
	H := spec{"X": "d:" + v1, "X/Y": "d:" + v1, "X/Y/f": "f:" + v1}
	got, sk, ov := revRun(t, H, []rjob{
		{B: copySpec(H), M: spec{"X": "d:" + v1, "X/Y": "d:" + sideB, "X/Y/f": "f:" + v1}}, // B: touch+rm X/Y/tmp
		{B: copySpec(H), M: spec{"": "d:" + sideA}},                                        // A: rm -rf X
	})
	expectHead(t, got, spec{}, sk, ov)
}

// 4. Drive: the same net-zero churn by B does not move head's folder vid
// (sameCopy skip), so A's rm -rf still removes everything.
func TestReviewDriveRmRfAfterNetZeroChurn(t *testing.T) {
	v1, sideA, sideB := rat(1, "base"), rat(3, "A"), rat(2, "B")
	H := spec{"X": "d:" + v1, "X/Y": "d:" + v1, "X/Y/f": "f:" + v1}
	got, sk, ov := revRun(t, H, []rjob{
		{opts: PlanOpts{KeepBoth: true, SideVid: vidOf(sideB)}, B: copySpec(H), M: spec{"X": "d:" + v1, "X/Y": "d:" + sideB, "X/Y/f": "f:" + v1}},
		{opts: PlanOpts{KeepBoth: true, SideVid: vidOf(sideA)}, B: copySpec(H), M: spec{"": "d:" + sideA}},
	})
	expectHead(t, got, spec{}, sk, ov)
}

// 5. Drive loose rule: the remover's base holds X with its own vid (tick 5,
// its times moved); C re-made X at tick 4 (before the remover's base
// commit, merged after it). The remover's rmdir happened after tick 5, so
// by write time it is the later change: X removed (LWW-consistent).
func TestReviewDriveLooseRuleOrder(t *testing.T) {
	own, remade, side := rat(5, "own"), rat(4, "C"), rat(6, "side")
	got, sk, ov := revRun(t, spec{"X": "d:" + remade}, []rjob{{
		opts: PlanOpts{KeepBoth: true, SideVid: vidOf(side)},
		B:    spec{"X": "d:" + own},
		M:    spec{"": "d:" + side},
	}})
	t.Logf("loose rule (head older than base): head=%v skipped=%v ov=%v", got, sk, ov)
	// Same ms tick from two hosts: not "after", so removed.
	got, sk, ov = revRun(t, spec{"X": "d:" + rat(5, "C")}, []rjob{{
		opts: PlanOpts{KeepBoth: true, SideVid: vidOf(side)},
		B:    spec{"X": "d:" + own},
		M:    spec{"": "d:" + side},
	}})
	t.Logf("same tick: head=%v skipped=%v", got, sk)
}

// 6. Drive: chmod of X by B (mode changes) after A removed X: resurrected
// (R1 as before). xattr-only change also resurrects (sameDirMeta compares
// Xattrs) — but the drive path's sameCopy check runs first and ignores
// xattrs, so in drive mode an xattr-only change is still dropped.
func TestReviewDriveXattrOnlyAfterRemoval(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	v1, side := rat(1, "base"), rat(4, "side")
	h := NewHeadView(buildIndex(t, st, spec{}))
	b := buildIndex(t, st, spec{"X": "d:" + v1})
	mx := &Entry{Path: "X", Type: TypeDir, Mode: 0o40755, Vid: vidOf(side), Xattrs: []byte("user.k\x00v")}
	root := &Entry{Path: "", Type: TypeDir, Mode: 0o40755, Vid: vidOf("root")}
	m, err := WriteIndex(ctx, st, "org", nil, []EntryOp{{Entry: root}, {Entry: mx}})
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range []PlanOpts{{}, {KeepBoth: true, SideVid: vidOf(side)}} {
		h = NewHeadView(buildIndex(t, st, spec{}))
		ch, _ := Diff(ctx, b, m)
		if _, err := PlanJobOpts(ctx, h, b, m, ch, "", o); err != nil {
			t.Fatal(err)
		}
		t.Logf("keepBoth=%v xattr-only change after removal: head=%v", o.KeepBoth, flatten(t, h))
	}
}
