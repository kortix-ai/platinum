//go:build linux

package volseq

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// ---- a test sequencer: the control plane's planner, path by path ----

type pathState struct {
	current string
	writers map[string]bool
	dir     bool
	alias   string
}

// seqr is the control plane's sequencer as far as the stream needs it
// (vol/seqStream.ts planStream, driveLog.ts contestedBy): one order, each op
// once, a change contested where another writer's served change left a
// version it was not based on.
type seqr struct {
	mu    sync.Mutex
	seq   int64
	seen  map[string]int64
	paths map[string]*pathState
	log   []Entry // served, in seq order
	all   int     // every row, contested ones too
}

func newSeqr() *seqr { return &seqr{seen: map[string]int64{}, paths: map[string]*pathState{}} }

func ancestors(p string) []string {
	var out []string
	for d := path.Dir(p); d != "."; d = path.Dir(d) {
		out = append(out, d)
	}
	return out
}

func (s *seqr) contested(w string, o Op) bool {
	other := func(st *pathState) bool {
		if st == nil {
			return false
		}
		for k := range st.writers {
			if k != w {
				return true
			}
		}
		return false
	}
	if st := s.paths[o.Path]; other(st) && st.current != o.BaseVid && (st.alias == "" || st.alias != o.BaseVid) {
		return true
	}
	for _, a := range ancestors(o.Path) {
		if st := s.paths[a]; other(st) && (st.current == "" || !st.dir) {
			return true
		}
	}
	if o.Op == "rmdir" {
		for p, st := range s.paths {
			if strings.HasPrefix(p, o.Path+"/") && other(st) && st.current != "" {
				return true
			}
		}
	}
	return false
}

// hand sequences a batch; it returns the acked clientSeq and the entries it
// served.
func (s *seqr) hand(b Batch) (upTo int64, served []Entry, contested int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, o := range b.Ops {
		key := fmt.Sprintf("%s:%d:%s:%d", b.ReplicaID, b.Epoch, b.Boot, o.ClientSeq)
		upTo = max(upTo, o.ClientSeq)
		if _, ok := s.seen[key]; ok {
			continue
		}
		s.seq++
		s.all++
		s.seen[key] = s.seq
		if s.contested(b.ReplicaID, o) {
			contested++
			continue
		}
		st := s.paths[o.Path]
		if st == nil {
			st = &pathState{writers: map[string]bool{}}
			s.paths[o.Path] = st
		}
		st.writers[b.ReplicaID] = true
		st.alias = ""
		switch o.Op {
		case "put", "mkdir":
			st.current, st.dir = o.Vid, o.Op == "mkdir"
		default:
			st.current, st.dir = "", false
		}
		e := Entry{Seq: s.seq, Path: o.Path, Op: o.Op, Vid: o.Vid, BaseVid: o.BaseVid, Size: o.Size, MountID: b.ReplicaID,
			At: time.Now().UnixMilli(), Mode: o.Mode, UID: o.UID, GID: o.GID, MtimeNs: o.MtimeNs, Data: o.Data,
			Inline: o.Op == "put" || o.Op == "mkdir"}
		s.log = append(s.log, e)
		served = append(served, e)
	}
	return upTo, served, contested
}

// ---- a replica: a root, its producer and its applier ----

type memCursors struct {
	mu sync.Mutex
	m  map[string]int64
}

func (c *memCursors) Load(id string) (int64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, ok := c.m[id]
	return v, ok
}
func (c *memCursors) Save(id string, v int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.m[id] = v
}

type hooks struct {
	busy func(Stat) bool
}

func (h hooks) Skip(p string) bool { return volimg.IsTransient(p) }
func (h hooks) Busy(st Stat) bool {
	if h.busy == nil {
		return false
	}
	return h.busy(st)
}

// Base: an empty mount, whose commit has nothing.
func (h hooks) Base(p string) (string, bool, bool) { return "", false, true }

// target records what the applier asks of vold, and checks the order: a
// copy is recorded before it is renamed into place.
type target struct {
	mu       sync.Mutex
	recorded map[string]Record
	placed   []Record
	changed  []string
	begins   int
	order    []string
}

func newTarget() *target { return &target{recorded: map[string]Record{}} }

func (t *target) Begin(ctx context.Context, paths []string) (func(), error) {
	t.mu.Lock()
	t.begins++
	t.mu.Unlock()
	return func() {}, nil
}
func (t *target) Adopt(ctx context.Context, recs []Record) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, r := range recs {
		t.recorded[r.Path] = r
		t.order = append(t.order, "adopt "+r.Path)
	}
	return nil
}
func (t *target) Placed(ctx context.Context, recs []Record) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.placed = append(t.placed, recs...)
}
func (t *target) Base(p string, st Stat) (string, bool) {
	if !st.Exists {
		return "", true
	}
	return "", false
}
func (t *target) Changed(paths []string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.changed = append(t.changed, paths...)
}

// checkFS is HostFS that fails a test whose copy is renamed in before it
// was recorded.
type checkFS struct {
	HostFS
	t   *testing.T
	tgt *target
}

func (f checkFS) RenameOver(tmp, p string, expect Stat) (bool, error) {
	f.tgt.mu.Lock()
	_, ok := f.tgt.recorded[p]
	f.tgt.mu.Unlock()
	if !ok {
		f.t.Errorf("%s renamed into place before it was recorded", p)
	}
	return f.HostFS.RenameOver(tmp, p, expect)
}

type replica struct {
	id   string
	root string
	fs   checkFS
	ver  *Versions
	prod *Producer
	app  *Applier
	tgt  *target
	cur  *memCursors
	sig  chan struct{}
	busy func(Stat) bool
}

func newReplica(t *testing.T, id string, read Reader) *replica {
	root := t.TempDir()
	r := &replica{id: id, root: root, ver: NewVersions(), tgt: newTarget(), cur: &memCursors{m: map[string]int64{}}, sig: make(chan struct{}, 1)}
	r.fs = checkFS{HostFS: HostFS{Root: root}, t: t, tgt: r.tgt}
	r.prod = NewProducer(ProducerConfig{ReplicaID: id, Epoch: 1, Boot: NewBoot(), FS: r.fs, Versions: r.ver,
		Hooks: hooks{busy: func(st Stat) bool { return r.busy != nil && r.busy(st) }}, Signal: r.sig,
		// Flushed by hand (settle): the tests decide when a path is read.
		Debounce: time.Hour, MaxDelay: time.Hour, BusyRetry: 5 * time.Millisecond, BusyGiveUp: time.Second})
	t.Cleanup(r.prod.Close)
	r.app = NewApplier(ApplierConfig{ReplicaID: id, FS: r.fs, Producer: r.prod, Target: r.tgt, Cursors: r.cur, Read: read})
	return r
}

// write is a guest's write through nodefs: the file, then the observer's note.
func (r *replica) write(t *testing.T, p, body string) {
	t.Helper()
	full := filepath.Join(r.root, p)
	// Folders a guest makes on the way are changes too.
	var made []string
	for d := path.Dir(p); d != "."; d = path.Dir(d) {
		if _, err := os.Lstat(filepath.Join(r.root, d)); err != nil {
			made = append(made, d)
		}
	}
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, d := range made {
		r.prod.Note(d)
	}
	tmp := full + ".t"
	if err := os.WriteFile(tmp, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	r.prod.Note(p + ".t")
	if err := os.Rename(tmp, full); err != nil {
		t.Fatal(err)
	}
	r.prod.Note(p + ".t")
	r.prod.Note(p)
}

func (r *replica) remove(t *testing.T, p string) {
	t.Helper()
	if err := os.Remove(filepath.Join(r.root, p)); err != nil {
		t.Fatal(err)
	}
	r.prod.Note(p)
}

// settle flushes what was noted and waits until nothing is busy.
func (r *replica) settle() {
	r.prod.Flush()
}

// tree is every file under root (path -> sha256), temp files excluded.
func tree(t *testing.T, root string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.Walk(root, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		if rel == "." {
			return nil
		}
		if fi.IsDir() {
			out[rel] = "dir"
			return nil
		}
		if strings.Contains(fi.Name(), TempPrefix) {
			t.Errorf("a temp file was left behind: %s", rel)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		h := sha256.Sum256(b)
		out[rel] = hex.EncodeToString(h[:8])
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// cluster runs replicas against one sequencer: each hand-over is
// sequenced, acknowledged, and pushed to every other replica, each with its
// own push chain (prev = what its previous push covered).
type cluster struct {
	t        *testing.T
	s        *seqr
	reps     []*replica
	pushed   map[string]int64
	contests int
}

func newCluster(t *testing.T, n int) *cluster {
	c := &cluster{t: t, s: newSeqr(), pushed: map[string]int64{}}
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("vnr_%c", 'A'+i)
		c.reps = append(c.reps, newReplica(t, id, c.reader(id)))
	}
	return c
}

// reader is the log as the control plane serves it to replica id.
func (c *cluster) reader(id string) Reader {
	return func(ctx context.Context, after int64) ([]Entry, int64, bool, error) {
		c.s.mu.Lock()
		defer c.s.mu.Unlock()
		var out []Entry
		for _, e := range c.s.log {
			if e.Seq > after && e.MountID != id {
				out = append(out, e)
			}
		}
		return out, c.s.seq, false, nil
	}
}

// hand: replica r's pending ops go to the sequencer (sent twice when dup:
// the first answer was lost), and the served ones are pushed.
func (c *cluster) hand(r *replica, dup bool) {
	ops := r.prod.Pending(1000, 8<<20)
	if len(ops) == 0 {
		return
	}
	b := Batch{ReplicaID: r.id, Epoch: 1, Boot: r.prod.Boot(), Ops: ops}
	upTo, served, contested := c.s.hand(b)
	c.contests += contested
	if dup {
		again, more, _ := c.s.hand(b)
		if again != upTo || len(more) != 0 {
			c.t.Fatalf("a resend was sequenced again: %d %v", again, more)
		}
	}
	r.prod.Ack(upTo)
	if len(served) == 0 {
		return
	}
	for _, o := range c.reps {
		if o == r {
			continue
		}
		c.push(o, served)
	}
}

// push is the control plane's push to o. A push chain it does not know (a
// control plane that just started, or whose last push failed) starts at
// the cursor the replica reports, with the stream rows since then that it
// was never pushed read from the log.
func (c *cluster) push(o *replica, entries []Entry) {
	last := entries[len(entries)-1].Seq
	prev, ok := c.pushed[o.id]
	if !ok {
		if cur, has := o.cur.Load(o.id); has {
			prev = cur
			c.s.mu.Lock()
			var missed []Entry
			for _, e := range c.s.log {
				if e.Seq > cur && e.Seq < entries[0].Seq && e.MountID != o.id {
					missed = append(missed, e)
				}
			}
			c.s.mu.Unlock()
			entries = append(missed, entries...)
		} else {
			prev = entries[0].Seq - 1
		}
	}
	resp, err := o.app.Push(context.Background(), PushReq{ReplicaID: o.id, Epoch: 1, Prev: prev, Last: last, Entries: entries})
	if err != nil {
		c.t.Fatalf("push to %s: %v", o.id, err)
	}
	c.pushed[o.id] = resp.Cursor
}

func TestStreamCarriesClosedFilesToTheOtherReplicas(t *testing.T) {
	c := newCluster(t, 3)
	a, b, d := c.reps[0], c.reps[1], c.reps[2]
	a.write(t, "x/one.txt", "one")
	a.write(t, "two.txt", "two")
	a.settle()
	c.hand(a, false)
	for _, r := range []*replica{b, d} {
		got := tree(t, r.root)
		if got["x/one.txt"] == "" || got["two.txt"] == "" {
			t.Fatalf("%s has %v", r.id, got)
		}
	}
	// The receivers recorded each copy before its rename, and told their guests.
	if len(b.tgt.placed) == 0 || len(b.tgt.changed) == 0 {
		t.Fatalf("placed %v changed %v", b.tgt.placed, b.tgt.changed)
	}
	// A temp file renamed away and never handed over is not removed anywhere,
	// and nothing about it reaches the others.
	if _, ok := tree(t, b.root)["x/one.txt.t"]; ok {
		t.Fatal("the writer's temp name reached a receiver")
	}
	// An edit and a removal follow.
	a.write(t, "x/one.txt", "one, edited")
	a.remove(t, "two.txt")
	a.settle()
	c.hand(a, false)
	for _, r := range []*replica{b, d} {
		if fmt.Sprint(tree(t, r.root)) != fmt.Sprint(tree(t, a.root)) {
			t.Fatalf("%s\n got %v\nwant %v", r.id, tree(t, r.root), tree(t, a.root))
		}
	}
	// A receiver's own edit of a file it got goes back the same way.
	b.write(t, "x/one.txt", "b's turn")
	b.settle()
	c.hand(b, false)
	for _, r := range []*replica{a, d} {
		if fmt.Sprint(tree(t, r.root)) != fmt.Sprint(tree(t, b.root)) {
			t.Fatalf("%s\n got %v\nwant %v", r.id, tree(t, r.root), tree(t, b.root))
		}
	}
	if c.contests != 0 {
		t.Fatalf("%d contested", c.contests)
	}
}

func TestPushTwiceOrAfterARestartAppliesNothingTwice(t *testing.T) {
	c := newCluster(t, 2)
	a, b := c.reps[0], c.reps[1]
	for i := 0; i < 5; i++ {
		a.write(t, fmt.Sprintf("f%d", i), fmt.Sprint(i))
	}
	a.settle()
	ops := a.prod.Pending(100, 1<<20)
	_, served, _ := c.s.hand(Batch{ReplicaID: a.id, Epoch: 1, Boot: a.prod.Boot(), Ops: ops})
	req := PushReq{ReplicaID: b.id, Epoch: 1, Prev: 0, Last: served[len(served)-1].Seq, Entries: served}
	r1, err := b.app.Push(context.Background(), req)
	if err != nil || r1.Applied != 5 {
		t.Fatalf("%+v %v", r1, err)
	}
	r2, _ := b.app.Push(context.Background(), req)
	if r2.Applied != 0 || r2.Cursor != r1.Cursor {
		t.Fatalf("again: %+v", r2)
	}
	// An agent restart: a new applier (and table) on the same cursor.
	freshProducer := NewProducer(ProducerConfig{ReplicaID: b.id, FS: b.fs, Versions: NewVersions(), Hooks: hooks{}})
	t.Cleanup(freshProducer.Close)
	fresh := NewApplier(ApplierConfig{ReplicaID: b.id, FS: b.fs, Producer: freshProducer, Target: b.tgt, Cursors: b.cur})
	r3, _ := fresh.Push(context.Background(), req)
	if r3.Applied != 0 {
		t.Fatalf("after a restart: %+v", r3)
	}
	// Even with no cursor at all the guard keeps it from applying twice:
	// each file is there already, or no longer what the entry was based on.
	blank := NewApplier(ApplierConfig{ReplicaID: b.id, FS: b.fs, Producer: b.prod, Target: b.tgt, Cursors: &memCursors{m: map[string]int64{}}})
	r4, _ := blank.Push(context.Background(), req)
	if r4.Applied != 0 || r4.There != 5 {
		t.Fatalf("with no cursor: %+v", r4)
	}
}

func TestAHandOverSentAgainIsTakenOnceAndAckedOps(t *testing.T) {
	c := newCluster(t, 2)
	a, b := c.reps[0], c.reps[1]
	a.write(t, "zero", "0")
	a.settle()
	c.hand(a, false)
	a.write(t, "f", "1")
	a.settle()
	// The control plane took the ops but its answer was lost: they stay
	// pending and go again.
	ops := a.prod.Pending(100, 1<<20)
	c.s.hand(Batch{ReplicaID: a.id, Epoch: 1, Boot: a.prod.Boot(), Ops: ops})
	delete(c.pushed, b.id) // that control plane is gone, its push with it
	if got := a.prod.Pending(100, 1<<20); len(got) != 1 || got[0].ClientSeq != ops[0].ClientSeq {
		t.Fatalf("pending after a lost answer: %v", got)
	}
	a.write(t, "g", "2")
	a.settle()
	c.hand(a, true)
	if n := len(a.prod.Pending(100, 1<<20)); n != 0 {
		t.Fatalf("%d ops still pending after the ack", n)
	}
	if c.s.all != 3 {
		t.Fatalf("%d rows for 3 ops", c.s.all)
	}
	// f was sequenced by the first send, whose push went with that control
	// plane: the next one starts b's chain at b's cursor and brings it.
	if fmt.Sprint(tree(t, b.root)) != fmt.Sprint(tree(t, a.root)) {
		t.Fatalf("\n got %v\nwant %v", tree(t, b.root), tree(t, a.root))
	}
}

func TestAGapInTheStreamIsReadFromTheLog(t *testing.T) {
	c := newCluster(t, 2)
	a, b := c.reps[0], c.reps[1]
	a.write(t, "one", "1")
	a.settle()
	c.hand(a, false)
	// Pushes for two and three are lost (a control plane that went away).
	a.write(t, "two", "2")
	a.write(t, "three", "3")
	a.settle()
	ops := a.prod.Pending(100, 1<<20)
	upTo, _, _ := c.s.hand(Batch{ReplicaID: a.id, Epoch: 1, Boot: a.prod.Boot(), Ops: ops})
	a.prod.Ack(upTo)
	// The next push (from the next control plane) names a prev past b's cursor.
	a.write(t, "four", "4")
	a.settle()
	ops = a.prod.Pending(100, 1<<20)
	upTo, served, _ := c.s.hand(Batch{ReplicaID: a.id, Epoch: 1, Boot: a.prod.Boot(), Ops: ops})
	a.prod.Ack(upTo)
	resp, err := b.app.Push(context.Background(), PushReq{ReplicaID: b.id, Epoch: 1, Prev: served[0].Seq - 1, Last: served[0].Seq, Entries: served})
	if err != nil || !resp.Gap {
		t.Fatalf("%+v %v", resp, err)
	}
	if fmt.Sprint(tree(t, b.root)) != fmt.Sprint(tree(t, a.root)) {
		t.Fatalf("\n got %v\nwant %v", tree(t, b.root), tree(t, a.root))
	}
}

func TestARaceIsLeftToTheMergeAndNothingIsLost(t *testing.T) {
	c := newCluster(t, 3)
	a, b, d := c.reps[0], c.reps[1], c.reps[2]
	// Both write c at once (neither has seen the other's).
	a.write(t, "c", "from a")
	b.write(t, "c", "from b")
	a.settle()
	b.settle()
	c.hand(a, false)
	c.hand(b, false)
	if c.contests != 1 {
		t.Fatalf("%d contested", c.contests)
	}
	read := func(r *replica) string { x, _ := os.ReadFile(filepath.Join(r.root, "c")); return string(x) }
	// a's version went first: d has it; b keeps its own (a's was not based
	// on it), and b's (contested) reached no one: the merge decides.
	if read(a) != "from a" || read(b) != "from b" || read(d) != "from a" {
		t.Fatalf("a %q b %q d %q", read(a), read(b), read(d))
	}
	// A guest's edit on a receiver, not yet handed over, is never written
	// over either.
	a.write(t, "e", "1")
	a.settle()
	c.hand(a, false)
	if err := os.WriteFile(filepath.Join(d.root, "e"), []byte("d edits"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.write(t, "e", "2")
	a.settle()
	c.hand(a, false)
	if read := func() string { x, _ := os.ReadFile(filepath.Join(d.root, "e")); return string(x) }(); read != "d edits" {
		t.Fatalf("d's own edit was written over: %q", read)
	}
}

type afterAdoptTarget struct {
	Target
	after func()
}

func (t afterAdoptTarget) Adopt(ctx context.Context, recs []Record) error {
	if err := t.Target.Adopt(ctx, recs); err != nil {
		return err
	}
	t.after()
	return nil
}

func TestIncomingStreamKeepsSameMetadataGuestEdit(t *testing.T) {
	for _, action := range []string{"put", "del", "relabel"} {
		for _, phase := range []string{"debounced", "snapshot-reading", "during-record", "published-during-record"} {
			t.Run(action+"/"+phase, func(t *testing.T) {
				c := newCluster(t, 2)
				a, b := c.reps[0], c.reps[1]
				a.write(t, "f", "base")
				a.settle()
				c.hand(a, false)
				base, ok := b.ver.Get("f")
				if !ok {
					t.Fatal("initial file version is missing")
				}
				before, err := b.fs.Lstat("f")
				if err != nil {
					t.Fatal(err)
				}
				full := filepath.Join(b.root, "f")
				rewrite := func() {
					if err := os.WriteFile(full, []byte("mine"), 0o644); err != nil {
						t.Fatal(err)
					}
					stamp := time.Unix(0, before.MtimeNs)
					if err := os.Chtimes(full, stamp, stamp); err != nil {
						t.Fatal(err)
					}
					after, err := b.fs.Lstat("f")
					if err != nil || !before.Same(after) {
						t.Fatalf("fixture must retain cached metadata: before=%+v after=%+v err=%v", before, after, err)
					}
					b.prod.Note("f")
				}
				var release func()
				switch phase {
				case "debounced":
					rewrite()
				case "snapshot-reading":
					fs := &pausedProducerSnapshotFS{
						FS: b.fs, captured: make(chan struct{}), resume: make(chan struct{}),
					}
					b.prod.cfg.FS = fs // no snapshot has started on this producer
					rewrite()
					done := make(chan struct{})
					go func() { b.prod.Flush(); close(done) }()
					var once sync.Once
					release = func() { once.Do(func() { close(fs.resume); <-done }) }
					t.Cleanup(release)
					select {
					case <-fs.captured:
					case <-time.After(5 * time.Second):
						t.Fatal("guest snapshot did not reach the read barrier")
					}
				default:
					b.app.cfg.Target = afterAdoptTarget{Target: b.tgt, after: func() {
						rewrite()
						if phase == "published-during-record" {
							b.settle()
						}
					}}
				}
				var canonical string
				if action == "relabel" {
					canonical = NewVid()
					seq := b.app.Cursor() + 1
					e := Entry{Seq: seq, Path: "f", Op: "put", Vid: canonical, BaseVid: base.Vid, StreamVid: base.Vid,
						Size: 4, MountID: a.id, Inline: true, Data: []byte("base")}
					resp, err := b.app.Push(context.Background(), PushReq{ReplicaID: b.id, Epoch: 1, Prev: seq - 1, Last: seq, Entries: []Entry{e}})
					if err != nil || resp.Applied != 0 || resp.Kept != 1 || resp.Cursor != seq {
						t.Fatalf("relabel claimed a local edit: %+v %v", resp, err)
					}
				} else {
					if action == "del" {
						a.remove(t, "f")
					} else {
						a.write(t, "f", "next")
					}
					a.settle()
					c.hand(a, false)
				}
				got, err := os.ReadFile(full)
				if err != nil || string(got) != "mine" {
					t.Fatalf("incoming stream overwrote a noted local edit: got %q err=%v", got, err)
				}
				if release != nil {
					release()
				}
				b.settle()
				ops := b.prod.Pending(10, 1<<20)
				if len(ops) != 1 || string(ops[0].Data) != "mine" || ops[0].BaseVid != base.Vid {
					t.Fatalf("local edit lost its bytes or handoff base: %+v", ops)
				}
				if canonical != "" {
					seq := b.app.Cursor() + 1
					e := Entry{Seq: seq, Path: "f", Op: "put", Vid: NewVid(), BaseVid: canonical,
						Size: 4, MountID: a.id, Inline: true, Data: []byte("evil")}
					resp, err := b.app.Push(context.Background(), PushReq{ReplicaID: b.id, Epoch: 1, Prev: seq - 1, Last: seq, Entries: []Entry{e}})
					got, readErr := os.ReadFile(full)
					if err != nil || resp.Kept != 1 || readErr != nil || string(got) != "mine" {
						t.Fatalf("relabel exposed local bytes as the remote version: %+v %v bytes=%q read=%v", resp, err, got, readErr)
					}
				}
			})
		}
	}
}

func TestFoldersAndWhatTheStreamLeavesToTheCommit(t *testing.T) {
	c := newCluster(t, 2)
	a, b := c.reps[0], c.reps[1]
	// A folder made with a file in it, in one go.
	if err := os.MkdirAll(filepath.Join(a.root, "d"), 0o755); err != nil {
		t.Fatal(err)
	}
	a.prod.Note("d")
	a.write(t, "d/f", "f")
	// A big file, a link, a SQLite database: the commit's.
	big := bytes.Repeat([]byte("x"), InlineMax+1)
	_ = os.WriteFile(filepath.Join(a.root, "big"), big, 0o644)
	a.prod.Note("big")
	_ = os.Symlink("d/f", filepath.Join(a.root, "link"))
	a.prod.Note("link")
	_ = os.WriteFile(filepath.Join(a.root, "app.db"), append([]byte("SQLite format 3\x00"), make([]byte, 100)...), 0o644)
	a.prod.Note("app.db")
	a.settle()
	ops := a.prod.Pending(100, 1<<20)
	var got []string
	for _, o := range ops {
		got = append(got, o.Op+" "+o.Path)
	}
	if fmt.Sprint(got) != "[mkdir d put d/f]" {
		t.Fatalf("ops %v", got)
	}
	c.hand(a, false)
	tb := tree(t, b.root)
	if tb["d"] != "dir" || tb["d/f"] == "" || tb["big"] != "" || tb["link"] != "" || tb["app.db"] != "" {
		t.Fatalf("b has %v", tb)
	}
	// The folder emptied and removed: children first.
	a.remove(t, "d/f")
	a.remove(t, "d")
	a.settle()
	ops = a.prod.Pending(100, 1<<20)
	got = nil
	for _, o := range ops {
		got = append(got, o.Op+" "+o.Path)
	}
	if fmt.Sprint(got) != "[del d/f rmdir d]" {
		t.Fatalf("ops %v", got)
	}
	c.hand(a, false)
	if tb := tree(t, b.root); tb["d"] != "" {
		t.Fatalf("b still has %v", tb)
	}
	// A folder moved in whole (its children changed nowhere here) is the commit's.
	if err := os.MkdirAll(filepath.Join(a.root, "outside", "kid"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(a.root, "outside", "kid", "k"), []byte("k"), 0o644)
	if err := os.Rename(filepath.Join(a.root, "outside"), filepath.Join(a.root, "moved")); err != nil {
		t.Fatal(err)
	}
	a.prod.Note("moved")
	a.settle()
	if ops := a.prod.Pending(100, 1<<20); len(ops) != 0 {
		t.Fatalf("a moved tree was handed over: %v", ops)
	}
}

func TestAFileStillOpenForWritingWaitsForItsClose(t *testing.T) {
	c := newCluster(t, 2)
	a := c.reps[0]
	var mu sync.Mutex
	open := true
	a.busy = func(Stat) bool { mu.Lock(); defer mu.Unlock(); return open }
	_ = os.WriteFile(filepath.Join(a.root, "f"), []byte("half"), 0o644)
	a.prod.Note("f")
	a.settle()
	if n := len(a.prod.Pending(10, 1<<20)); n != 0 {
		t.Fatalf("%d ops for a file still open", n)
	}
	_ = os.WriteFile(filepath.Join(a.root, "f"), []byte("whole"), 0o644)
	mu.Lock()
	open = false
	mu.Unlock()
	a.prod.Note("f") // the close
	a.settle()
	ops := a.prod.Pending(10, 1<<20)
	if len(ops) != 1 || string(ops[0].Data) != "whole" {
		t.Fatalf("ops %+v", ops)
	}
}

func TestRelabelKeepsTheCopyAndBothNames(t *testing.T) {
	c := newCluster(t, 2)
	a, b := c.reps[0], c.reps[1]
	a.write(t, "f", "same")
	a.settle()
	sv := a.prod.Pending(10, 1<<20)[0].Vid
	c.hand(a, false)
	before, _ := b.fs.Lstat("f")
	// a's commit row, linked to the stream row (served to b from the log).
	k := NewVid()
	e := Entry{Seq: 100, Path: "f", Op: "put", Vid: k, BaseVid: sv, StreamVid: sv, Size: 4, MountID: a.id, Inline: true, Data: []byte("same")}
	resp, err := b.app.Push(context.Background(), PushReq{ReplicaID: b.id, Epoch: 1, Prev: c.pushed[b.id], Last: 100, Entries: []Entry{e}})
	if err != nil || resp.Applied != 1 {
		t.Fatalf("%+v %v", resp, err)
	}
	after, _ := b.fs.Lstat("f")
	if !before.Same(after) {
		t.Fatal("a relabel rewrote the file")
	}
	v, _ := b.ver.Get("f")
	if v.Vid != k || v.Alias != sv || v.base() != sv {
		t.Fatalf("version %+v", v)
	}
	if r := b.tgt.recorded["f"]; r.Vid != k || r.Ino != after.Ino {
		t.Fatalf("recorded %+v", r)
	}
}

// Random histories: three replicas, each editing files of its own (no race
// is possible), the hand-overs and pushes interleaved, some sent twice.
// Every replica ends with exactly the same files, and the log replay is
// what each replica holds.
func TestRandomDisjointHistoriesConverge(t *testing.T) {
	for seed := int64(1); seed <= 20; seed++ {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			rng := rand.New(rand.NewSource(seed))
			c := newCluster(t, 3)
			for step := 0; step < 120; step++ {
				r := c.reps[rng.Intn(3)]
				switch x := rng.Intn(10); {
				case x < 5:
					p := fmt.Sprintf("%s/f%d", r.id, rng.Intn(4))
					if rng.Intn(4) == 0 {
						if _, err := os.Stat(filepath.Join(r.root, p)); err == nil {
							r.remove(t, p)
							continue
						}
					}
					r.write(t, p, fmt.Sprintf("%d %d", seed, step))
				case x < 8:
					r.settle()
					c.hand(r, rng.Intn(5) == 0)
				default:
					r.settle()
				}
			}
			for _, r := range c.reps {
				r.settle()
				c.hand(r, false)
			}
			want := tree(t, c.reps[0].root)
			for _, r := range c.reps[1:] {
				if got := tree(t, r.root); fmt.Sprint(got) != fmt.Sprint(want) {
					t.Fatalf("%s\n got %v\nwant %v", r.id, got, want)
				}
			}
			if c.contests != 0 {
				t.Fatalf("%d contested on disjoint paths", c.contests)
			}
			// The log replay: every served put/del in seq order.
			replay := map[string]string{}
			for _, e := range c.s.log {
				switch e.Op {
				case "put":
					h := sha256.Sum256(e.Data)
					replay[e.Path] = hex.EncodeToString(h[:8])
				case "del":
					delete(replay, e.Path)
				}
			}
			files := map[string]string{}
			for p, h := range want {
				if h != "dir" {
					files[p] = h
				}
			}
			if fmt.Sprint(files) != fmt.Sprint(replay) {
				t.Fatalf("replay\n got %v\nwant %v", replay, files)
			}
		})
	}
}

func TestHostFSNeverLeavesTheRoot(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	_ = os.WriteFile(filepath.Join(outside, "secret"), []byte("s"), 0o644)
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	f := HostFS{Root: root}
	if _, _, err := f.ReadFile("link/secret", 100); err == nil {
		t.Fatal("read through a symlinked folder")
	}
	if _, _, err := f.WriteTemp("link/x", []byte("x"), Meta{Mode: 0o644}); err == nil {
		t.Fatal("wrote through a symlinked folder")
	}
	if st, err := f.Lstat("link/secret"); err == nil && st.Exists {
		t.Fatal("stat through a symlinked folder")
	}
	for _, p := range []string{"../x", "/etc/passwd", "a/../../x", ""} {
		if _, _, err := f.WriteTemp(p, nil, Meta{}); err == nil {
			t.Fatalf("%q accepted", p)
		}
	}
	if b, _ := os.ReadDir(outside); len(b) != 1 {
		t.Fatalf("outside changed: %v", b)
	}
}

func TestStatLineIsWhatTheSyncsJailedStatPrints(t *testing.T) {
	if _, err := exec.LookPath("stat"); err != nil {
		t.Skip("no stat")
	}
	root := t.TempDir()
	_ = os.WriteFile(filepath.Join(root, "f"), []byte("abc"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "empty"), nil, 0o644)
	_ = os.Mkdir(filepath.Join(root, "d"), 0o755)
	f := HostFS{Root: root}
	for _, p := range []string{"f", "empty", "d"} {
		st, err := f.Lstat(p)
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("stat", "-c", "%s|%i|%F|%y", "--", filepath.Join(root, p))
		cmd.Env = []string{"LC_ALL=C", "TZ=UTC0", "PATH=/usr/bin:/bin"}
		out, err := cmd.Output()
		if err != nil {
			t.Fatal(err)
		}
		if got, want := StatLine(st), strings.TrimSpace(string(out)); got != want {
			t.Fatalf("%s:\n got %q\nwant %q", p, got, want)
		}
	}
}

func TestVidsAreULIDsInOrder(t *testing.T) {
	prev := ""
	for i := 0; i < 5000; i++ {
		v := NewVid()
		u, err := volimg.ParseULID(v)
		if err != nil {
			t.Fatalf("%q: %v", v, err)
		}
		if volimg.ULIDString(u) != v {
			t.Fatalf("%q round trips to %q", v, volimg.ULIDString(u))
		}
		if v <= prev {
			t.Fatalf("%q after %q", v, prev)
		}
		prev = v
	}
	if a, b := NewBoot(), NewBoot(); a == b || len(a) != 16 {
		t.Fatalf("boots %q %q", a, b)
	}
}

func TestFileCursorsSurviveARestart(t *testing.T) {
	dir := t.TempDir()
	c := &FileCursors{Dir: dir}
	if _, ok := c.Load("vnr_X"); ok {
		t.Fatal("a cursor before any")
	}
	c.Save("vnr_X", 42)
	d := &FileCursors{Dir: dir}
	if v, ok := d.Load("vnr_X"); !ok || v != 42 {
		t.Fatalf("%d %v", v, ok)
	}
	d.Drop("vnr_X")
	if _, ok := (&FileCursors{Dir: dir}).Load("vnr_X"); ok {
		t.Fatal("dropped cursor came back")
	}
}

func TestAChangeIsReadByItselfAfterTheDebounce(t *testing.T) {
	root := t.TempDir()
	sig := make(chan struct{}, 1)
	p := NewProducer(ProducerConfig{ReplicaID: "vnr_A", Epoch: 1, Boot: "b", FS: HostFS{Root: root}, Versions: NewVersions(),
		Hooks: hooks{}, Signal: sig, Debounce: time.Millisecond, MaxDelay: 3 * time.Millisecond})
	defer p.Close()
	_ = os.WriteFile(filepath.Join(root, "f"), []byte("x"), 0o644)
	t0 := time.Now()
	p.Note("f")
	select {
	case <-sig:
	case <-time.After(2 * time.Second):
		t.Fatal("no op queued")
	}
	if d := time.Since(t0); d > 500*time.Millisecond {
		t.Fatalf("took %s", d)
	}
	if ops := p.Pending(10, 1<<20); len(ops) != 1 || ops[0].ClientSeq != 1 || ops[0].Op != "put" {
		t.Fatalf("%+v", ops)
	}
	// A path written again and again is read once its writes pause, and at
	// the latest MaxDelay after the first.
	for i := 0; i < 50; i++ {
		_ = os.WriteFile(filepath.Join(root, "g"), []byte(fmt.Sprint(i)), 0o644)
		p.Note("g")
	}
	deadline := time.NewTimer(2 * time.Second)
	defer deadline.Stop()
	var ops []Op
	for {
		ops = p.Pending(100, 1<<20)
		if len(ops) >= 2 && string(ops[len(ops)-1].Data) == "49" {
			break
		}
		select {
		case <-sig:
		case <-deadline.C:
			t.Fatalf("final write was not queued: %+v", ops)
		}
	}
	p.Ack(ops[len(ops)-1].ClientSeq)
	if s := p.Stats(); s.Queued != 0 || s.Acked != int64(len(ops)) {
		t.Fatalf("%+v", s)
	}
}

func TestNotedSameMetadataRewriteCarriesNewBytes(t *testing.T) {
	root := t.TempDir()
	fs := HostFS{Root: root}
	p := NewProducer(ProducerConfig{
		ReplicaID: "vnr_A", Epoch: 1, Boot: "b", FS: fs, Versions: NewVersions(),
		Hooks: hooks{}, Debounce: time.Hour, MaxDelay: time.Hour,
	})
	defer p.Close()
	full := filepath.Join(root, "f")
	if err := os.WriteFile(full, []byte("48"), 0o644); err != nil {
		t.Fatal(err)
	}
	p.Note("f")
	p.Flush()
	first := p.Pending(10, 1<<20)
	if len(first) != 1 || string(first[0].Data) != "48" {
		t.Fatalf("initial snapshot: %+v", first)
	}
	previous := first[0]
	p.Ack(previous.ClientSeq)
	before, err := fs.Lstat("f")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte("49"), 0o644); err != nil {
		t.Fatal(err)
	}
	// In-place tools may preserve mtime; rapid writes can also share a
	// filesystem timestamp tick. Neither makes same-size bytes unchanged.
	stamp := time.Unix(0, before.MtimeNs)
	if err := os.Chtimes(full, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	after, err := fs.Lstat("f")
	if err != nil || !before.Same(after) {
		t.Fatalf("fixture must retain the cached metadata: before=%+v after=%+v err=%v", before, after, err)
	}
	p.Note("f")
	p.Flush()
	ops := p.Pending(10, 1<<20)
	if len(ops) != 1 || string(ops[0].Data) != "49" {
		t.Fatalf("noted rewrite was lost behind unchanged metadata: %+v", ops)
	}
	if ops[0].ClientSeq != previous.ClientSeq+1 || ops[0].BaseVid != previous.Vid {
		t.Fatalf("rewrite does not replace the acknowledged version: %+v", ops[0])
	}
}

// Pause only the first completed real filesystem snapshot, not subsequent reads.
// This lets a competing flush finish first unless the producer orders its reads.
type pausedProducerSnapshotFS struct {
	FS
	mu       sync.Mutex
	paused   bool
	captured chan struct{}
	resume   chan struct{}
}

func (f *pausedProducerSnapshotFS) ReadFile(p string, max int64) ([]byte, Stat, error) {
	data, st, err := f.FS.ReadFile(p, max)
	if err != nil {
		return data, st, err
	}
	f.mu.Lock()
	pause := !f.paused
	f.paused = true
	f.mu.Unlock()
	if pause {
		close(f.captured)
		<-f.resume
	}
	return data, st, nil
}

func TestConcurrentFlushesPreserveFileVersionOrder(t *testing.T) {
	root := t.TempDir()
	fs := &pausedProducerSnapshotFS{
		FS: HostFS{Root: root}, captured: make(chan struct{}), resume: make(chan struct{}),
	}
	versions := NewVersions()
	p := NewProducer(ProducerConfig{
		ReplicaID: "vnr_A", Epoch: 1, Boot: "b", FS: fs, Versions: versions,
		Hooks: hooks{}, Debounce: time.Hour, MaxDelay: time.Hour,
	})
	defer p.Close()
	release := sync.OnceFunc(func() { close(fs.resume) })
	defer release()
	wait := func(label string, done <-chan struct{}) {
		t.Helper()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatalf("%s did not complete", label)
		}
	}
	write := func(data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, "g"), []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("48")
	p.Note("g")
	firstDone := make(chan struct{})
	go func() { p.Flush(); close(firstDone) }()
	wait("first snapshot", fs.captured)
	write("49")
	noted := make(chan struct{})
	go func() { p.Note("g"); close(noted) }()
	wait("note during a blocked read", noted)
	secondDone := make(chan struct{})
	go func() { p.Flush(); close(secondDone) }()
	select {
	case <-secondDone:
		// An unordered flush can queue "49" while "48" is still paused.
	case <-time.After(250 * time.Millisecond):
		// An ordered flush waits for the first snapshot to queue.
	}
	release()
	wait("first flush", firstDone)
	wait("second flush", secondDone)
	ops := p.Pending(10, 1<<20)
	if len(ops) != 2 {
		t.Fatalf("expected both real snapshots, got %+v", ops)
	}
	if string(ops[0].Data) != "48" || string(ops[1].Data) != "49" {
		t.Fatalf("file snapshots queued backwards: %q then %q", ops[0].Data, ops[1].Data)
	}
	if ops[0].ClientSeq != 1 || ops[1].ClientSeq != 2 || ops[1].BaseVid != ops[0].Vid {
		t.Fatalf("broken file version chain: %+v", ops)
	}
	if current, ok := versions.Get("g"); !ok || current.Vid != ops[1].Vid {
		t.Fatalf("producer forgot the final queued version: %+v", current)
	}
}

var _ = errors.New
var _ = sort.Strings

// The host's share of a cross-node change, measured here: a guest's write
// noted, read and queued by the producer (its 1 ms debounce included),
// sequenced, and applied on another replica (temp file, fsync, recorded,
// renamed). No network: what the control plane adds is its sequencing
// transaction and two round trips on the :18048 channel.
//
//	VOLSEQ_BENCH=1 go test -run TestStreamHostShareLatency -v ./internal/volseq/
func TestStreamHostShareLatency(t *testing.T) {
	if os.Getenv("VOLSEQ_BENCH") == "" {
		t.Skip("VOLSEQ_BENCH=1 to measure")
	}
	c := newCluster(t, 2)
	a, b := c.reps[0], c.reps[1]
	a.prod.cfg.Debounce, a.prod.cfg.MaxDelay = time.Millisecond, 5*time.Millisecond
	var lat []time.Duration
	for i := range 300 {
		p := fmt.Sprintf("w-%d", i)
		t0 := time.Now()
		payload := fmt.Sprintf("%d %d", i, t0.UnixNano())
		a.write(t, p, payload)
		for len(a.prod.Pending(10, 1<<20)) == 0 {
			select {
			case <-a.sig:
			case <-time.After(time.Second):
				t.Fatal("no op")
			}
		}
		c.hand(a, false)
		got, err := os.ReadFile(filepath.Join(b.root, p))
		if err != nil || string(got) != payload {
			t.Fatalf("replica bytes differ for %s: got %q, want %q, read error %v", p, got, payload, err)
		}
		lat = append(lat, time.Since(t0))
	}
	sort.Slice(lat, func(i, j int) bool { return lat[i] < lat[j] })
	t.Logf("write on a -> verified bytes on b, host share: p50 %s p90 %s p95 %s p99 %s max %s",
		lat[len(lat)/2], lat[len(lat)*9/10], lat[len(lat)*95/100], lat[len(lat)*99/100], lat[len(lat)-1])
}

func TestACursorFromAnEarlierBootIsNotOne(t *testing.T) {
	dir := t.TempDir()
	(&FileCursors{Dir: dir, Stamp: "boot1"}).Save("vnr_X.e1", 42)
	if v, ok := (&FileCursors{Dir: dir, Stamp: "boot1"}).Load("vnr_X.e1"); !ok || v != 42 {
		t.Fatalf("same boot: %d %v", v, ok)
	}
	if _, ok := (&FileCursors{Dir: dir, Stamp: "boot2"}).Load("vnr_X.e1"); ok {
		t.Fatal("a cursor of an earlier boot was taken")
	}
	// The stale file is gone: the same boot does not get it back either.
	if _, ok := (&FileCursors{Dir: dir, Stamp: "boot1"}).Load("vnr_X.e1"); ok {
		t.Fatal("the stale cursor came back")
	}
	// A cursor written before stamps (or torn) is not one either.
	_ = os.WriteFile(filepath.Join(dir, "vnr_Y.e1.cursor"), []byte("7"), 0o600)
	if _, ok := (&FileCursors{Dir: dir, Stamp: "boot1"}).Load("vnr_Y.e1"); ok {
		t.Fatal("an unstamped cursor was taken")
	}
	_ = os.WriteFile(filepath.Join(dir, "vnr_Z.e1.cursor"), nil, 0o600)
	if _, ok := (&FileCursors{Dir: dir, Stamp: "boot1"}).Load("vnr_Z.e1"); ok {
		t.Fatal("an empty cursor was taken")
	}
}

// Copies go in with no fsync. What a crash leaves, and what replay does:
//
//   - An agent or daemon restart keeps the page cache: every renamed copy is
//     whole, the cursor (same boot) is taken, and a push delivered again is
//     a no-op.
//   - A host reboot takes the replica back to its commit, with any copy the
//     stream put since possibly gone, older, or torn (empty) at its path, and
//     the replica reopens at a new epoch in a new boot: the cursor is not
//     taken, the stream starts again at the next push, and the applier never
//     writes over a path that does not hold exactly the version an entry was
//     based on. A path left behind that way is the change log's and the
//     sync's to bring to head; a new path applies at once; nothing is ever
//     handed over as the replica's own (no guest touched it).
func TestCrashReplayWithoutFsync(t *testing.T) {
	c := newCluster(t, 2)
	a, b := c.reps[0], c.reps[1]
	curDir := t.TempDir()
	mk := func(boot string, epoch int, ver *Versions) *Applier {
		b.prod.Close()
		b.ver = ver
		b.prod = NewProducer(ProducerConfig{ReplicaID: b.id, Epoch: epoch, Boot: boot, FS: b.fs, Versions: ver, Hooks: hooks{}})
		t.Cleanup(b.prod.Close)
		return NewApplier(ApplierConfig{ReplicaID: b.id, CursorKey: fmt.Sprintf("%s.e%d", b.id, epoch), FS: b.fs, Producer: b.prod,
			Target: b.tgt, Cursors: &FileCursors{Dir: curDir, Stamp: boot}, Read: c.reader(b.id)})
	}
	b.app = mk("boot1", 1, b.ver)
	if b.fs.Sync {
		t.Fatal("the test replica fsyncs")
	}
	// The replica's committed state: x and y.
	a.write(t, "x", "x1")
	a.write(t, "y", "y1")
	a.settle()
	c.hand(a, false)
	committed := tree(t, b.root)
	// Since the commit, the stream put x2, z and w on b.
	a.write(t, "x", "x2")
	a.write(t, "z", "z1")
	a.write(t, "w", "w1")
	a.settle()
	c.hand(a, false)
	if got := tree(t, b.root); got["z"] == "" || got["x"] == committed["x"] {
		t.Fatalf("before the crash %v", got)
	}

	// 1. An agent restart (same boot, same epoch): the cursor holds; the
	// same push again applies nothing.
	b.app = mk("boot1", 1, NewVersions())
	last := c.s.log[len(c.s.log)-1].Seq
	r, err := b.app.Push(context.Background(), PushReq{ReplicaID: b.id, Epoch: 1, Prev: 0, Last: last, Entries: c.s.log})
	if err != nil || r.Applied != 0 || r.Cursor != last {
		t.Fatalf("after a restart %+v %v", r, err)
	}

	// 2. A host reboot: b is back at its commit (x1, y1), but its page cache
	// had not written z back (z is gone) and w is torn (empty), and the
	// replica reopens at epoch 2 in another boot.
	_ = os.WriteFile(filepath.Join(b.root, "x"), []byte("x1"), 0o644)
	_ = os.Remove(filepath.Join(b.root, "z"))
	_ = os.WriteFile(filepath.Join(b.root, "w"), nil, 0o644)
	beforeW, _ := b.fs.Lstat("w")
	b.ver = NewVersions()
	b.app = mk("boot2", 2, b.ver)
	if c := b.app.Cursor(); c != 0 {
		t.Fatalf("a rebooted replica kept its cursor %d", c)
	}
	delete(c.pushed, b.id) // the replica's push chain starts over
	// The writer goes on: x and w edited again (based on the versions b lost),
	// a new file v.
	a.write(t, "x", "x3")
	a.write(t, "w", "w2")
	a.write(t, "v", "v1")
	a.settle()
	c.hand(a, false)
	got := tree(t, b.root)
	if got["v"] == "" {
		t.Fatal("a new file did not apply after the reboot")
	}
	afterW, _ := b.fs.Lstat("w")
	if !beforeW.Same(afterW) {
		t.Fatal("the torn file was written over: its version is not the entry's base")
	}
	if xb, _ := os.ReadFile(filepath.Join(b.root, "x")); string(xb) != "x1" {
		t.Fatalf("x is %q: written over a version the entry was not based on", xb)
	}
	// Nothing on b is handed over as its own: no guest changed it.
	b.settle()
	if ops := b.prod.Pending(10, 1<<20); len(ops) != 0 {
		t.Fatalf("b handed over %v", ops)
	}
	// Its cursor, in the new boot, is where the stream has reached.
	if cur := b.app.Cursor(); cur != c.s.log[len(c.s.log)-1].Seq {
		t.Fatalf("cursor %d", cur)
	}
	// Once its sync brings head (the merge's x3, w2, z1), the stream goes on
	// over them as for any copy the host knows.
	for p, body := range map[string]string{"x": "x3", "w": "w2", "z": "z1"} {
		_ = os.WriteFile(filepath.Join(b.root, p), []byte(body), 0o644)
		st, _ := b.fs.Lstat(p)
		for i := len(c.s.log) - 1; i >= 0; i-- {
			if e := c.s.log[i]; e.Path == p && e.Op == "put" {
				b.ver.Set(p, Version{Vid: e.Vid, At: st})
				break
			}
		}
	}
	a.write(t, "x", "x4")
	a.settle()
	c.hand(a, false)
	if xb, _ := os.ReadFile(filepath.Join(b.root, "x")); string(xb) != "x4" {
		t.Fatalf("after the sync x is %q", xb)
	}
}

func TestAPushSaysWhereItsTimeWent(t *testing.T) {
	c := newCluster(t, 2)
	a, b := c.reps[0], c.reps[1]
	a.write(t, "f", "x")
	a.settle()
	ops := a.prod.Pending(10, 1<<20)
	_, served, _ := c.s.hand(Batch{ReplicaID: a.id, Epoch: 1, Boot: a.prod.Boot(), Ops: ops})
	resp, err := b.app.Push(context.Background(), PushReq{ReplicaID: b.id, Epoch: 1, Prev: 0, Last: served[0].Seq, Entries: served})
	if err != nil || resp.Applied != 1 {
		t.Fatalf("%+v %v", resp, err)
	}
	for _, k := range []string{"lock", "stat", "write", "record", "rename", "placed", "notify", "cursor"} {
		if _, ok := resp.StagesMs[k]; !ok {
			t.Fatalf("no %s stage in %v", k, resp.StagesMs)
		}
	}
}
