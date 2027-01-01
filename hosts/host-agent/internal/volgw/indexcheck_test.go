package volgw

import (
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// breakIndex rewrites ref's index without path, the way a delta that lost
// a create left it.
func breakIndex(r *mergeRig, ref volimg.CommitRef, path string) volimg.CommitRef {
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	x, err := volimg.WriteIndex(r.ctx, r.st, r.org, idx, []volimg.EntryOp{{Del: true, Path: path}})
	r.must(err)
	r.must(r.st.PutFile(r.ctx, volimg.CommitDir(r.org, r.vol, ref.CommitID)+"/index.bin", x.Raw))
	ref.IndexSha = x.Sha
	return ref
}

var logMu sync.Mutex

func checkingGateway(t *testing.T, r *mergeRig, logs *[]string, enforce bool) *Gateway {
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), IndexCheckEvery: 1, IndexCheckEnforce: enforce,
		Logf: func(f string, a ...any) {
			t.Logf(f, a...)
			logMu.Lock() // an index audit logs from its own goroutine
			*logs = append(*logs, f)
			logMu.Unlock()
		}})
	r.must(err)
	return g
}

// A side commit whose index lost a file its image holds would merge as that
// file's delete. Under IndexCheckEnforce the checked merge refuses it,
// blaming the job.
func TestMergeIndexCheckRefusesADivergedSide(t *testing.T) {
	r := newMergeRig(t, 0)
	head := foldHead(r)
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/n1", benchBytes(3, 2000))
	})
	a1 = breakIndex(r, a1, "a/n1")
	var logs []string
	g := checkingGateway(t, r, &logs, true)
	_, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
		Jobs: []MergeJob{driveJob("a1", "mA", a1, head, false)}})
	var ae *Error
	if !errors.As(err, &ae) || ae.Code != "index_diverged" || ae.Extra["failedJobId"] != "a1" || ae.Extra["retryable"] != false {
		t.Fatalf("merge: %v", err)
	}
	if !strings.Contains(ae.Msg, "a/n1") {
		t.Fatalf("message names no path: %s", ae.Msg)
	}
}

// By default the check only reports, as an audit run after the merge: the
// same diverged side merges as it would unchecked, the merge itself walks
// nothing (no index_checked in its stats), and the audit logs the side.
func TestMergeIndexCheckReportsADivergedSideByDefault(t *testing.T) {
	r := newMergeRig(t, 0)
	head := foldHead(r)
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/n1", benchBytes(3, 2000))
	})
	a1 = breakIndex(r, a1, "a/n1")
	var logs []string
	g := checkingGateway(t, r, &logs, false)
	out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
		Jobs: []MergeJob{driveJob("a1", "mA", a1, head, false)}})
	r.must(err)
	g.WaitAudits()
	if _, ok := out.Stats["index_checked"]; ok {
		t.Fatalf("the merge walked its images itself: %v", out.Stats)
	}
	reported, audited := false, false
	for _, l := range logs {
		reported = reported || strings.Contains(l, "index_diverged: %s")
		audited = audited || strings.Contains(l, "index audit of merge")
	}
	if !reported || !audited {
		t.Fatalf("divergence not reported by the audit: %q", logs)
	}
}

// The audit tells an inherited difference apart as the gate does: the side
// and the merged index each report it as inherited.
func TestMergeIndexAuditReportsAnInheritedDivergence(t *testing.T) {
	r := newMergeRig(t, 0)
	head := breakIndex(r, foldHead(r), "a/f0")
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "b/n1", benchBytes(3, 2000))
	})
	var logs []string
	g := checkingGateway(t, r, &logs, false)
	_, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
		Jobs: []MergeJob{driveJob("a1", "mA", a1, head, false)}})
	r.must(err)
	g.WaitAudits()
	inherited := 0
	for _, l := range logs {
		if strings.Contains(l, "index_diverged inherited") {
			inherited++
		}
	}
	if inherited != 2 {
		t.Fatalf("%d inherited reports, want 2: %q", inherited, logs)
	}
}

// A volume is audited at most once per indexAuditEvery, and never by two
// audits at once: a busy volume's samples past the first are dropped.
func TestMergeIndexAuditOncePerVolumeWindow(t *testing.T) {
	r := newMergeRig(t, 0)
	head := foldHead(r)
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/n1", benchBytes(3, 2000))
	})
	var logs []string
	g := checkingGateway(t, r, &logs, false)
	for i := 0; i < 3; i++ {
		_, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
			Jobs: []MergeJob{driveJob("a1", "mA", a1, head, false)}})
		r.must(err)
	}
	g.WaitAudits()
	audits := 0
	for _, l := range logs {
		if strings.Contains(l, "index audit of merge") {
			audits++
		}
	}
	if audits != 1 {
		t.Fatalf("%d audits of one volume within the window, want 1: %q", audits, logs)
	}
}

// A head whose index already lost a path (a commit indexed before the delta
// was exact) passes the difference on to every later index whose commit
// touches neither that inode's table block nor its directory. The check
// logs it as inherited and the merge goes on.
func TestMergeIndexCheckLetsAnInheritedDivergencePass(t *testing.T) {
	r := newMergeRig(t, 0)
	// a/f0 is inode 14; b/n1 lands on 23, in another inode-table block.
	head := breakIndex(r, foldHead(r), "a/f0")
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "b/n1", benchBytes(3, 2000))
	})
	var logs []string
	g := checkingGateway(t, r, &logs, true)
	out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
		Jobs: []MergeJob{driveJob("a1", "mA", a1, head, false)}})
	r.must(err)
	if out.Stats["index_checked"] != true {
		t.Fatalf("not checked: %v", out.Stats)
	}
	inherited := 0
	for _, l := range logs {
		if strings.Contains(l, "index_diverged inherited") {
			inherited++
		}
	}
	if inherited != 2 { // the side and the merged index
		t.Fatalf("%d inherited reports, want 2: %q", inherited, logs)
	}
	if tree := headTree(r, out); !hasLine(tree, "b/n1") {
		t.Fatalf("b/n1 not merged:\n%s", tree)
	}
}

// Off by default for nothing: a merge with no drive job is never sampled,
// and IndexCheckEvery below 0 turns the check off.
func TestMergeIndexCheckSampling(t *testing.T) {
	head := &volimg.Index{Root: &volimg.Root{EntryCount: 10}}
	drive := MergeReq{NewCommitID: "vc_x", Jobs: []MergeJob{{KeepBoth: true}}}
	plain := MergeReq{NewCommitID: "vc_x", Jobs: []MergeJob{{}}}
	g := &Gateway{cfg: Config{IndexCheckEvery: 1}}
	if !g.sampleIndexCheck(drive, head) || g.sampleIndexCheck(plain, head) {
		t.Fatal("every drive merge, and only those, is checked at 1")
	}
	g.cfg.IndexCheckMaxEntries = 5
	if g.sampleIndexCheck(drive, head) {
		t.Fatal("a head over the entry cap is checked")
	}
	g.cfg = Config{IndexCheckEvery: -1}
	if g.sampleIndexCheck(drive, head) {
		t.Fatal("checked while off")
	}
	g.cfg = Config{}
	n := 0
	for i := 0; i < 3200; i++ {
		drive.NewCommitID = "vc_" + strings.Repeat("x", i%7) + string(rune('a'+i%26)) + strings.Repeat("y", i/26)
		if g.sampleIndexCheck(drive, head) {
			n++
		}
	}
	if n < 50 || n > 150 { // about 1 in 32
		t.Fatalf("%d of 3200 sampled at the default", n)
	}
}
