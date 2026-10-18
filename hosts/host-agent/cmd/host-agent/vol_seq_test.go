package main

import (
	"bytes"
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

// A stream apply waits for no change-log run: the run lets go between two
// of its batches, and a sync between two of its steps.
func TestVolSeqStreamGoesBeforeALogRunAndASyncStep(t *testing.T) {
	id := "vnr_GATETEST"
	waiting := func() bool { return volFileGateOf(id).streamWaiting() }
	took := func() chan struct{} {
		got := make(chan struct{})
		go func() { rel := volFileGateStream(id); close(got); rel() }()
		deadline := time.Now().Add(2 * time.Second)
		for !waiting() {
			if time.Now().After(deadline) {
				t.Fatal("the stream apply never waited")
			}
			time.Sleep(time.Millisecond)
		}
		return got
	}

	// A change-log run holding the gate across its batches.
	g := volLogGate{mountID: id}
	g.take()
	got := took()
	select {
	case <-got:
		t.Fatal("took a gate the run holds")
	case <-time.After(20 * time.Millisecond):
	}
	g.between()
	select {
	case <-got:
	case <-time.After(2 * time.Second):
		t.Fatal("the run did not let the stream apply go")
	}
	g.take() // the run's next batch takes it back
	g.drop()

	// A sync step: it lets the stream apply in at its next yield.
	rel := volFileGate(id)
	got = took()
	if !volFileGateYield(id) {
		t.Fatal("the sync did not yield")
	}
	select {
	case <-got:
	case <-time.After(2 * time.Second):
		t.Fatal("the stream apply did not get in")
	}
	rel()
}
