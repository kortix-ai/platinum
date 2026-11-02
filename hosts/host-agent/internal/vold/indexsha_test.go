//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
)

// buildIndex is a file index whose bytes depend on the build's folder-vid
// policy, as two host-agent builds of the same image differ.
type buildIndex struct {
	mu      sync.Mutex
	policy  string
	builds  int
	onBuild func(IndexReq) // called as a build starts, when set
}

func (x *buildIndex) set(p string) {
	x.mu.Lock()
	x.policy = p
	x.mu.Unlock()
}

func (x *buildIndex) Build(_ context.Context, r IndexReq) (IndexResult, error) {
	x.mu.Lock()
	p, hook := x.policy, x.onBuild
	x.builds++
	x.mu.Unlock()
	if hook != nil {
		hook(r)
	}
	page := []byte("PTVP page of " + r.CommitID + " vids=" + p)
	return IndexResult{Root: []byte("PTVI root of " + r.CommitID + " vids=" + p), Pages: [][]byte{page}, FileCount: 3, LogicalBytes: 12}, nil
}

// recordingCP records each commit id once and answers a retry of one it
// recorded from the row, as submitCommit's prior path does. loseNext drops
// the answer of the next submit after recording it; refuseNext refuses it
// before recording.
type recordingCP struct {
	*fastCP
	mu         sync.Mutex
	rows       map[string]CommitRef
	indexed    map[string]IndexReport
	loseNext   bool
	refuseNext bool
	lookups    int
	subs       []CommitReq // every submit, a retry's too
}

func newRecordingCP(f *fastCP) *recordingCP {
	return &recordingCP{fastCP: f, rows: map[string]CommitRef{}, indexed: map[string]IndexReport{}}
}

func (c *recordingCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	c.mu.Lock()
	c.subs = append(c.subs, r)
	if _, ok := c.rows[r.CommitID]; ok {
		c.mu.Unlock()
		return CommitResp{Outcome: "fast", HeadCommitID: r.CommitID}, nil
	}
	if c.refuseNext {
		c.refuseNext = false
		c.mu.Unlock()
		return CommitResp{}, statusErr(500)
	}
	c.rows[r.CommitID] = CommitRef{CommitID: r.CommitID, ImageSha: r.ImageSha, IndexSha: r.IndexSha, SizeBytes: r.SizeBytes}
	lose := c.loseNext
	c.loseNext = false
	c.mu.Unlock()
	resp, err := c.fastCP.SubmitCommit(ctx, r)
	if lose {
		return CommitResp{}, statusErr(500)
	}
	return resp, err
}

func (c *recordingCP) LookupCommit(_ context.Context, _, _, commitID string, _ bool) (*CommitRef, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lookups++
	if r, ok := c.rows[commitID]; ok {
		return &r, nil
	}
	return nil, nil
}

func (c *recordingCP) CommitIndexed(_ context.Context, commitID string, r IndexReport) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	row, ok := c.rows[commitID]
	if !ok {
		return errors.New(`404 {"code":"commit_not_found"}`)
	}
	if row.IndexSha != "" && row.IndexSha != r.IndexSha {
		return errors.New(`409 {"code":"index_settled"}`)
	}
	row.IndexSha = r.IndexSha
	c.rows[commitID] = row
	c.indexed[commitID] = r
	return nil
}

func (c *recordingCP) row(id string) CommitRef {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.rows[id]
}

// loadsAt reports whether the commit's stored index.bin is the one its row
// records: what every reader (a merge's base, the next commit's delta)
// checks.
func loadsAt(t *testing.T, objs *memObjects, cp *recordingCP, id string) {
	t.Helper()
	row := cp.row(id)
	if row.IndexSha == "" {
		t.Fatalf("commit %s recorded no index", id)
	}
	raw, err := objs.get(id + "/index.bin")
	if err != nil {
		if body, ok := cp.meta[MetaIndex+"/"+row.IndexSha]; ok && sum(body).String() == row.IndexSha {
			return // held by the control plane until flushed
		}
		t.Fatalf("commit %s: index.bin: %v", id, err)
	}
	if got := sum(raw).String(); got != row.IndexSha {
		t.Fatalf("commit %s: index.bin sha mismatch: stored %s (%q), recorded %s", id, got, raw, row.IndexSha)
	}
}

func newHandoffMount(t *testing.T, inline bool) (*Mount, *recordingCP, *buildIndex, *memObjects) {
	t.Helper()
	m, f, objs := newFastMount(t, 8*BlockSize, inline)
	cp := newRecordingCP(f)
	idx := &buildIndex{policy: "old"}
	m.d.cfg.CP, m.d.cfg.Index = cp, idx
	return m, cp, idx, objs
}

// A commit that landed but whose answer was lost is retried by a build that
// indexes the same image into other bytes (vold handed over mid-commit on a
// host roll). The retry keeps the recorded index: index.bin stays the bytes
// the row names, and the mount goes on from that sha.
func TestRetryByAnotherBuildKeepsTheRecordedIndex(t *testing.T) {
	for _, inline := range []bool{false, true} {
		name := "s3"
		if inline {
			name = "inline"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			m, cp, idx, objs := newHandoffMount(t, inline)
			if err := m.writeAt(ctx, bytes.Repeat([]byte{'a'}, 4096), BlockSize); err != nil {
				t.Fatal(err)
			}
			e := takeEpoch(t, m)
			cp.loseNext = true
			if _, err := m.commitEpoch(ctx, e); err == nil {
				t.Fatal("the try whose answer was lost succeeded")
			}
			recorded := cp.row(e.commitID).IndexSha
			old := sum([]byte("PTVI root of " + e.commitID + " vids=old")).String()
			if recorded != old {
				t.Fatalf("recorded %s, want the first build's %s", recorded, old)
			}
			if inline {
				m.d.dropMetaPending(e.commitID) // the earlier process's flush, never run
			}

			// The new process: another build, nothing of the try kept.
			idx.set("new")
			e.dropIndex()
			res, err := m.commitEpoch(ctx, e)
			if err != nil {
				t.Fatal(err)
			}
			if res.Ref == nil || res.Ref.IndexSha != recorded {
				t.Fatalf("ref %+v, want the recorded index %s", res.Ref, recorded)
			}
			if m.st.BaseRef.IndexSha != recorded {
				t.Fatalf("the mount's base index is %s, want %s", m.st.BaseRef.IndexSha, recorded)
			}
			last := cp.subs[len(cp.subs)-1]
			if last.IndexSha != recorded {
				t.Fatalf("the retry submitted index %s, want %s", last.IndexSha, recorded)
			}
			for _, o := range last.Meta {
				if o.Kind == MetaIndex || o.Kind == MetaIdx {
					t.Fatalf("the retry sent its own %s %s", o.Kind, o.Sha)
				}
			}
			if inline {
				if err := m.d.flushMeta(e.commitID); err != nil {
					t.Fatal(err)
				}
			}
			loadsAt(t, objs, cp, e.commitID)
			if cp.lookups == 0 {
				t.Fatal("the retry never looked the commit up")
			}

			// The next commit deltas from the recorded index and loads.
			if err := m.writeAt(ctx, bytes.Repeat([]byte{'b'}, 4096), 2*BlockSize); err != nil {
				t.Fatal(err)
			}
			e2 := takeEpoch(t, m)
			if _, err := m.commitEpoch(ctx, e2); err != nil {
				t.Fatal(err)
			}
			if inline {
				if err := m.d.flushMeta(e2.commitID); err != nil {
					t.Fatal(err)
				}
			}
			loadsAt(t, objs, cp, e2.commitID)
		})
	}
}

// A first try refused before the control plane recorded anything leaves the
// commit free: the retry by another build stores and records its own index.
func TestRetryOfAnUnrecordedCommitStoresItsOwnIndex(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, objs := newHandoffMount(t, false)
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'a'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	cp.refuseNext = true
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("the refused try succeeded")
	}
	idx.set("new")
	e.dropIndex()
	res, err := m.commitEpoch(ctx, e)
	if err != nil {
		t.Fatal(err)
	}
	want := sum([]byte("PTVI root of " + e.commitID + " vids=new")).String()
	if res.Ref.IndexSha != want || cp.row(e.commitID).IndexSha != want {
		t.Fatalf("ref %s, row %s, want the retry's own %s", res.Ref.IndexSha, cp.row(e.commitID).IndexSha, want)
	}
	loadsAt(t, objs, cp, e.commitID)
}

// A first try is never looked up: the lookup costs the save nothing.
func TestFirstTryDoesNotLookUp(t *testing.T) {
	ctx := context.Background()
	m, cp, _, objs := newHandoffMount(t, false)
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'a'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	if cp.lookups != 0 {
		t.Fatalf("%d lookups on a first try", cp.lookups)
	}
	loadsAt(t, objs, cp, e.commitID)
}

// A late index already taken (an earlier process's job reported it before a
// host roll, or another host's volume.index did) is never written over by a
// later build's bytes: the job ends on the recorded index.
func TestLateIndexKeepsTheRecordedIndex(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, objs := newHandoffMount(t, false)
	m.st.Policy.AsyncIndex = true
	m.d.idxManual = true
	m.d.mounts = map[string]*Mount{m.key(): m}
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'a'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	id := res.CommitID
	if cp.row(id).IndexSha != "" {
		t.Fatalf("an async commit recorded index %s", cp.row(id).IndexSha)
	}
	// The earlier build indexed and reported it; its process went away
	// before the job was dropped.
	oldRoot := []byte("PTVI root of " + id + " vids=old")
	_ = objs.PutCommitFile(ctx, "org", "vol_fast", id, "index.bin", oldRoot)
	if err := cp.CommitIndexed(ctx, id, IndexReport{VolumeID: "vol_fast", IndexSha: sum(oldRoot).String()}); err != nil {
		t.Fatal(err)
	}
	idx.set("new")
	drainIndex(t, m.d)
	loadsAt(t, objs, cp, id)
	if m.st.BaseRef.IndexSha != sum(oldRoot).String() {
		t.Fatalf("the mount's base index is %q, want the recorded one", m.st.BaseRef.IndexSha)
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 0 {
		t.Fatalf("backlog %d", n)
	}
}

// A commit whose stored index.bin the control plane repaired to (its row
// now names those bytes): a mount still holding the old sha as its base
// takes the recorded one and its next try saves.
func TestBaseIndexMismatchTakesTheRecordedSha(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, objs := newHandoffMount(t, false)
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'a'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	base := m.st.BaseRef
	// Stored and recorded: another build's bytes. The mount still holds
	// the sha it sent.
	repaired := []byte("PTVI root of " + base.CommitID + " vids=new")
	_ = objs.PutCommitFile(ctx, "org", "vol_fast", base.CommitID, "index.bin", repaired)
	cp.mu.Lock()
	row := cp.rows[base.CommitID]
	row.IndexSha = sum(repaired).String()
	cp.rows[base.CommitID] = row
	cp.mu.Unlock()
	m.d.cfg.Index = &baseLoadingIndex{inner: idx, objs: objs}

	if err := m.writeAt(ctx, bytes.Repeat([]byte{'b'}, 4096), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("a delta from an index that no longer loads succeeded")
	}
	if m.st.BaseRef.IndexSha != sum(repaired).String() {
		t.Fatalf("base index %s, want the recorded %s", m.st.BaseRef.IndexSha, sum(repaired).String())
	}
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatalf("the next try: %v", err)
	}
}

// baseLoadingIndex loads the base index the way the real indexer does
// (verified against the base ref's sha) before building.
type baseLoadingIndex struct {
	inner IndexBuilder
	objs  *memObjects
}

func (x *baseLoadingIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	if r.Base.IndexSha != "" {
		raw, err := x.objs.get(r.Base.CommitID + "/index.bin")
		if err != nil {
			return IndexResult{}, err
		}
		if sum(raw).String() != r.Base.IndexSha {
			return IndexResult{}, errors.New("base index: volimg: " + r.Base.CommitID + "/index.bin sha mismatch")
		}
	}
	return x.inner.Build(ctx, r)
}

// A retry that composes another image than the one recorded (a try over
// another base) writes none of the commit's files: image.json and index.bin
// stay the recorded ones, nothing is submitted, and the try fails.
func TestRetryOfAnotherImageWritesNoCommitFile(t *testing.T) {
	for _, inline := range []bool{false, true} {
		name := "s3"
		if inline {
			name = "inline"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			m, cp, idx, objs := newHandoffMount(t, inline)
			var alerts []string
			m.d.cfg.Alert = func(err error, tags map[string]string) { alerts = append(alerts, tags["where"]) }
			if err := m.writeAt(ctx, bytes.Repeat([]byte{'a'}, 4096), BlockSize); err != nil {
				t.Fatal(err)
			}
			e := takeEpoch(t, m)
			cp.loseNext = true
			if _, err := m.commitEpoch(ctx, e); err == nil {
				t.Fatal("the try whose answer was lost succeeded")
			}
			if inline {
				m.d.dropMetaPending(e.commitID)
			}
			// What the row recorded: another image of the same commit id.
			other := sum([]byte("another image")).String()
			cp.mu.Lock()
			row := cp.rows[e.commitID]
			row.ImageSha = other
			cp.rows[e.commitID] = row
			cp.mu.Unlock()
			objs.mu.Lock()
			before := map[string]string{}
			for _, f := range []string{"image.json", "index.bin"} {
				if b, ok := objs.m[e.commitID+"/"+f]; ok {
					before[f] = sum(b).String()
				}
			}
			puts := objs.puts
			objs.mu.Unlock()
			subs := len(cp.subs)

			idx.set("new")
			e.dropIndex()
			if _, err := m.commitEpoch(ctx, e); err == nil || !strings.Contains(err.Error(), "recorded with image") {
				t.Fatalf("commit: %v, want the recorded image refused", err)
			}
			objs.mu.Lock()
			for _, f := range []string{"image.json", "index.bin"} {
				got := ""
				if b, ok := objs.m[e.commitID+"/"+f]; ok {
					got = sum(b).String()
				}
				if got != before[f] {
					t.Errorf("%s went from %q to %q", f, before[f], got)
				}
			}
			if objs.puts != puts {
				t.Errorf("%d metadata objects stored by the refused try", objs.puts-puts)
			}
			objs.mu.Unlock()
			if len(cp.subs) != subs {
				t.Errorf("the refused try submitted")
			}
			if _, err := os.Stat(m.d.metaPendingPath(e.commitID)); err == nil {
				t.Errorf("the refused try left inline metadata to flush")
			}
			if _, err := m.commitEpoch(ctx, e); err == nil {
				t.Fatal("the second refused try succeeded")
			}
			if len(alerts) != 1 || alerts[0] != "vold.commit_recorded_other_image" {
				t.Errorf("alerts %v, want one per mount", alerts)
			}
		})
	}
}

// A late index the control plane took while this job built (another host's
// volume.index) is not written over: the job looks again before the root.
func TestLateIndexIndexedWhileBuildingKeepsTheRecordedIndex(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, objs := newHandoffMount(t, false)
	m.st.Policy.AsyncIndex = true
	m.d.idxManual = true
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'a'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	id := res.CommitID
	other := []byte("PTVI root of " + id + " vids=other host")
	idx.mu.Lock()
	idx.onBuild = func(IndexReq) {
		_ = objs.PutCommitFile(ctx, "org", "vol_fast", id, "index.bin", other)
		_ = cp.CommitIndexed(ctx, id, IndexReport{VolumeID: "vol_fast", IndexSha: sum(other).String()})
	}
	idx.mu.Unlock()
	drainIndex(t, m.d)
	loadsAt(t, objs, cp, id)
	if cp.row(id).IndexSha != sum(other).String() {
		t.Fatalf("row %s, want the other host's", cp.row(id).IndexSha)
	}
}

// A late index already taken costs no build.
func TestLateIndexOfAnIndexedCommitBuildsNothing(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, objs := newHandoffMount(t, false)
	m.st.Policy.AsyncIndex = true
	m.d.idxManual = true
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'a'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	oldRoot := []byte("PTVI root of " + res.CommitID + " vids=old")
	_ = objs.PutCommitFile(ctx, "org", "vol_fast", res.CommitID, "index.bin", oldRoot)
	if err := cp.CommitIndexed(ctx, res.CommitID, IndexReport{VolumeID: "vol_fast", IndexSha: sum(oldRoot).String()}); err != nil {
		t.Fatal(err)
	}
	idx.mu.Lock()
	n := idx.builds
	idx.mu.Unlock()
	drainIndex(t, m.d)
	idx.mu.Lock()
	defer idx.mu.Unlock()
	if idx.builds != n {
		t.Fatalf("%d builds for a commit already indexed", idx.builds-n)
	}
}

// Inline metadata an earlier process left is flushed only when the commit
// was recorded with it: a try that never landed, or one whose commit a later
// try of another build landed with other bytes, is dropped unflushed.
func TestStaleMetaPendingFlushesOnlyTheRecorded(t *testing.T) {
	m, cp, _, objs := newHandoffMount(t, true)
	img := []byte(`{"v":1}`)
	root := []byte("PTVI root vids=old")
	for _, c := range []struct {
		name    string
		row     *CommitRef
		flushed bool
	}{
		{"never recorded", nil, false},
		{"recorded with another index", &CommitRef{ImageSha: sum(img).String(), IndexSha: sum([]byte("PTVI root vids=new")).String()}, false},
		{"recorded with another image", &CommitRef{ImageSha: sum([]byte("other")).String(), IndexSha: sum(root).String()}, false},
		{"recorded as left", &CommitRef{ImageSha: sum(img).String(), IndexSha: sum(root).String()}, true},
	} {
		id := NewID("vc")
		if c.row != nil {
			r := *c.row
			r.CommitID = id
			cp.mu.Lock()
			cp.rows[id] = r
			cp.mu.Unlock()
		}
		if err := m.d.saveMetaPending(metaPending{OrgID: "org", VolumeID: "vol_fast", CommitID: id, Meta: []MetaObject{
			{Kind: MetaImage, Sha: sum(img).String(), Body: img}, {Kind: MetaIndex, Sha: sum(root).String(), Body: root}}}); err != nil {
			t.Fatal(err)
		}
		m.d.metaStale.Store(id, true) // as requeueMetaFlush marks it
		if err := m.d.flushMeta(id); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		_, stored := objs.get(id + "/index.bin")
		if (stored == nil) != c.flushed {
			t.Errorf("%s: index.bin stored=%v, want %v", c.name, stored == nil, c.flushed)
		}
		if _, err := os.Stat(m.d.metaPendingPath(id)); err == nil {
			t.Errorf("%s: left pending", c.name)
		}
	}
}
