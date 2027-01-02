package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Coalescing: only a path's latest entry is applied, over any version along
// its writer's chain; a re-read or deferred entry never takes a path back to
// an older version.
func TestVolLogFoldCoalesces(t *testing.T) {
	es := []volLogEntry{
		{Seq: 1, Path: "x", Op: "put", Vid: "V1", BaseVid: "V0"},
		{Seq: 2, Path: "x", Op: "put", Vid: "V2", BaseVid: "V1"},
		{Seq: 3, Path: "y", Op: "put", Vid: "W1", BaseVid: ""},
		{Seq: 4, Path: "y", Op: "put", Vid: "W2", BaseVid: "Z9"},
		{Seq: 5, Path: "z", Op: "put", Vid: "Q1", BaseVid: ""},
		{Seq: 6, Path: "z", Op: "del", BaseVid: "Q1"},
		{Seq: 7, Path: ".git/index", Op: "put", Vid: "G1"},
	}
	got := volLogFold(nil, es)
	if len(got) != 3 {
		t.Fatalf("got %d paths", len(got))
	}
	x, y, z := got[0], got[1], got[2]
	if x.Vid != "V2" || x.skip || !x.bases["V0"] || !x.bases["V1"] || x.bases["V2"] || x.last != 2 {
		t.Errorf("x = %+v", x)
	}
	if !y.skip {
		t.Errorf("y folded across two writers: %+v", y)
	}
	if z.Op != "del" || !z.bases[""] || !z.bases["Q1"] {
		t.Errorf("z = %+v", z)
	}

	// A deferred fold, then the same page read again plus a newer entry:
	// the re-read entries are dropped, the newer one becomes the latest.
	again := volLogFold([]*volLogEff{x}, []volLogEntry{
		{Seq: 1, Path: "x", Op: "put", Vid: "V1", BaseVid: "V0"},
		{Seq: 2, Path: "x", Op: "put", Vid: "V2", BaseVid: "V1"},
		{Seq: 8, Path: "x", Op: "put", Vid: "V3", BaseVid: "V2"},
	})
	if len(again) != 1 || again[0].Vid != "V3" || again[0].skip || again[0].last != 8 || !again[0].bases["V2"] || !again[0].bases["V0"] {
		t.Fatalf("x after re-read = %+v", again[0])
	}
	// An older entry arriving after a newer one was folded never wins.
	stale := volLogFold(again, []volLogEntry{{Seq: 2, Path: "x", Op: "put", Vid: "V2", BaseVid: "V1"}})
	if stale[0].Vid != "V3" {
		t.Fatalf("an older entry replaced the latest: %+v", stale[0])
	}
}

// Ordering: removals and the newest small files go in the first (short)
// batch, big files last and alone, smallest first.
func TestVolLogPlanOrder(t *testing.T) {
	var effs []*volLogEff
	add := func(seq int64, p, op string, size int64, skip bool) {
		effs = append(effs, &volLogEff{volLogEntry: volLogEntry{Seq: seq, Path: p, Op: op, Size: size}, last: seq, skip: skip, bases: map[string]bool{}})
	}
	for i := int64(1); i <= 100; i++ {
		add(i, "churn/"+string(rune('a'+i%26))+"-"+time.Duration(i).String(), "put", 1000, false)
	}
	add(101, "big1", "put", 50<<20, false)
	add(102, "big2", "put", 4<<20, false)
	add(103, "gone", "del", 0, false)
	add(104, "two-writers", "put", 10, true)
	add(105, "fresh", "put", 10, false)
	steps, skipped := volLogPlan(effs, 0)
	if skipped != 1 {
		t.Errorf("skipped = %d", skipped)
	}
	if len(steps[0].puts) != volLogFirstBatch || steps[0].puts[0].Path != "fresh" || len(steps[0].dels) != 1 {
		t.Fatalf("first batch: %d puts, first %q, %d dels", len(steps[0].puts), steps[0].puts[0].Path, len(steps[0].dels))
	}
	n := len(steps)
	if steps[n-2].puts[0].Path != "big2" || steps[n-1].puts[0].Path != "big1" || len(steps[n-1].puts) != 1 {
		t.Errorf("big files not last and smallest first: %q %q", steps[n-2].puts[0].Path, steps[n-1].puts[0].Path)
	}
	total := 0
	for _, s := range steps {
		total += len(s.puts) + len(s.dels)
		var bytes int64
		for _, p := range s.puts {
			bytes += p.Size
		}
		if len(s.puts) > 1 && bytes > volLogBatchBytes {
			t.Errorf("a batch of %d bytes", bytes)
		}
	}
	if total != len(effs)-1 {
		t.Errorf("planned %d of %d", total, len(effs)-1)
	}
}

// A sync's apply phase yields its file gate to a change-log batch waiting
// between two chunks, and nothing else gets in on that yield.
func TestVolFileGateYieldsToTheLog(t *testing.T) {
	id := "mnt-yield-test"
	release := volFileGate(id)
	var order []string
	var step atomic.Int32
	logIn := make(chan struct{})
	go func() {
		r := volFileGateLog(id)
		order = append(order, "log")
		step.Add(1)
		r()
		close(logIn)
	}()
	otherIn := make(chan struct{})
	for volFileGateOf(id).waiters() < 1 {
		time.Sleep(time.Millisecond)
	}
	go func() {
		r := volFileGate(id)
		order = append(order, "other")
		r()
		close(otherIn)
	}()
	time.Sleep(20 * time.Millisecond)
	volFileGateYield(id) // returns holding the gate again, after the log batch
	<-logIn
	order = append(order, "sync")
	release()
	<-otherIn
	if strings.Join(order, ",") != "log,sync,other" && strings.Join(order, ",") != "log,other,sync" {
		t.Fatalf("order %v", order)
	}
	if order[0] != "log" {
		t.Fatalf("the log batch did not go first: %v", order)
	}
	// Nothing waiting: a yield is a no-op.
	r := volFileGate(id)
	volFileGateYield(id)
	r()
}

// fakeGuest serves the guest agent's vsock socket for sandboxID under a
// temporary dataRoot, answering each request with h.
func fakeGuest(t *testing.T, sandboxID string, h func(req map[string]json.RawMessage, c net.Conn)) {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "ptg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	old := dataRoot
	dataRoot = dir
	t.Cleanup(func() { dataRoot = old })
	jail := filepath.Join(dir, "vms", sandboxID)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", filepath.Join(jail, "vsock.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				br := bufio.NewReader(c)
				if _, err := br.ReadString('\n'); err != nil {
					return
				}
				_, _ = c.Write([]byte("OK 1\n"))
				bc := &bufConn{Conn: c, r: br}
				var req map[string]json.RawMessage
				if err := readJSON(bc, &req, 5*time.Second); err != nil {
					t.Logf("fake guest: read request: %v", err)
					return
				}
				h(req, bc)
			}()
		}
	}()
}

type bufConn struct {
	net.Conn
	r *bufio.Reader
}

func (b *bufConn) Read(p []byte) (int, error) { return b.r.Read(p) }

// stage_files: the bytes of every file reach the guest in order, and a file
// the guest could not stage comes back as that file's own failure while the
// rest of the batch stands.
func TestVolStageFilesPartialFailure(t *testing.T) {
	got := map[string]string{}
	fakeGuest(t, "sbx_stage", func(req map[string]json.RawMessage, c net.Conn) {
		var r struct {
			Op    string            `json:"op"`
			Files []volStageFileReq `json:"files"`
		}
		b, _ := json.Marshal(req)
		_ = json.Unmarshal(b, &r)
		if r.Op != "stage_files" {
			_ = writeJSON(c, volGuestFileResp{Error: "unknown op: " + r.Op})
			return
		}
		res := make([]string, len(r.Files))
		for i, f := range r.Files {
			buf := make([]byte, f.Size)
			if _, err := io.ReadFull(c, buf); err != nil {
				t.Logf("fake guest: read %s: %v", f.Path, err)
				return
			}
			if strings.Contains(f.Path, "bad") {
				res[i] = "no space left on device"
				continue
			}
			got[f.Path] = string(buf)
		}
		_ = writeJSON(c, volGuestFileResp{OK: true, Results: res})
	})
	body := map[string]string{"a": "alpha", "bad": "doomed", "c": ""}
	var items []volStageItem
	var abs []string
	for _, p := range []string{"a", "bad", "c"} {
		items = append(items, volStageItem{path: p, e: &volimg.Entry{Path: p, Size: uint64(len(body[p])), Mode: 0o100640, UID: 1000, GID: 1000}})
		abs = append(abs, "/mnt/v/.pt-repl."+p+".tmp")
	}
	g := volGuestFS{sandboxID: "sbx_stage", root: "/mnt/v"}
	res, err := g.stageFiles(context.Background(), abs, items, func(e *volimg.Entry, w io.Writer) error {
		_, err := io.WriteString(w, body[e.Path])
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if res[0] != "" || res[1] == "" || res[2] != "" {
		t.Fatalf("results %q", res)
	}
	if got["/mnt/v/.pt-repl.a.tmp"] != "alpha" || got["/mnt/v/.pt-repl.c.tmp"] != "" || len(got) != 2 {
		t.Fatalf("guest got %q", got)
	}
}

// A change-log run whose agent does not say what it can do changes nothing,
// and is run again. It does not take the agent for an old one: an old one's
// script looks at a file and then renames over it, and what a program wrote in
// between is lost.
func TestVolLogApplyAsksAgainWhatTheAgentCanDo(t *testing.T) {
	sbx, mount := "sbx_logcaps", "vm_logcaps"
	d := newSwapDrive(t, sbx, mount)
	d.base = d.commit("vc_base", d.has("f"))
	info := d.rig.info
	d.rig.info = func(mi *vold.MountInfo) { info(mi); mi.Policy.DriveLog = true }
	f := filepath.Join(d.root, "f")

	// A program writes to f after the script looked at it, before its rename.
	mv, err := exec.LookPath("mv")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "mv"), []byte("#!/bin/sh\nfor t; do :; done\nprintf mine >\"$t\"\nexec "+mv+" \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))

	var asked, swaps atomic.Int32
	volExecGuest(t, sbx, func(op string, req map[string]json.RawMessage, c net.Conn) {
		switch op {
		case "agent_info":
			if asked.Add(1) == 1 {
				_ = writeJSON(c, volGuestResp{Error: "try again"})
				return
			}
			_ = writeJSON(c, volGuestResp{OK: true, Caps: []string{vold.GuestCap, volGuestStageCap, volGuestSwapCap}})
		case "replace_file":
			var p string
			var size, mtime int64
			_ = json.Unmarshal(req["path"], &p)
			_ = json.Unmarshal(req["size"], &size)
			_ = json.Unmarshal(req["mtime_ns"], &mtime)
			b := make([]byte, size)
			_, _ = io.ReadFull(c, b)
			_ = os.WriteFile(p, b, 0o644)
			_ = os.Chtimes(p, time.Unix(0, mtime), time.Unix(0, mtime))
			_ = writeJSON(c, volGuestFileResp{OK: true})
		case "stage_files":
			var files []volStageFileReq
			_ = json.Unmarshal(req["files"], &files)
			for _, x := range files {
				b := make([]byte, x.Size)
				_, _ = io.ReadFull(c, b)
				_ = os.WriteFile(x.Path, b, 0o644)
				_ = os.Chtimes(x.Path, time.Unix(0, x.MtimeNs), time.Unix(0, x.MtimeNs))
			}
			_ = writeJSON(c, volGuestFileResp{OK: true, Results: make([]string, len(files))})
		case "swap_files":
			// The agent sees the program's write, and leaves the file.
			swaps.Add(1)
			_ = os.WriteFile(f, []byte("mine"), 0o644)
			_ = writeJSON(c, volGuestFileResp{OK: true, Results: []string{"KEPT"}})
		default:
			t.Errorf("asked %s", op)
			_ = writeJSON(c, volGuestFileResp{Error: "unknown op: " + op})
		}
	})
	next := make(chan json.RawMessage, 1)
	prevRun, prevMin := volLogRetryRun, volLogRetryMin
	volLogRetryRun, volLogRetryMin = func(p json.RawMessage) { next <- p }, time.Millisecond
	t.Cleanup(func() {
		volLogFollowUp(mount, nil, nil)
		volLogRetryRun, volLogRetryMin = prevRun, prevMin
		volLogSettle(sbx, mount, false)
		volLogCursorDrop(mount)
	})

	e := volLogEntry{Seq: 1, Path: "f", Op: "put", Vid: volimg.VidString([16]byte{2}), BaseVid: volimg.VidString([16]byte{1}), Size: 4, Inline: true, Mode: 0o100644, MtimeNs: 5, Data: []byte("head")}
	p, err := json.Marshal(volApplyTarget{SandboxID: sbx, MountID: mount, From: 1, Last: 1, Entries: []volLogEntry{e}})
	if err != nil {
		t.Fatal(err)
	}
	res, err := volCmdLogApply(context.Background(), p)
	if b, _ := os.ReadFile(f); string(b) != "old" {
		t.Fatalf("f holds %q after a run whose agent did not say what it can do (%v): what the program wrote is gone", b, res)
	}
	if err == nil || !strings.Contains(err.Error(), "try again") {
		t.Fatalf("the run ended with %v, %v", res, err)
	}
	select {
	case p = <-next:
	case <-time.After(5 * time.Second):
		t.Fatal("no run follows")
	}
	if res, err = volCmdLogApply(context.Background(), p); err != nil || swaps.Load() != 1 {
		t.Fatalf("the next run: %v, %v; swap_files asked %d times", res, err, swaps.Load())
	}
	if b, _ := os.ReadFile(f); string(b) != "mine" {
		t.Errorf("f holds %q, want what the program wrote", b)
	}
}

// An agent without vol1.stage (or one too old to answer agent_info) stages
// one file per call; only one that names the cap gets batches.
func TestVolGuestStageCapsFallback(t *testing.T) {
	for _, tc := range []struct {
		answer                                   volGuestResp
		noReplace, wantBatch, wantSwap, wantMove bool
	}{
		{volGuestResp{OK: true, Caps: []string{"vol1", "vol1.sync", "vol1.stage", "vol1.swap", "vol1.move"}}, false, true, true, true},
		{volGuestResp{OK: true, Caps: []string{"vol1", "vol1.sync", "vol1.stage", "vol1.swap"}}, false, true, true, false},
		{volGuestResp{OK: true, Caps: []string{"vol1", "vol1.sync", "vol1.stage"}}, false, true, false, false},
		{volGuestResp{OK: true, Caps: []string{"vol1", "vol1.sync"}}, false, false, false, false},
		{volGuestResp{OK: false, Error: "unknown op: agent_info"}, true, false, false, false},
	} {
		fakeGuest(t, "sbx_caps", func(req map[string]json.RawMessage, c net.Conn) {
			_ = writeJSON(c, tc.answer)
		})
		caps, err := (volGuest{}).nativeCaps(context.Background(), "sbx_caps")
		if err != nil {
			t.Fatal(err)
		}
		noRep, batch, swap, move := volStageCaps(caps)
		if noRep != tc.noReplace || batch != tc.wantBatch || swap != tc.wantSwap || move != tc.wantMove {
			t.Errorf("caps %v: noReplace=%v batch=%v swap=%v move=%v", tc.answer.Caps, noRep, batch, swap, move)
		}
	}
	items := []volStageItem{{e: &volimg.Entry{Size: 10}}, {e: &volimg.Entry{Size: volLogSmallFile + 1}}}
	if volStageBatchable(items) {
		t.Error("a big file went into a batch")
	}
}

// A move or folder op is a barrier: a file change that touches its paths or
// their folders never folds or reorders across it; an unrelated one still
// folds. A deferred fold keeps the barrier where it was.
func TestVolLogFoldNamespaceBarrier(t *testing.T) {
	es := []volLogEntry{
		{Seq: 1, Path: "a", Op: "put", Vid: "A1", BaseVid: ""},
		{Seq: 2, Path: "c", Op: "put", Vid: "C1", BaseVid: ""},
		{Seq: 3, Path: "b", Op: "mv", SrcPath: "a", SrcBaseVid: "A1", Vid: "A1"},
		{Seq: 4, Path: "d", Op: "mkdir", Vid: "D1"},
		{Seq: 5, Path: "a", Op: "put", Vid: "A2", BaseVid: ""},
		{Seq: 6, Path: "c", Op: "put", Vid: "C2", BaseVid: "C1"},
		{Seq: 7, Path: "d/x", Op: "put", Vid: "X1", BaseVid: ""},
	}
	got := volLogFold(nil, es)
	var order []string
	for _, e := range got {
		order = append(order, e.Path+"@"+e.Vid)
	}
	if want := "a@A1 c@C2 b@A1 d@D1 a@A2 d/x@X1"; strings.Join(order, " ") != want {
		t.Fatalf("fold order %q, want %q", strings.Join(order, " "), want)
	}
	steps, _ := volLogUnits(got, 0)
	if len(steps) != 3 || len(steps[0].puts) != 2 || len(steps[1].ns) != 2 || len(steps[2].puts) != 2 {
		t.Fatalf("steps %+v", steps)
	}
	// Deferred after the first step, then a newer edit of d/x and an rmdir
	// of the folder: the edit folds into the eff after the mkdir, the rmdir
	// goes last.
	rest := append(steps[1].effs(), steps[2].effs()...)
	again := volLogFold(rest, []volLogEntry{
		{Seq: 4, Path: "d", Op: "mkdir", Vid: "D1"}, // re-read: dropped
		{Seq: 8, Path: "d/x", Op: "del", BaseVid: "X1"},
		{Seq: 9, Path: "d", Op: "rmdir", BaseVid: "D1"},
		{Seq: 10, Path: "d/x", Op: "put", Vid: "X2", BaseVid: ""},
	})
	order = order[:0]
	for _, e := range again {
		order = append(order, e.Path+":"+e.Op)
	}
	if want := "b:mv d:mkdir d/x:del a:put d:rmdir d/x:put"; strings.Join(order, " ") != want {
		t.Fatalf("refold order %q, want %q", strings.Join(order, " "), want)
	}
}

// Fresh entries (past the round's cursor) go first, newest first; what
// earlier rounds put off follows oldest first, so an entry that missed its
// round is not passed over again by every newer append.
func TestVolLogPlanFreshFirstThenOldest(t *testing.T) {
	var effs []*volLogEff
	add := func(seq int64, p, op string, size int64) {
		effs = append(effs, &volLogEff{volLogEntry: volLogEntry{Seq: seq, Path: p, Op: op, Size: size}, last: seq, bases: map[string]bool{}})
	}
	for i := int64(1); i <= 300; i++ {
		add(i, fmt.Sprintf("old/%d", i), "put", 100)
	}
	add(301, "fresh/a", "put", 100)
	add(302, "fresh/b", "put", 100)
	add(303, "fresh/gone", "del", 0)
	add(50, "old/gone", "del", 0)
	add(304, "fresh/big", "put", 2<<20)
	add(10, "old/big", "put", 2<<20)
	steps, _ := volLogPlan(effs, 300)
	var order []string
	for _, s := range steps {
		for _, e := range s.puts {
			order = append(order, e.Path)
		}
	}
	want := []string{"fresh/b", "fresh/a", "old/1", "old/2"}
	if !slices.Equal(order[:4], want) {
		t.Fatalf("order starts %v, want %v", order[:4], want)
	}
	if order[len(order)-3] != "old/300" || order[len(order)-2] != "fresh/big" || order[len(order)-1] != "old/big" {
		t.Fatalf("order ends %v", order[len(order)-3:])
	}
	if d := steps[0].dels; len(d) != 2 || d[0].Path != "fresh/gone" || d[1].Path != "old/gone" {
		t.Fatalf("removals %v", d)
	}
	// Without a cursor (a run's first round) every entry is fresh: newest first.
	steps, _ = volLogPlan(effs, 0)
	if steps[0].puts[0].Path != "fresh/b" || steps[0].puts[2].Path != "old/300" {
		t.Fatalf("no cursor: starts %q %q", steps[0].puts[0].Path, steps[0].puts[2].Path)
	}
}

// A change-log run keeps the file gate across its batches while nobody else
// wants it, and past volLogGateSlice lets a waiting sync in; the sync then
// yields to the run's next batch.
func TestVolLogGateKeepsItAcrossBatches(t *testing.T) {
	id := "mnt-loggate-test"
	g := &volLogGate{mountID: id}
	g.take()
	g.between()
	if g.release == nil {
		t.Fatal("dropped the gate with nobody waiting")
	}
	syncIn := make(chan func())
	go func() { syncIn <- volFileGate(id) }()
	for !volFileGateOf(id).othersWaiting() {
		time.Sleep(time.Millisecond)
	}
	g.between()
	if g.release == nil {
		t.Fatal("dropped the gate before its slice")
	}
	select {
	case <-syncIn:
		t.Fatal("the sync got in while the run held the gate")
	case <-time.After(20 * time.Millisecond):
	}
	g.since = time.Now().Add(-volLogGateSlice)
	g.between()
	if g.release != nil {
		t.Fatal("kept the gate past its slice with a sync waiting")
	}
	release := <-syncIn
	logIn := make(chan struct{})
	go func() {
		g.take() // the run's next batch
		close(logIn)
	}()
	for volFileGateOf(id).waiters() < 1 {
		time.Sleep(time.Millisecond)
	}
	done := make(chan bool)
	go func() { done <- volFileGateYield(id) }()
	<-logIn
	g.drop()
	if !<-done {
		t.Fatal("the sync's yield let no batch in")
	}
	release()
}

// A sync's tracker holds what change-log batches touch from its start: the
// paths of a batch holding the gate when it starts, and of every batch
// after, with their folders and what is under them; not a batch that was
// over before it started, nor one after it stopped.
func TestVolLogTrackSeesWhatTheLogTouched(t *testing.T) {
	id := "mnt-logtrack-test"
	r := volFileGateLog(id)
	volLogTouch(id, []string{"before/x"})
	r()
	r = volFileGateLog(id)
	volLogTouch(id, []string{"inflight/f.txt", "inflight"})
	has, some, stop := volLogTrack(id)
	r()
	if some() != true || !has("inflight/f.txt") {
		t.Fatal("the batch holding the gate at the start is not tracked")
	}
	if has("before/x") {
		t.Fatal("a batch over before the start is tracked")
	}
	r = volFileGateLog(id)
	volLogTouch(id, []string{"made/dir"}) // a folder op
	r()
	for p, want := range map[string]bool{"made/dir": true, "made/dir/a/b": true, "made": true, "made/other": false, "x": false} {
		if has(p) != want {
			t.Errorf("has(%q) = %v", p, !want)
		}
	}
	stop()
	r = volFileGateLog(id)
	volLogTouch(id, []string{"after"})
	r()
	if has("after") {
		t.Fatal("tracked after stop")
	}
}

// volLogStepOf maps each eff to the index of the step that carries it.
func volLogStepOf(steps []volLogStep) map[*volLogEff]int {
	at := map[*volLogEff]int{}
	for k, s := range steps {
		for _, e := range s.effs() {
			at[e] = k
		}
	}
	return at
}

// A move or folder op orders only what it touches: file changes at other
// paths cross it and land in one batch, and the ops share one guest exec.
func TestVolLogUnitsDisjointCrossBarriers(t *testing.T) {
	got := volLogFold(nil, []volLogEntry{
		{Seq: 1, Path: "x", Op: "put", Vid: "X1"},
		{Seq: 2, Path: "b", Op: "mv", SrcPath: "a", SrcBaseVid: "A1", Vid: "A1"},
		{Seq: 3, Path: "y", Op: "put", Vid: "Y1"},
		{Seq: 4, Path: "d", Op: "mkdir", Vid: "D1"},
		{Seq: 5, Path: "e/z", Op: "put", Vid: "Z1"},
		{Seq: 6, Path: "q", Op: "rmdir", BaseVid: "Q1"},
		{Seq: 7, Path: "gone", Op: "del", BaseVid: "G1"},
	})
	steps, _ := volLogUnits(got, 0)
	if len(steps) != 2 || len(steps[0].ns) != 3 || len(steps[1].puts) != 3 || len(steps[1].dels) != 1 {
		t.Fatalf("steps %+v, want one exec of 3 ops then one batch of 3 puts + 1 del", steps)
	}
}

// Entries that touch the same path, a folder of it or a path under it keep
// their order across a move or folder op; the rest still go first.
func TestVolLogUnitsOverlapKeepsOrder(t *testing.T) {
	got := volLogFold(nil, []volLogEntry{
		{Seq: 1, Path: "p", Op: "put", Vid: "P1"},
		{Seq: 2, Path: "q", Op: "mv", SrcPath: "p", SrcBaseVid: "P1", Vid: "P1"},
		{Seq: 3, Path: "p", Op: "put", Vid: "P2"},
		{Seq: 4, Path: "d", Op: "mkdir", Vid: "D1"},
		{Seq: 5, Path: "d/x", Op: "put", Vid: "X1"},
		{Seq: 6, Path: "d/x", Op: "mv", SrcPath: "d/x0", Vid: "X0"},
		{Seq: 7, Path: "z", Op: "put", Vid: "Z1"},
		{Seq: 8, Path: "d", Op: "rmdir", BaseVid: "D1"},
	})
	steps, _ := volLogUnits(got, 0)
	at := volLogStepOf(steps)
	by := map[string]*volLogEff{}
	for _, e := range got {
		by[fmt.Sprintf("%d", e.Seq)] = e
	}
	before := func(a, b string) {
		t.Helper()
		if at[by[a]] >= at[by[b]] {
			t.Fatalf("seq %s (step %d) must run before seq %s (step %d): %+v", a, at[by[a]], b, at[by[b]], steps)
		}
	}
	before("1", "2") // put p, then the move away from p
	before("2", "3") // the move, then the new p
	before("4", "5") // the folder, then the file in it
	before("5", "6") // a put at d/x, then a move onto d/x
	if s := steps[at[by["6"]]].ns; at[by["6"]] != at[by["8"]] || s[0] != by["6"] || s[1] != by["8"] {
		t.Fatalf("the move onto d/x and the rmdir of d must run in one exec, in seq order: %+v", s)
	}
	if at[by["7"]] != at[by["1"]] {
		t.Fatalf("z must ride in the first batch: %+v", at)
	}
	if s := steps[at[by["4"]]].ns; at[by["4"]] != at[by["2"]] || s[0] != by["2"] {
		t.Fatalf("mv p->q and mkdir d must share one exec, in seq order: %+v", s)
	}
}

// A page shaped like the churn workload (writers renaming and creating in
// their own folders, nested new folders, deletes, the shared hot files)
// takes a handful of steps instead of one or more per stretch between
// moves, and every pair of entries that conflict still runs in order.
func TestVolLogUnitsChurnPage(t *testing.T) {
	rnd := rand.New(rand.NewSource(7))
	var es []volLogEntry
	seq := int64(0)
	cur := map[string]string{} // the version each path holds
	add := func(e volLogEntry) {
		seq++
		e.Seq, e.Size, e.BaseVid = seq, 100, cur[e.Path]
		switch e.Op {
		case "put", "mkdir":
			e.Vid = fmt.Sprintf("V%d", seq)
		case "mv":
			e.Vid, e.SrcBaseVid = cur[e.SrcPath], cur[e.SrcPath]
			delete(cur, e.SrcPath)
		}
		cur[e.Path] = e.Vid
		es = append(es, e)
	}
	type writer struct {
		files []string
		dirs  map[string]bool
	}
	ws := make([]*writer, 6)
	for i := range ws {
		ws[i] = &writer{dirs: map[string]bool{}}
	}
	for len(es) < 700 {
		w := rnd.Intn(len(ws))
		me := ws[w]
		root := fmt.Sprintf("w/c%d", w)
		pick := func() (int, bool) {
			if len(me.files) == 0 {
				return 0, false
			}
			return rnd.Intn(len(me.files)), true
		}
		switch r := rnd.Intn(70); {
		case r < 30: // create, often in new nested folders
			d := root
			for i := 0; i < []int{0, 0, 1, 2, 8}[rnd.Intn(5)]; i++ {
				d += fmt.Sprintf("/d%d", rnd.Intn(4))
				if !me.dirs[d] {
					me.dirs[d] = true
					add(volLogEntry{Path: d, Op: "mkdir"})
				}
			}
			p := fmt.Sprintf("%s/f%d.txt", d, rnd.Intn(60))
			if !slices.Contains(me.files, p) {
				me.files = append(me.files, p)
			}
			add(volLogEntry{Path: p, Op: "put"})
		case r < 46: // vim save, append
			if i, ok := pick(); ok {
				add(volLogEntry{Path: me.files[i], Op: "put"})
			}
		case r < 54: // delete
			if i, ok := pick(); ok {
				add(volLogEntry{Path: me.files[i], Op: "del"})
				me.files = slices.Delete(me.files, i, i+1)
			}
		case r < 63: // rename, case rename
			if i, ok := pick(); ok {
				src := me.files[i]
				dst := volimg.ParentOf(src) + fmt.Sprintf("/r%d-", rnd.Intn(1000)) + volimg.BaseOf(src)
				if !slices.Contains(me.files, dst) {
					add(volLogEntry{Path: dst, SrcPath: src, Op: "mv"})
					me.files[i] = dst
				}
			}
		case r < 64: // rmtree of an empty folder
			for d := range me.dirs {
				empty := true
				for _, f := range me.files {
					empty = empty && !strings.HasPrefix(f, d+"/")
				}
				for o := range me.dirs {
					empty = empty && !strings.HasPrefix(o, d+"/")
				}
				if empty {
					add(volLogEntry{Path: d, Op: "rmdir"})
					delete(me.dirs, d)
					break
				}
			}
		default: // the shared hot files
			add(volLogEntry{Path: fmt.Sprintf("shared/hot-%d.txt", rnd.Intn(3)), Op: "put"})
		}
	}
	got := volLogFold(nil, es)
	runs := 0
	for i := range got {
		if i == 0 || volLogNamespaceOp(got[i].Op) != volLogNamespaceOp(got[i-1].Op) {
			runs++
		}
	}
	steps, _ := volLogUnits(got, 0)
	t.Logf("%d entries, %d effs: %d stretches between barriers, %d steps", len(es), len(got), runs, len(steps))
	if runs < 100 || len(steps)*10 > runs {
		t.Fatalf("%d steps for %d stretches: want a tenth or fewer", len(steps), runs)
	}
	at := volLogStepOf(steps)
	if len(at) != len(got) {
		t.Fatalf("%d effs in steps, want %d", len(at), len(got))
	}
	pos := map[*volLogEff]int{}
	for _, s := range steps {
		for i, e := range s.ns {
			pos[e] = i
		}
	}
	paths := func(e *volLogEff) []string { return []string{e.Path, e.SrcPath} }
	conflict := func(a, b *volLogEff) bool {
		for _, p := range paths(a) {
			for _, q := range paths(b) {
				if p != "" && q != "" && (p == q || strings.HasPrefix(p, q+"/") || strings.HasPrefix(q, p+"/")) {
					return true
				}
			}
		}
		return false
	}
	for i, a := range got {
		for _, b := range got[i+1:] {
			if !conflict(a, b) {
				continue
			}
			sa, sb := at[a], at[b]
			if sa < sb || sa == sb && steps[sa].ns != nil && pos[a] < pos[b] {
				continue
			}
			t.Fatalf("%s %s (seq %d, step %d) and %s %s (seq %d, step %d) out of order", a.Op, a.Path, a.Seq, sa, b.Op, b.Path, b.Seq, sb)
		}
	}
}
