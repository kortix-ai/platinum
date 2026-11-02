package main

import (
	"context"
	"encoding/json"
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
		got, last, ok := p.inline(c.after)
		var seqs []int64
		for _, e := range got {
			seqs = append(seqs, e.Seq)
		}
		if ok != c.ok || last != c.wantLast || !reflect.DeepEqual(seqs, c.seqs) {
			t.Errorf("after %d: ok %v last %d seqs %v, want ok %v last %d seqs %v", c.after, ok, last, seqs, c.ok, c.wantLast, c.seqs)
		}
	}
	if _, _, ok := (volApplyTarget{Prev: 7, Last: 9, Entries: []volLogEntry{}}).inline(7); ok {
		t.Error("an empty entries list must read the log")
	}
	if _, _, ok := (volApplyTarget{From: 8}).inline(7); ok {
		t.Error("a command without rows must read the log")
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
		volLogFollowUp(mount, nil)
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
