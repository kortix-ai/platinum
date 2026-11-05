package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A volume.logapply carrying its append's rows (VolCapability 13), in the
// control plane's shape (vol/driveLog.ts fanOutFresh): parsed into entries a
// log read would have given.
func TestVolLogApplyPayloadCarriesEntries(t *testing.T) {
	payload := json.RawMessage(`{"sandboxId":"sbx_x","mountId":"vm_x","from":8,"prev":7,"last":9,"entries":[
	  {"seq":8,"path":"d/a","op":"put","vid":"V1","baseVid":"","size":3,"mountId":"vm_w","at":5,"inline":true,"mode":33188,"uid":0,"gid":0,"mtimeNs":"1700000000000000001","data":"YWJj","commit":{"commitId":"vc_1","imageSha":"i","indexSha":"x","sizeBytes":1}},
	  {"seq":9,"path":"d/b","op":"del","vid":"","baseVid":"V0","size":0,"mountId":"vm_w","at":5,"commit":{"commitId":"vc_1","imageSha":"i","indexSha":"x","sizeBytes":1}}]}`)
	p, err := volParseApplyTarget("volume.logapply", payload)
	if err != nil {
		t.Fatal(err)
	}
	if p.Prev != 7 || p.Last != 9 || len(p.Entries) != 2 {
		t.Fatalf("prev %d last %d entries %d", p.Prev, p.Last, len(p.Entries))
	}
	e := p.Entries[0]
	if e.Seq != 8 || string(e.Data) != "abc" || e.MtimeNs != 1700000000000000001 || !e.Inline || e.Commit.CommitID != "vc_1" {
		t.Fatalf("entry = %+v", e)
	}
	// A payload from before (or from a host-made follow-up) has none.
	q, err := volParseApplyTarget("volume.logapply", json.RawMessage(`{"sandboxId":"sbx_x","mountId":"vm_x","from":8}`))
	if err != nil || q.Entries != nil || q.Last != 0 {
		t.Fatalf("plain payload: %+v %v", q, err)
	}
}

// The rows are taken only when they follow on from the cursor; a gap, a run
// already past them, or a command without rows reads the log.
func TestVolLogApplyInlineOnlyFromTheCursor(t *testing.T) {
	es := []volLogEntry{{Seq: 8, Path: "a"}, {Seq: 9, Path: "b"}}
	p := volApplyTarget{Prev: 7, Last: 9, Entries: es}
	for _, c := range []struct {
		after    int64
		ok       bool
		seqs     []int64
		wantLast int64
	}{
		{after: 7, ok: true, seqs: []int64{8, 9}, wantLast: 9},
		{after: 8, ok: true, seqs: []int64{9}, wantLast: 9},
		{after: 6, ok: false, wantLast: 6}, // missed seq 7: read
		{after: 9, ok: false, wantLast: 9}, // had them already: read for anything newer
		{after: 12, ok: false, wantLast: 12},
	} {
		r := &volLogRun{}
		r.keep(p, 0)
		got, last, ok := r.take(c.after)
		var seqs []int64
		for _, e := range got {
			seqs = append(seqs, e.Seq)
		}
		if ok != c.ok || last != c.wantLast || !reflect.DeepEqual(seqs, c.seqs) {
			t.Errorf("after %d: ok %v last %d seqs %v, want ok %v last %d seqs %v", c.after, ok, last, seqs, c.ok, c.wantLast, c.seqs)
		}
	}
	for _, q := range []volApplyTarget{{Prev: 7, Last: 9, Entries: []volLogEntry{}}, {From: 8}} {
		r := &volLogRun{}
		if r.keep(q, 0) {
			t.Errorf("%+v: a command without rows is not kept", q)
		}
		if _, _, ok := r.take(7); ok {
			t.Errorf("%+v: a command without rows must read the log", q)
		}
	}
}

// Commands that arrive while a run goes on carry their rows to it: each one
// that follows on from where the one before ends is applied from what it
// carried, in one round, and only a gap sends the round to the log. Rows the
// cursor is past are dropped unused; rows past a gap wait for the read that
// fills it.
func TestVolLogRunTakesCoalescedRowsThatFollowOn(t *testing.T) {
	cmd := func(prev, last int64) volApplyTarget {
		var es []volLogEntry
		for s := prev + 1; s <= last; s++ {
			es = append(es, volLogEntry{Seq: s, Path: fmt.Sprintf("f%d", s), Data: []byte("x")})
		}
		return volApplyTarget{Prev: prev, Last: last, Entries: es}
	}
	seqs := func(es []volLogEntry) (out []int64) {
		for _, e := range es {
			out = append(out, e.Seq)
		}
		return out
	}
	r := &volLogRun{}
	// Arrival order is not seq order; 9..10 is past a gap (seq 8 is in no command).
	for _, c := range []volApplyTarget{cmd(2, 4), cmd(0, 2), cmd(8, 10), cmd(4, 7)} {
		if !r.keep(c, 0) {
			t.Fatalf("command %d..%d not kept", c.Prev+1, c.Last)
		}
	}
	if r.keep(cmd(1, 3), 3) {
		t.Fatal("a command the cursor is past was kept")
	}
	got, last, ok := r.take(1) // the run's cursor: seq 1 applied already
	if !ok || last != 7 || !reflect.DeepEqual(seqs(got), []int64{2, 3, 4, 5, 6, 7}) {
		t.Fatalf("take(1) = %v %d %v, want 2..7 to 7", seqs(got), last, ok)
	}
	if len(r.carried) != 1 || r.carriedN != 2 || r.carriedB != 2 {
		t.Fatalf("left %+v (n %d, b %d), want only 9..10", r.carried, r.carriedN, r.carriedB)
	}
	if _, last, ok := r.take(7); ok || last != 7 {
		t.Fatalf("take(7) across the gap = %d %v, want a log read", last, ok)
	}
	// The read filled the gap (the cursor is at 8): the rest follows on.
	if got, last, ok := r.take(8); !ok || last != 10 || !reflect.DeepEqual(seqs(got), []int64{9, 10}) {
		t.Fatalf("take(8) = %v %d %v, want 9..10", seqs(got), last, ok)
	}
	if len(r.carried) != 0 || r.carriedN != 0 || r.carriedB != 0 {
		t.Fatalf("left %+v", r.carried)
	}
	// A read that went past kept rows drops them unused.
	r.keep(cmd(10, 12), 0)
	if _, _, ok := r.take(15); ok || len(r.carried) != 0 {
		t.Fatalf("rows behind the cursor taken or kept: %+v", r.carried)
	}
	// Bounded: past volLogCarriedMaxEntries a command's rows are dropped.
	r = &volLogRun{}
	big := volApplyTarget{Prev: 0, Last: volLogCarriedMaxEntries, Entries: make([]volLogEntry, volLogCarriedMaxEntries)}
	if !r.keep(big, 0) || r.keep(cmd(volLogCarriedMaxEntries, volLogCarriedMaxEntries+1), 0) {
		t.Fatal("the bound on kept rows did not hold")
	}
}

// A command's carried rows end at its Last, but the log may have moved on
// while it sat pending: an append that found it pending queued nothing of
// its own (any control plane, old or new, does). So a run that applied the
// carried rows reads the log after them and takes what came since.
func TestVolLogApplyReadsAfterCarriedRows(t *testing.T) {
	const sbx, mount = "sbx_carried", "vm_carried"
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	gw, err := volgw.New(volgw.Config{Store: volimg.NewMemStore(), ScratchDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	// The log holds seq 3 past the command's rows (1..2).
	var mu sync.Mutex
	var reads []string
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/mounts/"+mount+"/log") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		mu.Lock()
		reads = append(reads, r.URL.Query().Get("after"))
		mu.Unlock()
		page := volLogPage{Last: 3}
		if r.URL.Query().Get("after") == "2" {
			page.Entries = []volLogEntry{{Seq: 3, Path: "c", Op: "del", BaseVid: "V3", MountID: "vm_writer2"}}
		}
		_ = json.NewEncoder(w).Encode(page)
	}))
	t.Cleanup(cp.Close)
	prevCP := cpURL
	cpURL = cp.URL
	t.Cleanup(func() { cpURL = prevCP })
	// vold serves the mount as another sandbox's: every round applies
	// nothing to a guest (skipped), so the test sees only what is read.
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/mounts/"+mount) {
			mi := vold.MountInfo{MountPath: "/mnt/drive"}
			mi.MountID, mi.SandboxID, mi.Generation = mount, "sbx_someone_else", 1
			_ = json.NewEncoder(w).Encode(mi)
			return
		}
		_, _ = w.Write([]byte(`{}`))
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	prevGW := volGW.Swap(gw)
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volGW.Store(prevGW)
		volLogMu.Lock()
		delete(volLogCursors, mount)
		delete(volLogPending, mount)
		volLogMu.Unlock()
		volLogFollowUp(mount, nil, nil)
	})
	payload, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "from": 2, "prev": 1, "last": 2,
		"entries": []volLogEntry{{Seq: 2, Path: "b", Op: "del", BaseVid: "V2", MountID: "vm_writer"}}})
	res, msg, ok := handleVolCommand(context.Background(), hostCommand{ID: "cmd_carried", Op: "volume.logapply", Payload: payload})
	if !ok || msg != "" {
		t.Fatalf("volume.logapply = %v %q", res, msg)
	}
	mu.Lock()
	defer mu.Unlock()
	if !reflect.DeepEqual(reads, []string{"2"}) {
		t.Fatalf("log reads after = %v, want one read after the carried rows (2)", reads)
	}
	if r, _ := res.(map[string]any); r["cursor"] != int64(3) {
		t.Fatalf("result = %v, want the cursor at 3 (past the carried rows' Last)", res)
	}
}
