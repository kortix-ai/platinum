//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fastCP is a control plane that keeps inline metadata the way the real one
// does: stored with the commit, served until reported flushed.
type fastCP struct {
	mu      sync.Mutex
	intents int
	reqs    []CommitReq
	meta    map[string][]byte // kind/sha
	flushed []string          // commit ids reported meta-flushed
	blocks  map[string][]string
	head    string
	early   []string   // blocks reported flushed before their commit was submitted
	ack     *AckPolicy // sent with each commit's answer
}

func newFastCP() *fastCP {
	return &fastCP{meta: map[string][]byte{}, blocks: map[string][]string{}}
}

func (c *fastCP) BeginIntent(context.Context, IntentReq) (Intent, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.intents++
	return Intent{IntentID: fmt.Sprintf("vi_%d", c.intents)}, nil
}

func (c *fastCP) SubmitCommit(_ context.Context, r CommitReq) (CommitResp, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, o := range r.Meta {
		if sum(o.Body).String() != o.Sha {
			return CommitResp{}, errors.New("inline metadata does not hash to its sha")
		}
		c.meta[o.Kind+"/"+o.Sha] = append([]byte(nil), o.Body...)
	}
	c.reqs = append(c.reqs, r)
	c.head = r.CommitID
	return CommitResp{Outcome: "fast", HeadCommitID: r.CommitID, AckPolicy: c.ack}, nil
}

func (c *fastCP) AwaitHead(context.Context, string, string, time.Duration) (HeadResp, error) {
	return HeadResp{}, nil
}
func (c *fastCP) ReportMount(context.Context, string, MountReport) error { return nil }

func (c *fastCP) MetaFlushed(_ context.Context, _, commitID string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.flushed = append(c.flushed, commitID)
	return nil
}

func (c *fastCP) GetMeta(_ context.Context, kind, _, _, sha string) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if b, ok := c.meta[kind+"/"+sha]; ok {
		return append([]byte(nil), b...), nil
	}
	return nil, ErrMetaNotFound
}

func (c *fastCP) BlocksFlushed(_ context.Context, commitID string, shas []string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	submitted := false
	for _, r := range c.reqs {
		submitted = submitted || r.CommitID == commitID
	}
	if !submitted {
		c.early = append(c.early, shas...)
	}
	c.blocks[commitID] = append(c.blocks[commitID], shas...)
	return nil
}

// memObjects is an ObjectStore in memory.
type memObjects struct {
	mu   sync.Mutex
	m    map[string][]byte
	puts int
}

func (o *memObjects) put(k string, b []byte) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.m[k] = append([]byte(nil), b...)
	if !strings.HasSuffix(k, "/"+traceFile) { // puts counts metadata; a boot trace is a hint
		o.puts++
	}
}

func (o *memObjects) get(k string) ([]byte, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	b, ok := o.m[k]
	if !ok {
		return nil, os.ErrNotExist
	}
	return append([]byte(nil), b...), nil
}

func (o *memObjects) PutMap(_ context.Context, _ string, raw []byte) (string, error) {
	o.put("maps/"+sum(raw).String(), raw)
	return sum(raw).String(), nil
}
func (o *memObjects) GetMap(_ context.Context, _, sha string) ([]byte, error) {
	return o.get("maps/" + sha)
}
func (o *memObjects) PutIdx(_ context.Context, _ string, raw []byte) error {
	o.put("idx/"+sum(raw).String(), raw)
	return nil
}
func (o *memObjects) PutCommitFile(_ context.Context, _, _, commitID, name string, body []byte) error {
	o.put(commitID+"/"+name, body)
	return nil
}
func (o *memObjects) GetRefFile(_ context.Context, _, _ string, ref CommitRef, name string) ([]byte, error) {
	return o.get(ref.CommitID + "/" + name)
}

// fakeIndex builds a stand-in index: a root naming the commit and one page
// of the size asked for.
type fakeIndex struct{ pageBytes int }

func (x fakeIndex) Build(_ context.Context, r IndexReq) (IndexResult, error) {
	page := bytes.Repeat([]byte{'p'}, max(x.pageBytes, 16))
	copy(page, r.CommitID)
	return IndexResult{Root: []byte("PTVI root of " + r.CommitID), Pages: [][]byte{page}, FileCount: 3, LogicalBytes: 12}, nil
}

// syncGuest can freeze and sync; sync may write back data first.
type syncGuest struct {
	fakeGuest
	onSync func()
	syncs  int
}

func (g *syncGuest) Sync(context.Context, string, string) error {
	g.syncs++
	if g.onSync != nil {
		g.onSync()
	}
	return nil
}

func newFastMount(t *testing.T, size int64, inline bool) (*Mount, *fastCP, *memObjects) {
	t.Helper()
	m := newTestMount(t, size)
	cp, objs := newFastCP(), &memObjects{m: map[string][]byte{}}
	m.d.cfg.CP, m.d.cfg.Objects, m.d.cfg.Index = cp, objs, fakeIndex{pageBytes: 64}
	m.d.metaQ = make(chan string, 16)
	for _, sub := range []string{"images", "maps", "metapending", "s3pending"} {
		if err := os.MkdirAll(filepath.Join(m.d.cfg.DataDir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	m.st.VolumeID = "vol_fast"
	m.st.Policy.InlineMeta = inline
	m.st.Policy.ZstdBody = inline
	t.Cleanup(func() { stopLoopForCleanup(t, m) }) // before the temp dir goes
	return m, cp, objs
}

// stopLoopForCleanup ends a test's mount: its commit loop first, when the test
// started one, then the base.bin writes the loop queued. A closed mount's loop
// keeps retrying its commit after the test returns. Left running, it calls
// persistBase while this cleanup waits on baseWG (`go test -race` reports Add
// during Wait: the f119824f7 prod deploy, 2026-11-02) or after it returned, and
// writes base.bin into a temp dir being removed ("directory not empty").
func stopLoopForCleanup(t *testing.T, m *Mount) {
	if m.stopOnce != nil {
		m.closeStop()
		select {
		case <-m.loopDone:
		case <-time.After(30 * time.Second):
			t.Errorf("%s: the commit loop did not stop within 30 s of the test's end", m.key())
			return
		}
	}
	m.baseWG.Wait()
}

func takeEpoch(t *testing.T, m *Mount) *epoch {
	t.Helper()
	e, err := m.switchEpoch(false)
	if err != nil || e == nil {
		t.Fatalf("switch epoch: %v %v", e, err)
	}
	return e
}

// The inline commit sends its metadata with the head CAS and uploads none of
// it first; the flush after the ack puts every object in S3 and reports it.
// Until then a reader on another host rebuilds the image through the control
// plane, and a restarted daemon flushes what it left.
func TestInlineCommitMetadataRoundTrip(t *testing.T) {
	const size = 8 * BlockSize
	m, cp, objs := newFastMount(t, size, true)
	ctx := context.Background()
	payload := bytes.Repeat([]byte("volume bytes "), 1000)
	if err := m.writeAt(ctx, payload, 3*BlockSize+4096); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	res, err := m.commitEpoch(ctx, e)
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != "fast" || len(cp.reqs) != 1 {
		t.Fatalf("commit: %+v, %d submits", res, len(cp.reqs))
	}
	req := cp.reqs[0]
	kinds := map[string]int{}
	for _, o := range req.Meta {
		kinds[o.Kind]++
	}
	if kinds[MetaImage] != 1 || kinds[MetaIndex] != 1 || kinds[MetaMaps] != 1 || kinds[MetaIdx] != 1 {
		t.Fatalf("inline metadata kinds: %v", kinds)
	}
	if !req.Zstd {
		t.Fatal("the commit request does not carry the policy's zstdBody")
	}
	if req.IntentID != "" || cp.intents != 0 {
		t.Fatalf("a small inline commit opened an intent (%q, %d)", req.IntentID, cp.intents)
	}
	if objs.puts != 0 {
		t.Fatalf("%d metadata objects went to S3 before the ack", objs.puts)
	}
	if _, err := os.Stat(m.d.metaPendingPath(req.CommitID)); err != nil {
		t.Fatalf("no pending metadata kept for the flush: %v", err)
	}

	// Another host (empty caches) opens the commit before the flush.
	other := newTestMount(t, size)
	other.d.cfg.CP, other.d.cfg.Objects = cp, objs
	ref := CommitRef{CommitID: req.CommitID, ImageSha: req.ImageSha, IndexSha: req.IndexSha, SizeBytes: req.SizeBytes}
	img, _, err := other.d.loadImage(ctx, "org", "vol_fast", ref)
	if err != nil {
		t.Fatalf("load the unflushed image through the control plane: %v", err)
	}
	if img.At(3) != m.ls.Load().base.At(3) || img.At(3).IsZero() {
		t.Fatal("the image rebuilt from the control plane is not the committed one")
	}

	// The flush (as a restarted daemon runs it).
	m.d.requeueMetaFlush()
	id := <-m.d.metaQ
	id2 := ""
	select {
	case id2 = <-m.d.metaQ: // the commit's own queueing
	default:
	}
	if id != req.CommitID || (id2 != "" && id2 != req.CommitID) {
		t.Fatalf("queued %q %q, want %s", id, id2, req.CommitID)
	}
	if err := m.d.flushMeta(id); err != nil {
		t.Fatal(err)
	}
	for _, o := range req.Meta {
		var k string
		switch o.Kind {
		case MetaImage:
			k = req.CommitID + "/image.json"
		case MetaIndex:
			k = req.CommitID + "/index.bin"
		default:
			k = o.Kind + "/" + o.Sha
		}
		if b, err := objs.get(k); err != nil || !bytes.Equal(b, o.Body) {
			t.Fatalf("after the flush S3 lacks %s: %v", k, err)
		}
	}
	if len(cp.flushed) != 1 || cp.flushed[0] != req.CommitID {
		t.Fatalf("meta-flushed reports: %v", cp.flushed)
	}
	if _, err := os.Stat(m.d.metaPendingPath(req.CommitID)); !os.IsNotExist(err) {
		t.Fatalf("pending metadata left after the flush: %v", err)
	}
}

// A redaction gives a kept commit a new image.json (its residue zeroed) and
// holds it in the control plane until the flush puts it in S3; until then S3
// has the old bytes under the commit's key. A host that opens the commit by
// its new sha takes the held copy, not the old one.
func TestLoadImageTakesTheHeldCopyOverAStaleOne(t *testing.T) {
	const size = 8 * BlockSize
	m, cp, objs := newFastMount(t, size, true)
	ctx := context.Background()
	if err := m.writeAt(ctx, bytes.Repeat([]byte("volume bytes "), 1000), 3*BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	req := cp.reqs[0]
	var old []byte
	for _, o := range req.Meta {
		if o.Kind == MetaImage {
			old = o.Body
		}
	}
	// S3 has the commit's old image.json; the control plane holds the new one.
	objs.put(req.CommitID+"/image.json", old)
	scrubbed := append(append([]byte(nil), old...), '\n')
	cp.mu.Lock()
	cp.meta[MetaImage+"/"+sum(scrubbed).String()] = scrubbed
	cp.mu.Unlock()
	other := newTestMount(t, size)
	other.d.cfg.CP, other.d.cfg.Objects = cp, objs
	ref := CommitRef{CommitID: req.CommitID, ImageSha: sum(scrubbed).String(), IndexSha: req.IndexSha, SizeBytes: req.SizeBytes}
	if _, _, err := other.d.loadImage(ctx, "org", "vol_fast", ref); err != nil {
		t.Fatalf("open by the new sha while S3 has the old image.json: %v", err)
	}
}

// Metadata over the inline bounds, or a control plane without the inline
// commit, goes up in the commit's own wave, and the intent is taken.
func TestLargeOrOldCommitUploadsMetadata(t *testing.T) {
	for _, c := range []struct {
		name   string
		inline bool
		page   int
	}{{"over the bound", true, InlineMetaMaxBytes + 1}, {"old control plane", false, 64}} {
		t.Run(c.name, func(t *testing.T) {
			m, cp, objs := newFastMount(t, 4*BlockSize, c.inline)
			m.d.cfg.Index = fakeIndex{pageBytes: c.page}
			if err := m.writeAt(context.Background(), []byte("x"), 5000); err != nil {
				t.Fatal(err)
			}
			if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
				t.Fatal(err)
			}
			req := cp.reqs[0]
			if len(req.Meta) != 0 {
				t.Fatalf("%d objects sent inline", len(req.Meta))
			}
			for _, k := range []string{req.CommitID + "/image.json", req.CommitID + "/index.bin"} {
				if _, err := objs.get(k); err != nil {
					t.Fatalf("%s not uploaded: %v", k, err)
				}
			}
			if wantIntent := !c.inline; (cp.intents == 1) != wantIntent || (req.IntentID != "") != wantIntent {
				t.Fatalf("intents=%d intentId=%q", cp.intents, req.IntentID)
			}
		})
	}
}

// A guest that can sync is synced before the freeze. When the sync leaves
// nothing new on the device the commit is a no-op and the guest is never
// frozen; when it writes data back, the freeze follows.
func TestGuestSyncBeforeFreeze(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	g := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m.d.cfg.Guest = g
	e, _, err := m.freezeSwitch(context.Background(), CommitOpts{Reason: "api"})
	if err != nil || e != nil || g.freezes != 0 || g.syncs != 1 {
		t.Fatalf("clean: epoch=%v err=%v freezes=%d syncs=%d", e, err, g.freezes, g.syncs)
	}
	g.onSync = func() {
		if err := m.writeAt(context.Background(), []byte("written back by the sync"), 9*UnitSize); err != nil {
			t.Error(err)
		}
	}
	e, _, err = m.freezeSwitch(context.Background(), CommitOpts{Reason: "api"})
	if err != nil || e == nil || g.freezes != 1 {
		t.Fatalf("dirty: epoch=%v err=%v freezes=%d", e, err, g.freezes)
	}
	// Without the sync cap the freeze runs as before.
	m2 := newTestMount(t, 4*BlockSize)
	g2 := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}}
	m2.d.cfg.Guest = g2
	if _, _, err := m2.freezeSwitch(context.Background(), CommitOpts{Reason: "api"}); err != nil || g2.syncs != 0 || g2.freezes != 1 {
		t.Fatalf("no sync cap: err=%v syncs=%d freezes=%d", err, g2.syncs, g2.freezes)
	}
}

// base.bin is written behind the commit. A restart that finds it older than
// the state (the write never ran) rebuilds the base from the image.
func TestStaleBaseIsRebuilt(t *testing.T) {
	const size = 4 * BlockSize
	m, cp, _ := newFastMount(t, size, true)
	ctx := context.Background()
	old := m.ls.Load().base
	if err := writeBase(m.dir, old, "", false); err != nil {
		t.Fatal(err)
	}
	oldSha := sum(old.Clone().describeCanonical()).String()
	if err := writeBase(m.dir, old, oldSha, false); err != nil {
		t.Fatal(err)
	}
	if err := m.writeAt(ctx, []byte("after the base"), BlockSize+100); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	want := m.ls.Load().base
	m.baseMu.Lock() // the write behind the commit has run (or never will)
	m.baseGen.Add(1)
	m.baseMu.Unlock()
	// As if the daemon died before it ran: the old base and its tag.
	if err := writeBase(m.dir, old, oldSha, false); err != nil {
		t.Fatal(err)
	}
	st := m.snapshotState()
	if st.BaseRef.ImageSha == oldSha || st.BaseRef.CommitID != cp.head {
		t.Fatalf("state after the commit: %+v", st.BaseRef)
	}
	got, err := m.d.loadBase(m.dir, st)
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(got.Range(0, got.NBlocks())) != fmt.Sprint(want.Range(0, want.NBlocks())) {
		t.Fatal("the rebuilt base is not the committed image")
	}
	if tag, _ := os.ReadFile(filepath.Join(m.dir, "base.tag")); string(tag) != st.BaseRef.ImageSha {
		t.Fatalf("base.tag after the rebuild: %q", tag)
	}
	// A current tag reads base.bin as is.
	if got, err := m.d.loadBase(m.dir, st); err != nil || fmt.Sprint(got.Range(0, got.NBlocks())) != fmt.Sprint(want.Range(0, want.NBlocks())) {
		t.Fatalf("reload: %v", err)
	}
}

// describeCanonical is image.json of the map (test helper).
func (m *ImageMap) describeCanonical() []byte {
	d, _ := m.Describe(map[int]bool{})
	return d.Canonical()
}

// Fast-acked blocks recorded in one marker are stored in S3 by a restarted
// daemon, reported flushed per commit, unpinned, and the marker goes.
func TestFastAckMarkerRestart(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	d := m.d
	cp := newFastCP()
	d.cfg.CP = cp
	if err := os.MkdirAll(filepath.Join(d.cfg.DataDir, "s3pending"), 0o700); err != nil {
		t.Fatal(err)
	}
	var shas []string
	for i := byte(1); i <= 3; i++ {
		raw := bytes.Repeat([]byte{i}, BlockSize)
		s := sum(raw).String()
		if err := d.l1.InsertDurable("org", s, raw); err != nil {
			t.Fatal(err)
		}
		shas = append(shas, s)
	}
	b, _ := json.Marshal(fastAckMarker{Org: "org", Shas: shas})
	if err := writeFileSynced(d.markerPath("vc_fast1"), b); err != nil {
		t.Fatal(err)
	}
	if pins := pendingPins(d.cfg.DataDir); len(pins) != 3 {
		t.Fatalf("pins from the marker: %v", pins)
	}
	d.s3Queue = make(chan fastAckPut, 16)
	d.requeueFastAck()
	goLoop(t, d, d.fastAckLoop)
	goLoop(t, d, d.flushedLoop)
	deadline := time.Now().Add(10 * time.Second)
	for {
		cp.mu.Lock()
		n := len(cp.blocks["vc_fast1"])
		cp.mu.Unlock()
		_, merr := os.Stat(d.markerPath("vc_fast1"))
		if n == 3 && os.IsNotExist(merr) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("flushed reports %d, marker %v", n, merr)
		}
		time.Sleep(20 * time.Millisecond)
	}
	for _, s := range shas {
		if ok, _ := d.cfg.Store.Has(context.Background(), "org", s); !ok {
			t.Fatalf("block %s not in S3", s)
		}
	}
}

// The write-behind never changes what a commit stores. Random writes,
// discards, rewrites and commits race the scanner (which uploads idle
// blocks of the active epoch while a writer keeps going); every commit
// reuses what it can, and the result must equal the model byte for byte,
// read through the mount and rebuilt from the object store alone.
func TestWriteBehindFuzz(t *testing.T) {
	prev := wbAlloc
	wbAlloc = true
	defer func() { wbAlloc = prev }()
	const size = 64 * BlockSize
	for seed := int64(1); seed <= 6; seed++ {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			m := newTestMount(t, size)
			m.d.wb = &writeBehind{d: m.d, enabled: true, verifyPct: 0, sem: make(chan struct{}, 4)}
			ctx := context.Background()
			rng := rand.New(rand.NewSource(seed))
			model := make([]byte, size)
			var mu sync.Mutex // guards model against the concurrent writer
			fill := byte(1)
			write := func(r *rand.Rand) {
				blk := int64(r.Intn(size / BlockSize))
				off := blk*BlockSize + int64(r.Intn(BlockSize/512))*512
				n := int64(r.Intn(32)+1) * 512
				if r.Intn(5) == 0 {
					off, n = blk*BlockSize, BlockSize
				}
				n = min(n, size-off)
				mu.Lock()
				defer mu.Unlock()
				if r.Intn(6) == 0 {
					if err := m.zeroRange(ctx, off, n); err != nil {
						t.Error(err)
					}
					clear(model[off : off+n])
					return
				}
				p := make([]byte, n)
				for i := range p {
					p[i] = fill ^ byte(i*7)
				}
				fill++
				if err := m.writeAt(ctx, p, off); err != nil {
					t.Error(err)
				}
				copy(model[off:], p)
			}
			reused := 0
			for round := 0; round < 12; round++ {
				// Enough dirty blocks for the scanner to run.
				for i := 0; i < 60; i++ {
					write(rng)
				}
				// Scan twice (the first only notes what it saw), while a writer
				// keeps rewriting some of the same blocks.
				stop := make(chan struct{})
				done := make(chan struct{})
				wr := rand.New(rand.NewSource(seed*100 + int64(round)))
				go func() {
					defer close(done)
					for {
						select {
						case <-stop:
							return
						default:
							write(wr)
						}
					}
				}()
				m.d.wb.scan(m)
				m.d.wb.scan(m)
				waitWB(t, m)
				m.d.wb.scan(m)
				waitWB(t, m)
				close(stop)
				<-done
				if rng.Intn(3) > 0 {
					if _, err := m.switchEpoch(false); err != nil {
						t.Fatal(err)
					}
					reused += commitOldestWB(t, m)
				}
			}
			if _, err := m.switchEpoch(false); err != nil {
				t.Fatal(err)
			}
			for len(m.ls.Load().frozen) > 0 {
				reused += commitOldestWB(t, m)
			}
			if reused == 0 {
				t.Fatal("no commit reused a write-behind upload: the fuzz proved nothing")
			}
			got := make([]byte, size)
			if err := m.readAt(ctx, got, 0); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, model) {
				t.Fatal("the mount diverges from the model")
			}
			// Rebuilt from the object store alone, as another host would.
			base := m.ls.Load().base
			for blk, sha := range base.Range(0, base.NBlocks()) {
				want := model[int64(blk)*BlockSize : int64(blk+1)*BlockSize]
				if sha.IsZero() {
					if !isZero(want) {
						t.Fatalf("block %d is a hole in the image but not in the model", blk)
					}
					continue
				}
				b, err := m.d.cfg.Store.Get(ctx, "org", sha.String())
				if err != nil {
					t.Fatalf("block %d (%s) not in the store: %v", blk, sha.String()[:12], err)
				}
				if !bytes.Equal(b, want) {
					t.Fatalf("block %d in the store diverges from the model", blk)
				}
			}
			t.Logf("seed %d: %d blocks reused, %d torn scans", seed, reused, m.d.wb.torn.Load())
		})
	}
}

func waitWB(t *testing.T, m *Mount) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		m.wb.mu.Lock()
		n := len(m.wb.busy)
		m.wb.mu.Unlock()
		if n == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("write-behind uploads did not finish")
		}
		time.Sleep(time.Millisecond)
	}
}

// commitOldestWB is commitOldest taking write-behind uploads where valid.
func commitOldestWB(t *testing.T, m *Mount) int {
	t.Helper()
	e := m.oldestFrozen()
	if e == nil {
		return 0
	}
	base := m.ls.Load().base
	next := base.Clone()
	buf := make([]byte, BlockSize)
	n := 0
	for _, blk := range e.bm.dirtyBlocks() {
		if sha, ok := m.wbReuse(context.Background(), e, base, blk, buf); ok {
			next.Set(blk, sha)
			n++
			continue
		}
		sha, _, err := m.commitBlock(context.Background(), e, base, blk, buf, false)
		if err != nil {
			t.Fatalf("commit block %d: %v", blk, err)
		}
		next.Set(blk, sha)
	}
	m.mergeDown(e, next)
	m.wbForget(e.id)
	return n
}

// memL2 is a regional cache in memory, keyed like the real one.
type memL2 struct {
	mu sync.Mutex
	m  map[string][]byte
}

func (l *memL2) Get(_ context.Context, key string) ([]byte, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	b, ok := l.m[key]
	if !ok {
		return nil, os.ErrNotExist
	}
	return b, nil
}

// GetVerifiedAt: the one node is "mem"; any other name is not in the ring,
// so its answer can never be a miss.
func (l *memL2) GetVerifiedAt(ctx context.Context, key, node string) ([]byte, []byte, error) {
	b, err := l.Get(ctx, key)
	if err != nil && node != "mem" && node != "" {
		return nil, nil, errors.New("node not in this ring")
	}
	return b, nil, err
}
func (l *memL2) Put(ctx context.Context, key string, b []byte) error {
	return l.PutProducer(ctx, key, b)
}
func (l *memL2) PutProducer(_ context.Context, key string, b []byte) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.m[key] = append([]byte(nil), b...)
	return nil
}

// volume.flush_l2 stores what the L2 holds, calls a block already in S3
// flushed (its writer stored it and died before saying so), and only a block
// on neither missing: that is what rewinds a volume.
func TestFlushL2(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	d := m.d
	l2 := &memL2{m: map[string][]byte{}}
	d.l2 = newL2Tier(d.ctx, l2)
	ctx := context.Background()
	blk := func(b byte) ([]byte, string) {
		raw := bytes.Repeat([]byte{b}, BlockSize)
		return raw, sum(raw).String()
	}
	inL2, shaL2 := blk(1)
	if _, err := d.l2.putPinned(ctx, "org", shaL2, inL2, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	inS3, shaS3 := blk(2)
	if _, _, err := d.cfg.Store.Put(ctx, "org", inS3); err != nil {
		t.Fatal(err)
	}
	_, shaGone := blk(3)
	// Another org's copy of the same bytes is not this org's block.
	other, shaOther := blk(4)
	if _, err := d.l2.putPinned(ctx, "org_other", shaOther, other, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	// Read from a node this host does not know: nothing may be called missing.
	res, err := d.FlushL2(ctx, "org", "https://elsewhere:8082", []string{shaGone})
	if err != nil || len(res.Missing) != 0 || len(res.Failed) != 1 {
		t.Fatalf("a miss on an unknown node: %+v %v", res, err)
	}
	res, err = d.FlushL2(ctx, "org", "mem", []string{shaL2, shaS3, shaGone, shaOther})
	if err != nil {
		t.Fatal(err)
	}
	flushed := fmt.Sprint(res.Flushed)
	if len(res.Flushed) != 2 || !bytes.Contains([]byte(flushed), []byte(shaL2)) || !bytes.Contains([]byte(flushed), []byte(shaS3)) {
		t.Fatalf("flushed %v", res.Flushed)
	}
	if len(res.Missing) != 2 || len(res.Failed) != 0 {
		t.Fatalf("missing %v failed %v", res.Missing, res.Failed)
	}
	if b, err := d.cfg.Store.Get(ctx, "org", shaL2); err != nil || !bytes.Equal(b, inL2) {
		t.Fatalf("the L2 block did not reach the store: %v", err)
	}
}

// A fast-acked block whose S3 copy already exists lands at once. Its flushed
// report must not reach the control plane before the commit that records it
// pending, or the pending row is never deleted and durable_seq stays behind.
func TestFastAckFlushedAfterSubmit(t *testing.T) {
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	l2 := &memL2{m: map[string][]byte{}}
	m.d.cfg.L2 = l2
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	m.st.Policy.L2, m.st.Policy.FastAck = true, true
	goLoop(t, m.d, m.d.fastAckLoop)
	goLoop(t, m.d, m.d.flushedLoop)
	ctx := context.Background()
	raw := bytes.Repeat([]byte{9}, BlockSize)
	sha := sum(raw).String()
	if _, _, err := m.d.cfg.Store.Put(ctx, m.org(), raw); err != nil {
		t.Fatal(err)
	}
	if err := m.writeAt(ctx, raw, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	if len(cp.reqs) != 1 || len(cp.reqs[0].PendingBlocks) == 0 {
		t.Fatalf("not a fast-acked commit: %+v", res)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		cp.mu.Lock()
		got, early := fmt.Sprint(cp.blocks[res.Ref.CommitID]), len(cp.early)
		cp.mu.Unlock()
		if early > 0 {
			t.Fatalf("%d blocks reported flushed before their commit was submitted", early)
		}
		if bytes.Contains([]byte(got), []byte(sha)) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("block %s never reported flushed (got %s)", sha, got)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
