package main

import (
	"encoding/json"
	"reflect"
	"testing"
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
