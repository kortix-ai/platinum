package main

// The sequencer stream, a node replica's side (docs/internal/volume-node-share-plan.md,
// P3; internal/volseq has the producer and the applier, the control plane's
// side is apps/api/src/vol/seqStream.ts and seqPump.ts).
//
// The control plane opens every connection, on the :18048 channel it already
// dials (bearer, TLS), so no host ever talks to another:
//
//	POST /v1/vol-seq/pull {waitMs, acks, replicas}
//	    -> {batches, cursors}
//	  A long poll. acks are what the control plane decided for the ops it took
//	  last time (dropped from the queues here); replicas are this host's
//	  replicas whose volume streams now (a producer is started for each, and
//	  stopped for any other). Answered as soon as a replica has ops waiting,
//	  else after waitMs with none.
//	POST /v1/vol-seq/push {replicaId, epoch, prev, last, entries}
//	    -> {cursor, applied, there, kept, gap}
//	  The volume's ordered stream for one replica, applied before the answer.
//
// The producers hear the node's guests through nodefs (the volume daemon's
// hub, volShareObserve). The appliers write into the replica's host
// filesystem with the same rules as the replica's change-log runs
// (vol_logapply.go): under the replica's file gate, its commits held, every
// copy recorded with vold before its rename, the replica's guests told
// (volShareInvalidate), and each copy noted where the replica's syncs and
// runs look (its synced files and log records), so they see it as the
// host's copy, never the guest's.

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volseq"
)

const (
	// volSeqPullWaitMax bounds a long poll.
	volSeqPullWaitMax = 25 * time.Second
	// volSeqIdle: no poll for this long (the volume stopped streaming, or no
	// control plane runs a pump) stops every producer of this host. Their
	// queues would only grow; the commit carries what they held.
	volSeqIdle = 90 * time.Second
	// What one answer carries per replica, at most (the rest goes next).
	volSeqPullOps   = 500
	volSeqPullBytes = 4 << 20
)

type volSeqHost struct {
	once    sync.Once
	boot    string
	cursors *volseq.FileCursors
	signal  chan struct{}

	mu     sync.Mutex
	reps   map[string]*volSeqRep
	byRoot map[string]*volSeqRep
	// wake is closed (and replaced) whenever a producer queues ops: every
	// pull waiting then looks again.
	wake chan struct{}
	// lastPull: when the last poll came (a monoclock stamp).
	lastPull atomic.Int64
}

var volSeq = &volSeqHost{reps: map[string]*volSeqRep{}, byRoot: map[string]*volSeqRep{}, wake: make(chan struct{})}

// cursorKey is what the replica's applied cursor is kept under: its epoch
// too (a replica reopened at a new epoch is back at its commit).
func (r *volSeqRep) cursorKey() string { return fmt.Sprintf("%s.e%d", r.id, r.epoch) }

// volSeqRep is one streaming replica of this host.
type volSeqRep struct {
	id, volumeID string
	epoch, gen   int
	root         string
	ver          *volseq.Versions
	prod         *volseq.Producer
	app          *volseq.Applier

	placeMu sync.Mutex
	placeQ  []vold.AdoptEntry
	placing bool

	idxMu  sync.Mutex
	idx    *volimg.Index
	idxRef string
	idxAt  time.Time
	org    string
	base   vold.CommitRef
}

func (h *volSeqHost) init() {
	h.once.Do(func() {
		h.boot = volseq.NewBoot()
		// Stamped with this boot: an earlier boot's cursor describes copies a
		// reboot took away with the replica's uncommitted state.
		h.cursors = &volseq.FileCursors{Dir: filepath.Join(dataRoot, "vol-seq"), Stamp: vold.BootID()}
		h.signal = make(chan struct{}, 1)
		go h.fanOut()
		go h.idleWatch()
		volSeqObserve(volSeqObserver{h})
	})
}

// idle reports whether no control plane has polled this host for volSeqIdle
// (false before the first poll).
func (h *volSeqHost) idle() bool {
	last := h.lastPull.Load()
	return last != 0 && monoclock.Since(last) >= volSeqIdle
}

// idleWatch stops every stream of this host once no control plane polls it.
func (h *volSeqHost) idleWatch() {
	for range time.Tick(10 * time.Second) {
		if !h.idle() {
			continue
		}
		h.mu.Lock()
		reps := make([]*volSeqRep, 0, len(h.reps))
		for _, r := range h.reps {
			reps = append(reps, r)
		}
		h.mu.Unlock()
		for _, r := range reps {
			h.stop(r, true)
		}
	}
}

// volSeqObserve has the stream's observer hear the node's nodefs hub, in the
// volume daemon (volShareObserve).
func volSeqObserve(o nodefs.Observer) { volShareObserve(o) }

// volSeqBusy: a guest of this node holds the file open for writing. A daemon
// that does not answer counts as yes: the producer asks again, and past its
// give-up the replica's commit carries the file.
func volSeqBusy(st volseq.Stat) bool {
	c := volClient()
	if c == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	w, err := c.ShareWriting(ctx, st.Dev, st.Ino)
	return w || err != nil
}

// fanOut turns the producers' signal into a wake of every waiting pull.
func (h *volSeqHost) fanOut() {
	for range h.signal {
		h.mu.Lock()
		close(h.wake)
		h.wake = make(chan struct{})
		h.mu.Unlock()
	}
}

type volSeqObserver struct{ h *volSeqHost }

func (o volSeqObserver) rep(root string) *volSeqRep {
	o.h.mu.Lock()
	defer o.h.mu.Unlock()
	return o.h.byRoot[filepath.Clean(root)]
}

func (o volSeqObserver) Changed(root, p string) {
	if r := o.rep(root); r != nil {
		r.prod.Note(p)
	}
}

func (o volSeqObserver) Closed(root, p string) { o.Changed(root, p) }

// streaming reports a replica of this host whose volume streams now.
func (h *volSeqHost) streaming(replicaID string) *volSeqRep {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.reps[replicaID]
}

// ack drops what the control plane decided. A fenced epoch's producer stops.
func (h *volSeqHost) ack(acks []volseq.Ack) {
	for _, a := range acks {
		r := h.streaming(a.ReplicaID)
		if r == nil || r.epoch != a.Epoch || r.prod.Boot() != a.Boot {
			continue
		}
		if a.Fenced {
			h.stop(r, false)
			continue
		}
		r.prod.Ack(a.UpTo)
	}
}

func (h *volSeqHost) stop(r *volSeqRep, dropCursor bool) {
	h.mu.Lock()
	if h.reps[r.id] == r {
		delete(h.reps, r.id)
	}
	if h.byRoot[r.root] == r {
		delete(h.byRoot, r.root)
	}
	h.mu.Unlock()
	r.prod.Close()
	if dropCursor {
		h.cursors.Drop(r.cursorKey())
	}
	log.Printf("[host-agent] vol-seq: %s stopped streaming (epoch %d)", r.id, r.epoch)
}

// set makes this host stream exactly the replicas the control plane named:
// one it holds open at that epoch gets a producer and an applier, any other
// stops (its volume stopped streaming, the replica closed or reopened).
func (h *volSeqHost) set(ctx context.Context, want []volseq.Streaming) {
	c := volClient()
	if c == nil {
		return
	}
	byID := map[string]volseq.Streaming{}
	for _, s := range want {
		if strings.HasPrefix(s.ReplicaID, "vnr_") && validateIdentifier("replica_id", s.ReplicaID) == nil {
			byID[s.ReplicaID] = s
		}
	}
	h.mu.Lock()
	var stale []*volSeqRep
	for id, r := range h.reps {
		if s, ok := byID[id]; !ok || s.Epoch != r.epoch {
			stale = append(stale, r)
		}
	}
	h.mu.Unlock()
	// Its cursor goes with it: a replica reopened at a new epoch came back
	// at its last commit (a host crash drops what it held uncommitted), so
	// what the stream applied to the old one is not there to skip.
	for _, r := range stale {
		h.stop(r, true)
	}
	var missing []volseq.Streaming
	h.mu.Lock()
	for id, s := range byID {
		if h.reps[id] == nil {
			missing = append(missing, s)
		}
	}
	h.mu.Unlock()
	if len(missing) == 0 {
		return
	}
	infos, err := c.Replicas(ctx)
	if err != nil {
		log.Printf("[host-agent] vol-seq: list replicas: %v", err)
		return
	}
	open := map[string]vold.ReplicaInfo{}
	for _, ri := range infos {
		open[ri.ReplicaID] = ri
	}
	for _, s := range missing {
		ri, ok := open[s.ReplicaID]
		if !ok || !ri.Mounted || ri.Epoch != s.Epoch || ri.Mountpoint == "" || ri.VolumeID != s.VolumeID {
			continue
		}
		h.start(ri)
	}
}

func (h *volSeqHost) start(ri vold.ReplicaInfo) {
	root := filepath.Clean(ri.Mountpoint)
	r := &volSeqRep{id: ri.ReplicaID, volumeID: ri.VolumeID, epoch: ri.Epoch, gen: ri.Generation, root: root, ver: volseq.NewVersions()}
	if r.gen == 0 {
		r.gen = ri.Epoch
	}
	fs := volSeqFS{HostFS: volseq.HostFS{Root: root}, id: r.id}
	go fs.sweepTemps()
	r.prod = volseq.NewProducer(volseq.ProducerConfig{
		ReplicaID: r.id, Epoch: r.epoch, Boot: h.boot, FS: fs, Versions: r.ver, Hooks: volSeqHooks{r}, Signal: h.signal,
		Logf: log.Printf,
	})
	r.app = volseq.NewApplier(volseq.ApplierConfig{
		ReplicaID: r.id, CursorKey: r.cursorKey(), FS: fs, Producer: r.prod, Target: volSeqTarget{r}, Cursors: h.cursors, Logf: log.Printf,
		Read: func(ctx context.Context, after int64) ([]volseq.Entry, int64, bool, error) {
			entries, last, more, err := volReadDriveLog(ctx, r.id, after)
			if err != nil {
				return nil, after, false, err
			}
			out := make([]volseq.Entry, 0, len(entries))
			for _, e := range entries {
				out = append(out, volSeqEntryOf(e))
			}
			return out, last, more, nil
		},
	})
	h.mu.Lock()
	if old := h.reps[r.id]; old != nil {
		h.mu.Unlock()
		r.prod.Close()
		return
	}
	h.reps[r.id] = r
	h.byRoot[root] = r
	h.mu.Unlock()
	log.Printf("[host-agent] vol-seq: %s streams (volume %s, epoch %d, root %s)", r.id, r.volumeID, r.epoch, root)
}

func volSeqEntryOf(e volLogEntry) volseq.Entry {
	out := volseq.Entry{Seq: e.Seq, Path: e.Path, Op: e.Op, Vid: e.Vid, BaseVid: e.BaseVid, Size: e.Size, MountID: e.MountID, At: e.At,
		StreamVid: e.StreamVid, SrcPath: e.SrcPath, Inline: e.Inline, Mode: e.Mode, UID: e.UID, GID: e.GID, MtimeNs: e.MtimeNs,
		Holes: e.Holes, Data: e.Data}
	out.Commit.CommitID = e.Commit.CommitID
	return out
}

// collect is every streaming replica's waiting ops, and every cursor.
func (h *volSeqHost) collect() volseq.PullResp {
	h.mu.Lock()
	reps := make([]*volSeqRep, 0, len(h.reps))
	for _, r := range h.reps {
		reps = append(reps, r)
	}
	h.mu.Unlock()
	resp := volseq.PullResp{Batches: []volseq.Batch{}, Cursors: map[string]int64{}}
	for _, r := range reps {
		if c, ok := h.cursors.Load(r.cursorKey()); ok {
			resp.Cursors[r.id] = c
		}
		if ops := r.prod.Pending(volSeqPullOps, volSeqPullBytes); len(ops) > 0 {
			resp.Batches = append(resp.Batches, volseq.Batch{ReplicaID: r.id, Epoch: r.epoch, Boot: r.prod.Boot(), Ops: ops})
		}
	}
	return resp
}

// ---- the :18048 handlers ----

var volSeqPulls, volSeqPushes atomic.Uint64

func volSeqHTTP(expectedHeader []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), expectedHeader) != 1 {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte("bad token"))
			return
		}
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		volSeq.init()
		switch r.URL.Path {
		case "/v1/vol-seq/pull":
			volSeq.pull(w, r)
		case "/v1/vol-seq/push":
			volSeq.push(w, r)
		default:
			volSeqReply(w, http.StatusNotFound, map[string]any{"code": "not_found", "error": "no such vol-seq path"})
		}
	}
}

func volSeqReply(w http.ResponseWriter, status int, body any) {
	b, _ := json.Marshal(body)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

func (h *volSeqHost) pull(w http.ResponseWriter, r *http.Request) {
	volSeqPulls.Add(1)
	h.lastPull.Store(monoclock.Now())
	defer func() { h.lastPull.Store(monoclock.Now()) }()
	var req volseq.PullReq
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&req); err != nil {
		volSeqReply(w, http.StatusBadRequest, map[string]any{"code": "invalid_request", "error": err.Error()})
		return
	}
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(volSeqPullWaitMax + 10*time.Second))
	h.ack(req.Acks)
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	h.set(ctx, req.Replicas)
	cancel()
	wait := time.Duration(req.WaitMs) * time.Millisecond
	if wait < 0 {
		wait = 0
	}
	if wait > volSeqPullWaitMax {
		wait = volSeqPullWaitMax
	}
	deadline := time.Now().Add(wait)
	for {
		h.mu.Lock()
		wake := h.wake
		h.mu.Unlock()
		resp := h.collect()
		left := time.Until(deadline)
		if len(resp.Batches) > 0 || left <= 0 {
			volSeqReply(w, http.StatusOK, resp)
			return
		}
		select {
		case <-wake:
		case <-time.After(left):
		case <-r.Context().Done():
			return
		}
	}
}

func (h *volSeqHost) push(w http.ResponseWriter, r *http.Request) {
	volSeqPushes.Add(1)
	var req volseq.PushReq
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<20)).Decode(&req); err != nil {
		volSeqReply(w, http.StatusBadRequest, map[string]any{"code": "invalid_request", "error": err.Error()})
		return
	}
	rep := h.streaming(req.ReplicaID)
	if rep == nil || rep.epoch != req.Epoch {
		volSeqReply(w, http.StatusConflict, map[string]any{"code": "not_streaming", "error": "this host does not stream that replica at that epoch"})
		return
	}
	t0 := time.Now()
	ctx, release, skip := volReplicaApplyBegin(r.Context(), volApplyTarget{ReplicaID: rep.id, MountID: rep.id,
		SandboxID: vold.ReplicaOwner(rep.id), Epoch: rep.epoch})
	admit := time.Since(t0)
	defer release()
	if skip != "" {
		volSeqReply(w, http.StatusConflict, map[string]any{"code": skip, "error": "the replica takes no applies now"})
		return
	}
	resp, err := rep.app.Push(ctx, req)
	if resp.StagesMs != nil {
		resp.StagesMs["admit"] = float64(admit.Microseconds()) / 1000
	}
	if err != nil {
		log.Printf("[host-agent] vol-seq: push to %s (prev %d last %d, %d entries): %v", rep.id, req.Prev, req.Last, len(req.Entries), err)
		volSeqReply(w, http.StatusServiceUnavailable, map[string]any{"code": "apply_failed", "error": err.Error(), "cursor": resp.Cursor})
		return
	}
	if d := time.Since(t0); d > 50*time.Millisecond || resp.Gap {
		log.Printf("[perf] vol-seq push %s entries=%d applied=%d there=%d kept=%d gap=%v lag=%dms took=%s stages=%s",
			rep.id, len(req.Entries), resp.Applied, resp.There, resp.Kept, resp.Gap, resp.LagMs, d.Round(time.Millisecond), volSeqStagesLine(resp.StagesMs))
	}
	volSeqReply(w, http.StatusOK, resp)
}

// ---- the replica's filesystem, its temp files on record ----

// volSeqFS is the replica's host filesystem. Its temp files are kept on
// record with the replica's syncs' (volNoteStaged) while they exist, so one
// an agent killed mid-apply left behind is removed by the replica's next
// change-log batch or sync.
type volSeqFS struct {
	volseq.HostFS
	id string
}

// sweepTemps removes stream temp files an earlier agent left in the replica
// (it died between a write and its rename), once per replica per agent: a
// file named .pt-repl.seq*.tmp older than a minute. Commits, merges and
// syncs ignore those names meanwhile.
func (f volSeqFS) sweepTemps() {
	cut := time.Now().Add(-time.Minute)
	n := 0
	_ = filepath.WalkDir(f.Root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			return nil
		}
		name := d.Name()
		if !strings.HasPrefix(name, volseq.TempPrefix) || !strings.HasSuffix(name, volseq.TempSuffix) || !d.Type().IsRegular() {
			return nil
		}
		// By ctime: a temp file's mtime is the writer's, and may be old.
		if fi, err := d.Info(); err == nil {
			if st, ok := fi.Sys().(*syscall.Stat_t); ok && time.Unix(st.Ctim.Sec, st.Ctim.Nsec).Before(cut) && os.Remove(p) == nil {
				n++
			}
		}
		return nil
	})
	if n > 0 {
		log.Printf("[host-agent] vol-seq: %s: removed %d orphaned stream temp files", f.id, n)
	}
}

// ---- what the producer asks the host ----

type volSeqHooks struct{ r *volSeqRep }

func (h volSeqHooks) Skip(p string) bool {
	if volimg.IsTransient(p) || strings.HasPrefix(volimg.BaseOf(p), ".pt-repl.") || volLogNeverFast(p) {
		return true
	}
	_, side := volimg.SQLiteSidecar(p)
	return side
}

func (h volSeqHooks) Busy(st volseq.Stat) bool { return volSeqBusy(st) }

// Base, for a path the table has no record of: what the change log last
// put there, else the replica's committed version (a slightly older index
// is fine: a wrong base only ever leaves a change to the merge).
func (h volSeqHooks) Base(p string) (string, bool, bool) {
	if rec, ok := volLogRecFor(h.r.id, p); ok {
		if rec.op == "del" {
			return "", false, true
		}
		return volimg.VidString(rec.vid), false, true
	}
	idx := h.r.index(context.Background())
	if idx == nil {
		return "", false, false
	}
	e, ok, err := idx.Lookup(context.Background(), p)
	if err != nil {
		return "", false, false
	}
	if !ok {
		return "", false, true
	}
	return volimg.VidString(e.Vid), e.Type == volimg.TypeDir, true
}

// index is the replica's committed index, reloaded at most every few
// seconds (in the background once one is loaded).
func (r *volSeqRep) index(ctx context.Context) *volimg.Index {
	r.idxMu.Lock()
	idx, at := r.idx, r.idxAt
	r.idxMu.Unlock()
	if idx != nil && time.Since(at) < 5*time.Second {
		return idx
	}
	load := func() *volimg.Index {
		c, gw := volClient(), volGW.Load()
		if c == nil || gw == nil {
			return nil
		}
		lctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		mi, err := c.Mount(lctx, r.id, 0)
		if err != nil {
			return nil
		}
		r.idxMu.Lock()
		same := r.idx != nil && r.idxRef == mi.BaseRef.CommitID
		r.idxMu.Unlock()
		if same {
			r.idxMu.Lock()
			r.idxAt = time.Now()
			idx := r.idx
			r.idxMu.Unlock()
			return idx
		}
		x, err := volimg.LoadIndex(lctx, gw.BlockStore(), mi.OrgID, mi.VolumeID, volimgRef(mi.BaseRef))
		if err != nil {
			return nil
		}
		r.idxMu.Lock()
		r.idx, r.idxRef, r.idxAt, r.org, r.base = x, mi.BaseRef.CommitID, time.Now(), mi.OrgID, mi.BaseRef
		r.idxMu.Unlock()
		return x
	}
	if idx != nil {
		r.idxMu.Lock()
		r.idxAt = time.Now() // one reload at a time
		r.idxMu.Unlock()
		go load()
		return idx
	}
	return load()
}

// ---- what the applier asks the host ----

type volSeqTarget struct{ r *volSeqRep }

var volSeqHolds atomic.Uint64

func (t volSeqTarget) Begin(ctx context.Context, paths []string) (func(), error) {
	c := volClient()
	if c == nil {
		return nil, errVolUnavailable
	}
	st := volseq.StagesOf(ctx)
	// No file gate: a change-log run or a sync holds the replica's for
	// seconds at a time (Development, P3), and a stream apply has nothing to
	// wait for there. Every write of each side is guarded (a rename lands
	// only over exactly the version it was decided against), the shared
	// synced files are only ever written under the gate (volSyncedNote), and
	// a sync in progress still learns which paths the stream wrote and
	// leaves them alone.
	release := func() {}
	volLogTouch(t.r.id, paths)
	// A stream holder (vold.StreamHolderPrefix): vold makes it wait only for
	// a commit in flight to switch epochs, not for its upload.
	holder := fmt.Sprintf("%s%d", vold.StreamHolderPrefix, volSeqHolds.Add(1))
	hctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	th := time.Now()
	err := c.HoldAs(hctx, t.r.id, t.r.gen, holder, volLogHoldLease)
	st.Add("hold", th)
	if err != nil {
		rctx, rcancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = c.HoldAs(rctx, t.r.id, t.r.gen, holder, 0)
		rcancel()
		release()
		return nil, fmt.Errorf("vol-seq: hold commits: %w", err)
	}
	return func() {
		tu := time.Now()
		rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = c.HoldAs(rctx, t.r.id, t.r.gen, holder, 0)
		cancel()
		release()
		st.Add("unhold", tu)
	}, nil
}

func volSeqAdoptEntries(recs []volseq.Record, logAt int64) []vold.AdoptEntry {
	out := make([]vold.AdoptEntry, 0, len(recs))
	for _, r := range recs {
		out = append(out, vold.AdoptEntry{Path: r.Path, Vid: r.Vid, Size: r.Size, MtimeMs: r.MtimeMs, Ino: r.Ino,
			Dir: r.Dir, Pending: r.Pending, Gone: r.Gone, LogAt: logAt})
	}
	return out
}

func (t volSeqTarget) Adopt(ctx context.Context, recs []volseq.Record) error {
	c := volClient()
	if c == nil {
		return errVolUnavailable
	}
	return c.Adopt(ctx, t.r.id, t.r.gen, volSeqAdoptEntries(recs, time.Now().UnixMilli()))
}

// Placed: the copies in place go to where the replica's syncs and
// change-log runs look for the host's own copies (its log records now, its
// synced files at the next take of its gate), and to vold in the background:
// a placement report only decides whether a copy the guest later removes is
// carried as a removal, and vold's records can take seconds to save under
// write load (each one rewrites the mount's record files).
func (t volSeqTarget) Placed(ctx context.Context, recs []volseq.Record) {
	var files []volseq.Record
	notes := map[string]volLogRec{}
	now := time.Now()
	for _, r := range recs {
		vid, err := volimg.ParseULID(r.Vid)
		switch {
		case r.Gone:
			volSyncedNote(t.r.id, r.Path, volSyncedFile{}, true)
			if err == nil && !r.Dir {
				notes[r.Path] = volLogRec{op: "del", vid: vid, at: now}
			}
		case !r.Dir && err == nil:
			volSyncedNote(t.r.id, r.Path, volSyncedFile{vid: vid, raw: volseq.StatLine(r.At)}, false)
			notes[r.Path] = volLogRec{op: "put", vid: vid, at: now}
		}
		if !r.Gone && !r.Dir && !r.Pending {
			files = append(files, r)
		}
	}
	volLogNoteRecs(t.r.id, notes)
	if len(files) > 0 {
		t.r.placeLater(volSeqAdoptEntries(files, time.Now().UnixMilli()))
	}
}

// placeLater reports placed copies to vold in order, off the stream's path.
func (r *volSeqRep) placeLater(entries []vold.AdoptEntry) {
	r.placeMu.Lock()
	r.placeQ = append(r.placeQ, entries...)
	run := !r.placing
	r.placing = true
	r.placeMu.Unlock()
	if !run {
		return
	}
	go func() {
		for {
			r.placeMu.Lock()
			q := r.placeQ
			r.placeQ = nil
			if len(q) == 0 {
				r.placing = false
				r.placeMu.Unlock()
				return
			}
			r.placeMu.Unlock()
			if c := volClient(); c != nil {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				volPlaced(ctx, c, r.id, r.gen, q)
				cancel()
			}
		}
	}()
}

// Base, for a path the table has no record of: a sync's or a run's copy
// still exactly as written, the log's removal, or the committed version
// the replica still has untouched (vol_logapply.go volLogCurOf), and a
// folder the committed index has too.
//
// Not the replica's synced files: they are the gate holder's, and the stream
// takes no gate. The host's other writers' copies are in the stream's table
// already (volSeqHostPut, volSeqHostGone). A path with nothing there and no
// record is nothing (a guest removal would be on record), so the index, a
// read that can go to S3, is only asked about a path that has something.
func (t volSeqTarget) Base(p string, st volseq.Stat) (string, bool) {
	if !st.Exists {
		if rec, ok := volLogRecFor(t.r.id, p); ok && rec.op == "put" {
			return "", false // the log put something here that is gone: not ours to vouch for
		}
		return "", true
	}
	idx := t.r.index(context.Background())
	if idx == nil {
		return "", false
	}
	e, ok, err := idx.Lookup(context.Background(), p)
	if err != nil || !ok {
		return "", false
	}
	if st.IsDir() {
		if e.Type == volimg.TypeDir {
			return volimg.VidString(e.Vid), true
		}
		return "", false
	}
	l := volLocal{exists: true, size: st.Size, ino: st.Ino, mtimeNs: st.MtimeNs, mtimeMs: st.MtimeNs / 1e6, raw: volseq.StatLine(st)}
	if e.Type == volimg.TypeFile && l.matches(e) {
		return volimg.VidString(e.Vid), true
	}
	return "", false
}

func (t volSeqTarget) Changed(paths []string) { volShareInvalidate(t.r.root, paths) }

// volSeqHostPut: another writer of this host (a sync, a change-log run) put
// vid at path, its copy's stat line raw: the stream's table follows, so the
// stream knows the copy without reading the synced files (the gate's).
func volSeqHostPut(mountID, path string, vid [16]byte, raw string) {
	r := volSeq.streaming(mountID)
	if r == nil {
		return
	}
	l := volParseLocal(raw)
	if !l.exists || l.isDir || l.mtimeNs == 0 {
		r.ver.Forget(path)
		return
	}
	r.ver.Set(path, volseq.Version{Vid: volimg.VidString(vid), At: volseq.Stat{Exists: true, Type: 0o100000, Size: l.size, Ino: l.ino, MtimeNs: l.mtimeNs}})
}

// volSeqHostNoted: the change log put vid at path. A record of the stream's
// for that vid (the copy volSeqHostPut saw placed) stays; any other is not
// current any more (a move's, a folder op's).
func volSeqHostNoted(mountID, path string, vid [16]byte) {
	r := volSeq.streaming(mountID)
	if r == nil {
		return
	}
	if v, ok := r.ver.Get(path); ok && !v.Gone && v.Vid == volimg.VidString(vid) {
		return
	}
	r.ver.Forget(path)
}

// volSeqHostRelabeled: the change log recorded the copy at path, which it
// found to be the stream version streamVid, as vid (a commit row the log
// linked to that stream row) without touching it. The stream's table keeps
// the copy under both names: the writer's next stream change at path is
// based on streamVid. Forgetting it would leave every later stream change
// there to the merge while the path keeps changing (no record, so no base).
func volSeqHostRelabeled(mountID, path string, vid [16]byte, streamVid string) {
	if r := volSeq.streaming(mountID); r != nil {
		r.ver.Relabel(path, volimg.VidString(vid), streamVid)
	}
}

// volSeqHostGone: another writer of this host removed vid at path.
func volSeqHostGone(mountID, path string, vid [16]byte) {
	if r := volSeq.streaming(mountID); r != nil {
		r.ver.Set(path, volseq.Version{Gone: true, Vid: volimg.VidString(vid)})
	}
}

// The stream's notes for a replica's synced files. The map is the file
// gate holder's (every sync and change-log run reads and writes it under
// the gate), and the stream takes no gate: its notes wait here and go in
// whenever anyone takes the gate (volFileGateT.lock), before that one reads
// the map. Until then a sync takes a stream copy for the guest's and leaves
// it alone, which is the safe way round.
var (
	volSyncedPendMu sync.Mutex
	volSyncedPend   = map[string]map[string]volSyncedPending{}
)

type volSyncedPending struct {
	f    volSyncedFile
	gone bool
}

func volSyncedNote(mountID, path string, f volSyncedFile, gone bool) {
	volSyncedPendMu.Lock()
	defer volSyncedPendMu.Unlock()
	m := volSyncedPend[mountID]
	if m == nil {
		m = map[string]volSyncedPending{}
		volSyncedPend[mountID] = m
	}
	m[path] = volSyncedPending{f: f, gone: gone}
}

// volSyncedTake moves the stream's notes into the mount's synced files.
// Called holding the mount's file gate.
func volSyncedTake(mountID string) {
	volSyncedPendMu.Lock()
	m := volSyncedPend[mountID]
	delete(volSyncedPend, mountID)
	volSyncedPendMu.Unlock()
	if len(m) == 0 {
		return
	}
	synced, _ := volSynced.LoadOrStore(mountID, map[string]volSyncedFile{})
	done := synced.(map[string]volSyncedFile)
	for p, n := range m {
		if n.gone {
			delete(done, p)
		} else {
			done[p] = n.f
		}
	}
}

// volSeqStop ends a replica's stream (it closes).
func volSeqStop(replicaID string) {
	if r := volSeq.streaming(replicaID); r != nil {
		volSeq.stop(r, true)
	}
}

var _ = errors.New

// volSeqStagesLine is a push's stages for its [perf] line: "stage=ms ...".
func volSeqStagesLine(ms map[string]float64) string {
	keys := make([]string, 0, len(ms))
	for k := range ms {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s=%.1f", k, ms[k]))
	}
	return strings.Join(parts, ",")
}
