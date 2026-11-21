package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volseq"
)

// testSeqHost is a stream host with one replica streaming from a temp root
// (no volume daemon: the replica is registered by hand).
func testSeqHost(t *testing.T) (*volSeqHost, *volSeqRep, string) {
	t.Helper()
	h := &volSeqHost{reps: map[string]*volSeqRep{}, byRoot: map[string]*volSeqRep{}, wake: make(chan struct{})}
	h.boot = "testboot"
	h.cursors = &volseq.FileCursors{Dir: t.TempDir()}
	h.signal = make(chan struct{}, 1)
	go h.fanOut()
	root := t.TempDir()
	r := &volSeqRep{id: "vnr_TEST", volumeID: "vol_TEST", epoch: 3, gen: 3, root: root, ver: volseq.NewVersions()}
	r.prod = volseq.NewProducer(volseq.ProducerConfig{ReplicaID: r.id, Epoch: r.epoch, Boot: h.boot,
		FS: volseq.HostFS{Root: root}, Versions: r.ver, Hooks: testSeqHooks{}, Signal: h.signal})
	h.reps[r.id] = r
	h.byRoot[root] = r
	t.Cleanup(func() { r.prod.Close(); close(h.signal) })
	return h, r, root
}

type testSeqHooks struct{}

func (testSeqHooks) Skip(p string) bool               { return volSeqHooks{}.Skip(p) }
func (testSeqHooks) Busy(volseq.Stat) bool            { return false }
func (testSeqHooks) Base(string) (string, bool, bool) { return "", false, true }

func doPull(t *testing.T, h *volSeqHost, req volseq.PullReq) volseq.PullResp {
	t.Helper()
	b, _ := json.Marshal(req)
	rec := httptest.NewRecorder()
	h.pull(rec, httptest.NewRequest(http.MethodPost, "/v1/vol-seq/pull", bytes.NewReader(b)))
	if rec.Code != 200 {
		t.Fatalf("pull: %d %s", rec.Code, rec.Body.String())
	}
	var resp volseq.PullResp
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestVolSeqHTTPNeedsTheBearer(t *testing.T) {
	hd := volSeqHTTP([]byte("Bearer right"))
	for _, c := range []struct {
		auth, path string
		want       int
	}{
		{"Bearer wrong", "/v1/vol-seq/pull", 401},
		{"", "/v1/vol-seq/push", 401},
	} {
		rec := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, c.path, strings.NewReader("{}"))
		if c.auth != "" {
			r.Header.Set("Authorization", c.auth)
		}
		hd(rec, r)
		if rec.Code != c.want {
			t.Fatalf("%s %q: %d", c.path, c.auth, rec.Code)
		}
	}
}

// A long poll answers as soon as a guest's change is read, and an ack takes
// the ops off the queue; with nothing waiting it answers empty after waitMs.
func TestVolSeqPullAnswersWhenOpsWait(t *testing.T) {
	h, r, root := testSeqHost(t)
	t0 := time.Now()
	if resp := doPull(t, h, volseq.PullReq{WaitMs: 100}); len(resp.Batches) != 0 || time.Since(t0) < 90*time.Millisecond {
		t.Fatalf("empty poll: %+v after %s", resp, time.Since(t0))
	}
	got := make(chan volseq.PullResp, 1)
	go func() { got <- doPull(t, h, volseq.PullReq{WaitMs: 10_000}) }()
	time.Sleep(20 * time.Millisecond)
	if err := os.WriteFile(filepath.Join(root, "f"), []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	t1 := time.Now()
	volSeqObserver{h}.Changed(root, "f")
	var resp volseq.PullResp
	select {
	case resp = <-got:
	case <-time.After(5 * time.Second):
		t.Fatal("the poll did not answer")
	}
	if d := time.Since(t1); d > 500*time.Millisecond {
		t.Fatalf("answered %s after the change", d)
	}
	if len(resp.Batches) != 1 || resp.Batches[0].ReplicaID != r.id || resp.Batches[0].Epoch != 3 || resp.Batches[0].Boot != "testboot" ||
		len(resp.Batches[0].Ops) != 1 || string(resp.Batches[0].Ops[0].Data) != "hi" {
		t.Fatalf("%+v", resp)
	}
	// Not acknowledged yet: it goes again.
	if again := doPull(t, h, volseq.PullReq{WaitMs: 0}); len(again.Batches) != 1 {
		t.Fatalf("resend %+v", again)
	}
	// Acknowledged (with another boot's ack ignored).
	op := resp.Batches[0].Ops[0]
	after := doPull(t, h, volseq.PullReq{WaitMs: 0, Acks: []volseq.Ack{
		{ReplicaID: r.id, Epoch: 3, Boot: "other", UpTo: 99},
		{ReplicaID: r.id, Epoch: 3, Boot: "testboot", UpTo: op.ClientSeq},
	}})
	if len(after.Batches) != 0 {
		t.Fatalf("after the ack %+v", after)
	}
	// A fenced epoch stops the replica's stream.
	doPull(t, h, volseq.PullReq{WaitMs: 0, Acks: []volseq.Ack{{ReplicaID: r.id, Epoch: 3, Boot: "testboot", Fenced: true}}})
	if h.streaming(r.id) != nil {
		t.Fatal("still streaming a fenced epoch")
	}
}

func TestVolSeqPushToAReplicaThatDoesNotStream(t *testing.T) {
	h, r, _ := testSeqHost(t)
	for _, req := range []volseq.PushReq{{ReplicaID: "vnr_OTHER", Epoch: 3}, {ReplicaID: r.id, Epoch: 2}} {
		b, _ := json.Marshal(req)
		rec := httptest.NewRecorder()
		h.push(rec, httptest.NewRequest(http.MethodPost, "/v1/vol-seq/push", bytes.NewReader(b)))
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "not_streaming") {
			t.Fatalf("%+v: %d %s", req, rec.Code, rec.Body.String())
		}
	}
}

func TestVolSeqSkipsWhatTheLogNeverFastPaths(t *testing.T) {
	for p, want := range map[string]bool{
		"a/b.txt": false, ".pt-repl.sync1.tmp": true, "d/.pt-repl.seq12.tmp": true, "app.db": true,
		"x/data.sqlite-wal": true, ".git/config": true, "src/main.go": false,
	} {
		if got := (volSeqHooks{}).Skip(p); got != want {
			t.Errorf("%s: skip %v, want %v", p, got, want)
		}
	}
}

// The stream records its copies where the replica's syncs look for the
// host's own copies, in their stat-line form.
func TestVolSeqStatLineIsTheSyncsForm(t *testing.T) {
	root := t.TempDir()
	_ = os.WriteFile(filepath.Join(root, "f"), []byte("abc"), 0o644)
	st, err := volseq.HostFS{Root: root}.Lstat("f")
	if err != nil {
		t.Fatal(err)
	}
	l := volParseLocal(volseq.StatLine(st))
	if !l.exists || l.isDir || l.size != 3 || l.ino != st.Ino || l.mtimeNs != st.MtimeNs || l.raw != volseq.StatLine(st) {
		t.Fatalf("%+v vs %+v", l, st)
	}
}

func TestVolSeqEntryOfTheLog(t *testing.T) {
	v := volseq.NewVid()
	raw := `{"seq":7,"path":"a","op":"put","vid":"` + v + `","baseVid":"","size":2,"mountId":"vnr_X","at":5,"inline":true,"mode":33188,"uid":1,"gid":2,"mtimeNs":"99","data":"aGk=","streamVid":"` + v + `","commit":{"commitId":""}}`
	var e volLogEntry
	if err := json.Unmarshal([]byte(raw), &e); err != nil {
		t.Fatal(err)
	}
	got := volSeqEntryOf(e)
	if got.Seq != 7 || got.StreamVid != v || string(got.Data) != "hi" || got.MtimeNs != 99 || !got.Inline || got.Mode != 33188 || got.MountID != "vnr_X" {
		t.Fatalf("%+v", got)
	}
	if _, err := volimg.ParseULID(got.Vid); err != nil {
		t.Fatal(err)
	}
}

// The stream takes no file gate: what it notes for the replica's synced
// files waits, and goes in when anyone next takes the gate, before they read
// the map.
func TestVolSeqNotesReachTheSyncedFilesAtTheNextGate(t *testing.T) {
	id := "vnr_NOTETEST"
	vid := [16]byte{1, 2, 3}
	volSyncedNote(id, "a", volSyncedFile{vid: vid, raw: "3|9|regular file|x"}, false)
	volSyncedNote(id, "b", volSyncedFile{}, true)
	synced, _ := volSynced.LoadOrStore(id, map[string]volSyncedFile{})
	done := synced.(map[string]volSyncedFile)
	done["b"] = volSyncedFile{raw: "old"}
	if _, ok := done["a"]; ok {
		t.Fatal("a note reached the map without the gate")
	}
	release := volFileGate(id)
	if done["a"].vid != vid {
		t.Fatalf("the note is not in the map once the gate is taken: %+v", done)
	}
	if _, ok := done["b"]; ok {
		t.Fatal("a removal note did not remove")
	}
	release()
	// The change log's batches take it the same way.
	volSyncedNote(id, "c", volSyncedFile{vid: vid}, false)
	release = volFileGateLog(id)
	if done["c"].vid != vid {
		t.Fatal("not taken by a change-log batch's gate")
	}
	release()
}

// The host's other writers' copies (a sync, a change-log run) go into the
// stream's table as they are placed, with the stat line they were placed
// with, so the stream knows them without reading the synced files.
func TestVolSeqKnowsTheOtherWritersCopies(t *testing.T) {
	h, r, root := testSeqHost(t)
	volSeq.mu.Lock()
	volSeq.reps[r.id] = r
	volSeq.mu.Unlock()
	t.Cleanup(func() { volSeq.mu.Lock(); delete(volSeq.reps, r.id); volSeq.mu.Unlock() })
	_ = h
	if err := os.WriteFile(filepath.Join(root, "f"), []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}
	st, _ := volseq.HostFS{Root: root}.Lstat("f")
	vid := [16]byte{9, 9}
	volSeqHostPut(r.id, "f", vid, volseq.StatLine(st))
	v, ok := r.ver.Get("f")
	if !ok || v.Vid != volimg.VidString(vid) || !v.At.Same(st) {
		t.Fatalf("%+v %v vs %+v", v, ok, st)
	}
	// The log noting that same version keeps it; another one drops it.
	volSeqHostNoted(r.id, "f", vid)
	if _, ok := r.ver.Get("f"); !ok {
		t.Fatal("dropped on its own version")
	}
	volSeqHostNoted(r.id, "f", [16]byte{7})
	if _, ok := r.ver.Get("f"); ok {
		t.Fatal("kept a record another version replaced")
	}
	volSeqHostGone(r.id, "g", vid)
	if g, _ := r.ver.Get("g"); !g.Gone {
		t.Fatal("a removal is not on record")
	}
}

// relabelTarget is a replica's host as far as the stream's applier needs
// it here: no volume daemon, an empty mount.
type relabelTarget struct{}

func (relabelTarget) Begin(context.Context, []string) (func(), error) { return func() {}, nil }
func (relabelTarget) Adopt(context.Context, []volseq.Record) error    { return nil }
func (relabelTarget) Placed(context.Context, []volseq.Record)         {}
func (relabelTarget) Changed([]string)                                {}
func (relabelTarget) Base(p string, st volseq.Stat) (string, bool)    { return "", !st.Exists }

type relabelCursors struct{ m map[string]int64 }

func (c *relabelCursors) Load(id string) (int64, bool) { v, ok := c.m[id]; return v, ok }
func (c *relabelCursors) Save(id string, v int64)      { c.m[id] = v }

// A writer's commit row linked to the stream row it repeats reaches this
// replica's change-log run, which records the stream's copy under the
// commit's version too (the relabel in vol_logapply.go). The writer's next
// stream change is based on the stream version: it must still apply here.
// Dropping the stream's record of the copy left every later change of a
// file that keeps changing to the merge, until the writes stopped.
func TestVolSeqAChangeLogRelabelKeepsTheStreamChain(t *testing.T) {
	_, r, root := testSeqHost(t)
	volSeq.mu.Lock()
	volSeq.reps[r.id] = r
	volSeq.mu.Unlock()
	t.Cleanup(func() { volSeq.mu.Lock(); delete(volSeq.reps, r.id); volSeq.mu.Unlock() })
	app := volseq.NewApplier(volseq.ApplierConfig{ReplicaID: r.id, FS: volseq.HostFS{Root: root}, Producer: r.prod,
		Target: relabelTarget{}, Cursors: &relabelCursors{m: map[string]int64{}}})
	put := func(prev, seq int64, vid, base, body string) volseq.PushResp {
		t.Helper()
		e := volseq.Entry{Seq: seq, Path: "f", Op: "put", Vid: vid, BaseVid: base, Size: int64(len(body)), MountID: "vnr_WRITER",
			Inline: true, Mode: 0o100644, MtimeNs: time.Now().UnixNano(), Data: []byte(body)}
		resp, err := app.Push(context.Background(), volseq.PushReq{ReplicaID: r.id, Epoch: r.epoch, Prev: prev, Last: seq, Entries: []volseq.Entry{e}})
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	s0, s1 := volseq.NewVid(), volseq.NewVid()
	if resp := put(0, 1, s0, "", "v0"); resp.Applied != 1 {
		t.Fatalf("first version not applied: %+v", resp)
	}
	c0 := [16]byte{0x01, 0x9a, 7}
	volLogNoteRelabels(r.id, map[string]volLogRec{"f": {op: "put", vid: c0, at: time.Now()}}, map[string]string{"f": s0})
	v, ok := r.ver.Get("f")
	if !ok || v.Vid != volimg.VidString(c0) || v.Alias != s0 {
		t.Errorf("the copy is not on record under both names: %+v %v", v, ok)
	}
	// Seq 2 is the commit row, which a push never carries.
	if resp := put(1, 3, s1, s0, "v1"); resp.Applied != 1 {
		t.Fatalf("the next stream change after a relabel was left to the merge: %+v", resp)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "f")); string(b) != "v1" {
		t.Fatalf("copy %q", b)
	}
	// A relabel of a copy that is not the one here any more leaves the
	// record alone.
	volLogNoteRelabels(r.id, map[string]volLogRec{"f": {op: "put", vid: [16]byte{0x01, 0x9a, 8}, at: time.Now()}}, map[string]string{"f": s0})
	if v, _ := r.ver.Get("f"); v.Vid != s1 {
		t.Fatalf("a stale relabel changed the record: %+v", v)
	}
}
