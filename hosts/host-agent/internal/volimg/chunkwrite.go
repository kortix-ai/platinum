package volimg

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// The format 2 commit writer: plans the changed blocks (chunkplan.go), asks
// the chunk catalog which chunks the org already stores, packs and uploads
// the rest, and stores each block's recipe.
//
// Catalog first: one claim per batch of new chunks, instead of a HEAD per
// chunk. The catalog answers each chunk with where it is stored (the writer
// claims that pack, as a block is claimed on dedup), that this upload is to
// store it, or that another upload is storing it right now. Ten sessions
// that commit the same files at the same moment share them this way: each
// stores the chunks it was first to claim and waits, a bounded time, for
// the others'. The catalog is only ever a hint. A pack it names that is gone
// is reported and the chunk stored again; a catalog that cannot be reached
// costs dedup, not the commit.

// Catalog states of a chunk.
const (
	CatalogStored  = "stored"
	CatalogMine    = "mine"
	CatalogPending = "pending"
)

// CatalogChunk is one chunk a writer asks the catalog about.
type CatalogChunk struct {
	Sha SHA
	Raw uint32
}

// CatalogEntry is the catalog's answer for one chunk. Ref is set when the
// chunk is stored.
type CatalogEntry struct {
	Sha   SHA
	State string
	Ref   ChunkRef
}

// ChunkCatalog is the control plane's per-org chunk catalog.
type ChunkCatalog interface {
	// Claim answers each chunk; rows naming a pack in gone are dropped
	// first (the writer found it missing). Chunks the answer leaves out
	// are the writer's to store.
	Claim(ctx context.Context, org, volumeID, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error)
	// Stored records where an upload stored chunks.
	Stored(ctx context.Context, org, volumeID, upload string, refs []ChunkRef) error
}

// ChunkWriteStore is the store a format 2 commit writes to.
type ChunkWriteStore interface {
	ChunkStore
	Put(ctx context.Context, org string, raw []byte) (string, bool, error)
}

// ChunkedWrite is one commit's format 2 write.
type ChunkedWrite struct {
	Org, VolumeID string
	// Upload names this write to the catalog (the commit id): a retry
	// of the same commit owns the same chunks.
	Upload  string
	Store   ChunkWriteStore
	Catalog ChunkCatalog // nil: dedup only within the commit and the base
	Plan    ChunkPlanIn  // Plan.New is the writer's
	// Shas are the planned blocks' shas, the keys their recipes go under.
	Shas map[int64]SHA
	// Parallel bounds the write's pack PUTs, its store requests and its
	// catalog reports. Unset, they follow the store's share of its request
	// budget (see packWidth and putWidth), host-wide across every writer.
	Parallel int
	// PendingWait bounds the wait for chunks another upload is storing
	// (default 30 s); past it the writer stores them itself.
	PendingWait time.Duration
	Logf        func(format string, a ...any)
	// Known looks up a chunk an earlier try of this commit stored
	// (ChunkedResult.Stored), so a retry does not store it again. Its pack
	// is claimed before the chunk is reused, as a catalog answer's is.
	Known func(SHA) (ChunkRef, bool)
	// OnStored, when set, is handed each pack's chunks once its PUT has
	// returned, from the upload that stored it (concurrently with the
	// others): the caller keeps them for the next try itself, and
	// ChunkedResult.Stored stays empty. An error fails the attempt before
	// recipes/publication, but the successfully stored pack is still reported.
	OnStored func([]ChunkRef) error
	// Prefetch are packs Known names, in the order to claim them: claimed
	// prefetchWidth at a time beside the planner, so a retry in a new
	// process (whose store has claimed none of them yet) does not claim
	// them one by one on the planner's path.
	Prefetch []SHA
	// Reported, when set, takes over the wait for the write's catalog
	// reports still in flight when its recipes are stored: the write
	// returns then, handing Reported the func that waits for them, and the
	// caller runs that before it is done (vold: beside the head CAS, which
	// nothing in a report has to precede). The func returns the catalog
	// errors of those reports (ChunkedResult.CatalogErrors counts only what
	// ended before the write returned). Those reports keep ctx's values but
	// not its cancellation, for at most catalogBudget; once ctx is done the
	// wait gives them reportGrace more and then abandons them (a report is
	// a hint: dropping one costs dedup, never data). Unset, the write waits
	// for them itself before it returns.
	Reported func(wait func() (catalogErrors int))
	// Keep: the recipes are checked and returned (ChunkedResult.Kept), not
	// stored. A write ahead of its commit (a seed) stores its chunks and
	// reports them, and no block names them until a commit stores these
	// recipes after claiming their packs (StorePrepared). A block whose
	// recipe fails its check is left out.
	Keep bool
}

// ChunkedResult describes one format 2 write.
type ChunkedResult struct {
	Plan          ChunkPlanStats
	Recipes       int
	RawBlocks     int // blocks stored whole after a plan failed its check
	Packs         int
	NewChunks     int // stored by this write
	DedupChunks   int // found stored (catalog) or inherited
	WaitedChunks  int // another upload stored them while this one waited
	NewBytes      int64
	UploadedBytes int64 // packs, recipes and any whole blocks
	CatalogErrors int
	PlanDur       time.Duration
	WaitDur       time.Duration
	// Where PlanDur went: the planner held up handing batches to the
	// flusher (its queue full, or the host's flush memory spent), and
	// waiting at the end for the batches still queued to resolve. The rest
	// is the planner's own reading and cutting.
	PlanBlocked, PlanDrain time.Duration
	// Wall time after the plan, in order: TailFlush takes in the inherited
	// refs, resolves the last batch and seals the last pack; PackDrain waits
	// for the pack uploads still running (compressing, queued or being PUT);
	// WaitDur follows, and includes packing and uploading again the chunks
	// another upload never stored, which PackDrain leaves out; RecipeDur
	// builds, checks and stores the recipes.
	TailFlush, PackDrain, RecipeDur time.Duration
	// Where the store requests of each kind spent their time.
	PackPuts, RecipePuts PutTimes
	// Wall time with a catalog call in flight, per lane (claims on the
	// planner's path, registrations beside it, polls for pending chunks),
	// and the summed time of the Stored reports.
	CatalogClaims, CatalogReg, CatalogPolls, CatalogReports time.Duration

	TotalDur time.Duration
	// Stored are the chunks this write stored, set even when it fails: the
	// next try of the commit passes them back as Known. Empty with OnStored.
	Stored []ChunkRef
	// Kept (ChunkedWrite.Keep): the checked recipes, by block.
	Kept map[int64]*Recipe
}

// PutTimes sums the store requests of one kind. Requests overlap, so the Gate
// and Store sums can each exceed wall time and are not phases to add up.
type PutTimes struct {
	Calls int64         // requests handed to the store
	Gate  time.Duration // waiting on the writers' host-wide gates
	Store time.Duration // in the store's call: encoding, slot waits, retries and hedges included
	Slot  time.Duration // the part of Store waiting on the store's request slots
}

// putClock is PutTimes while the requests run, in nanoseconds.
type putClock struct{ calls, gate, store, slot atomic.Int64 }

func (c *putClock) times() PutTimes {
	return PutTimes{Calls: c.calls.Load(), Gate: time.Duration(c.gate.Load()),
		Store: time.Duration(c.store.Load()), Slot: time.Duration(c.slot.Load())}
}

type putClockKey struct{}

// noteSlotWait charges a wait for a store slot to the request's clock, if
// its context carries one.
func noteSlotWait(ctx context.Context, d time.Duration) {
	if c, ok := ctx.Value(putClockKey{}).(*putClock); ok {
		c.slot.Add(int64(d))
	}
}

const (
	chunkBatchBytes = 32 << 20
	// catalogClaimMax: chunks per claim. The catalog reads about one cold
	// index page per chunk, so a claim of 4096 (a 32 MiB batch of small
	// files cuts ~2800) ran past the client's timeout on a busy database
	// (2026-10-28) and lost the whole batch's answers; 256 answer within it.
	catalogClaimMax  = 256
	pendingPollEvery = 300 * time.Millisecond
	// claimFailMax: catalog calls (claims, or Stored reports) that fail in a
	// row before a write stops making them. A catalog that times out costs
	// each call its full timeout, a claim on the planner's path and a report
	// in an upload slot, and a commit of many batches or packs would spend
	// its deadline waiting on it. Known carries stored chunks to the retry.
	claimFailMax = 2
	// prefetchWidth: pack claims a write's prefetch keeps in flight.
	prefetchWidth = 16
	// flushAhead: batches the planner may have handed to the flusher and
	// not yet resolved, besides the one being resolved.
	flushAhead = 1
	// pendingMax: chunks one write keeps waiting on another upload; past
	// it a chunk named pending is stored by this write instead, which costs
	// dedup, never data.
	pendingMax = 1 << 18
)

// The writers' widths, host-wide: every format 2 write on the host shares
// them, so two large commits at once (a mass stop, a drain) take no more of
// the store than one. All their store requests together take half the
// store's share, at most 32, which leaves a quarter of its slots free for
// other mounts' hedges (fairSem.tryAcquireSpare) and queues none of the
// other lanes behind them. A recipe PUT is a few KiB, latency: the bucket's
// small PUT rate rises to c=24-32 and only its latency rises past. A pack
// PUT of 8 MiB is bandwidth: the host's uplink fills at about 16 of them
// (fr-par, 2026-10-29: 363-385 MB/s at 8 and 16, a stall at 24), so packs
// take at most 16 of those. Both drop to 8 while snapshot uploads have
// lowered the share. Reports are the catalog's, per write: as wide as
// main's in-slot reports were, so the database sees the same load.
const (
	packWidthMax = 16
	putWidthMax  = 32
	reportWidth  = 8
	// packsAheadMax bounds one write's packs sealed and not yet stored:
	// those compressing, waiting on a PUT slot or being PUT.
	packsAheadMax = 24
)

// writeMem bounds, host-wide, the bytes format 2 writers hold outside their
// planners: packs from the moment they are sealed until their PUT returns
// (raw and compressed while compressing, then the body), and each recipe's
// check buffer. A mass stop of many committing mounts shares it instead of
// each holding its own packs ahead; 32 packs in flight still fill the
// uplink. Tests lower it.
var writeMem = newWeightGate()

var writeMemMax int64 = 512 << 20

// packPuts and writePuts are the host's format 2 pack PUTs and store
// requests in flight, at packWidth and putWidth. A host has one volume
// store, so its share sets them.
var packPuts, writePuts = newWeightGate(), newWeightGate()

// packCompress bounds, host-wide, the packs being compressed at once, so
// many writers do not take every core from the guests and the planners.
var packCompress = make(chan struct{}, max(1, min(runtime.GOMAXPROCS(0), packCompressMax)))

// packCompressMax bounds the packs compressing at once, on any host.
const packCompressMax = 8

// weightGate admits work while what is in flight, plus its weight, stays at
// or under the caller's limit, which may change at run time (it is read at
// every admit). Work over the limit on its own is admitted when nothing
// else is in flight, so it can never wait forever.
type weightGate struct {
	mu   sync.Mutex
	used int64
	wake chan struct{} // closed, and replaced, at every release
}

func newWeightGate() *weightGate { return &weightGate{wake: make(chan struct{})} }

// acquire takes n, waiting until it fits under limit; waited says whether
// it had to.
func (g *weightGate) acquire(ctx context.Context, n int64, limit func() int64) (waited bool, err error) {
	for {
		g.mu.Lock()
		if g.used == 0 || g.used+n <= limit() {
			g.used += n
			g.mu.Unlock()
			return waited, nil
		}
		ch := g.wake
		g.mu.Unlock()
		waited = true
		select {
		case <-ch:
		case <-ctx.Done():
			return waited, ctx.Err()
		}
	}
}

func (g *weightGate) release(n int64) {
	if n == 0 {
		return
	}
	g.mu.Lock()
	g.used -= n
	close(g.wake)
	g.wake = make(chan struct{})
	g.mu.Unlock()
}

// catalogBudget bounds the time one write spends waiting on the catalog,
// claims and reports apart. A catalog that answers slowly but within its
// timeout never trips claimFailMax, and a large commit asks it once per
// batch on the planner's path: main2's 34 GB backlog (2026-10-28) spent
// ~10 s a batch on it, ~1000 batches, and no try finished. Past the budget
// the write stores what is left without asking; the catalog is a hint.
var catalogBudget = 60 * time.Second

// flushMem bounds, host-wide, the raw bytes of batches handed to a flusher
// and not yet resolved: the one queued and the one being resolved, per write.
// (The batch the planner is building is the planner's, as before.) It is not
// writeMem: a flusher holding a batch while it waits on writeMem for its
// packs, with every other flusher doing the same, would never be woken. A
// batch is released when it is resolved, whatever packs it made; the packs
// are charged to writeMem from then on.
var flushMem = newWeightGate()

var flushMemMax int64 = 256 << 20

// pollBudget bounds the time one write spends polling the catalog for
// chunks another upload is storing, while it plans. A poll is a hint that
// never takes the planner's claims' budget or breakers.
var pollBudget = 10 * time.Second

// reportGrace is how long a caller's wait for a write's last catalog
// reports (ChunkedWrite.Reported) still waits once the write's context is
// done, before it abandons them. (A variable for tests.)
var reportGrace = 2 * time.Second

// The claim gate. Fresh data finds almost nothing in the catalog (a 50 GB
// rig commit, 2026-10-29: 1,258,563 new chunks, 34 found), yet a write
// claimed every batch, on the planner's path, until catalogBudget ran out.
// So a write judges each claimGateWindow chunks it asks about: if fewer
// than one in claimGateDiv was stored or pending, it claims only a sample
// from then on, one claim of at most catalogClaimMax chunks after
// claimGapMin batches, then after twice as many, up to claimGapMax. Any
// sample that finds a chunk resumes claiming every batch. A chunk not
// asked about is the writer's to store, as when the catalog is down: it
// costs dedup, never data. Known lookups, Stored reports and the claims
// of resolvePending are never gated.
//
// While sampling, the chunks a batch does not ask about are still claimed,
// off the planner's path (register): a claim is what makes the chunk
// pending to another upload committing the same data at the same moment,
// which then waits for this write's packs instead of storing a copy, and
// what tells this write a run of chunks the catalog holds has started (any
// found resumes claiming every batch). Their answers are not used for this
// write's chunks, which are packed already; a catalog too slow to keep up
// has the registrations it cannot take dropped, at most registerQueue
// batches waiting, so the planner never waits on it.
const (
	claimGateWindow = 4096
	claimGateDiv    = 64 // ~1.6%
	claimGapMin     = 16
	claimGapMax     = 32 // 1 GiB of batches between samples
	// claimEmptyMax: claims of chunks answered with nothing, in a row,
	// before a write takes this upload's catalog budget for spent.
	claimEmptyMax = 2
)

// registerQueue: batches of chunks waiting to be registered; 0 registers
// none (tests of the sampled claims alone).
var registerQueue = 4

type chunkWriter struct {
	w   *ChunkedWrite
	ctx context.Context
	res ChunkedResult

	// mu guards refs, gone, claimed and stored: the uploads write refs
	// and stored while the planner runs.
	mu      sync.Mutex
	refs    chunkRefs // plan chunk -> where it is stored
	pending []pendingChunk
	// lastPoll and expired belong to pending's owner: when it last asked
	// the catalog about it, and how many chunks it gave up waiting for.
	lastPoll time.Time
	expired  int
	gone     map[SHA]bool
	claimed  map[SHA]*packClaim // packs claimed (or being claimed) for this write
	stored   []ChunkRef
	plan     *ChunkPlan
	// The write's claims, in three lanes with a breaker and a budget each
	// (see claimLane): the planner's batches (plan), the registrar's (reg),
	// and the polls of pending chunks while planning (poll). They share
	// the lanes' width, the write's claims in flight, and the host's claimSlots.
	// A lane whose catalog answered nothing to claimEmptyMax claims of
	// chunks in a row is dead (as it does once this upload has spent its
	// budget there): the write asks it nothing more. The budget is held by
	// each control-plane process, so one answering nothing while another
	// would still answer (a blue-green deploy serves from both) costs this
	// write the dedup of what is left, never data.
	lanesOnce sync.Once
	claimLns  *claimLanes
	// panicked: the first panic of a goroutine the write started.
	panicked atomic.Pointer[panicValue]
	// The claim gate (the planner's or the flusher's goroutine only).
	// claimAsked and claimHits: chunks batches asked about, and found stored
	// or pending, in this window. claimGap > 0: sampling, one claim after
	// claimGap batches (claimSkipped so far).
	claimAsked, claimHits  int
	claimGap, claimSkipped int
	// flusherOn: the flusher owns what flushChunks touches.
	flusherOn atomic.Bool
	// The registrar (register): regCh is nil until the write first samples.
	// regHit: a registered chunk was stored or pending.
	regCh   chan []CatalogChunk
	regDone chan struct{}
	regHit  atomic.Bool

	batch      []batchChunk
	batchBytes int
	flushCh    chan flushItem // nil: handOff resolves in place
	pb         *PackBuilder
	pbIdx      map[SHA][]int

	uploads sync.WaitGroup
	// packsAhead: this write's packs sealed and not yet stored.
	packsAhead chan struct{}
	// memWaited: the write has waited on writeMem (logged once).
	memWaited atomic.Bool
	upErr     atomic.Pointer[error]

	// reports: packs stored and not yet reported to the catalog, served
	// by reportWidth reporters off the upload slots.
	repMu     sync.Mutex
	repCond   *sync.Cond
	repQ      [][]ChunkRef
	repClosed bool
	reporters sync.WaitGroup
	// repCtx is what reports run under: the write's own context, or (a
	// write whose caller waits for them, ChunkedWrite.Reported) one the
	// write's return does not cancel. joinOnce ends the write's part.
	repCtx   context.Context
	joinOnce sync.Once
	catErrs  atomic.Int64
	// catErrsReturned: catErrs as the write returned (CatalogErrors); the
	// caller's wait answers the rest.
	catErrsReturned atomic.Int64
	// storedFails: Stored reports failed in a row, across uploads.
	storedFails atomic.Int64
	// storedSpent: nanoseconds spent in Stored reports, across uploads.
	storedSpent atomic.Int64
	// planBlocked: nanoseconds the planner waited to hand a batch off.
	planBlocked atomic.Int64
	// uploadedBytes: pack bytes, counted as the uploads seal them.
	uploadedBytes atomic.Int64
	// packClock and recipeClock time the store requests of each kind.
	packClock, recipeClock putClock
}

// chunkRefs is where each plan chunk is stored, by plan index, in pages: a
// plan of millions of chunks neither pays a map entry for each (~210 bytes,
// against the 89 here) nor regrows one array of all of them.
type chunkRefs struct{ pages []*chunkRefsPage }

const chunkRefsPageLen = 1024

type chunkRefsPage struct {
	ref [chunkRefsPageLen]ChunkRef
	ok  [chunkRefsPageLen]bool
}

func (t *chunkRefs) set(i int, r ChunkRef) {
	p := i / chunkRefsPageLen
	for len(t.pages) <= p {
		t.pages = append(t.pages, nil)
	}
	if t.pages[p] == nil {
		t.pages[p] = new(chunkRefsPage)
	}
	t.pages[p].ref[i%chunkRefsPageLen], t.pages[p].ok[i%chunkRefsPageLen] = r, true
}

func (t *chunkRefs) get(i int) (ChunkRef, bool) {
	p := i / chunkRefsPageLen
	if i < 0 || p >= len(t.pages) || t.pages[p] == nil {
		return ChunkRef{}, false
	}
	return t.pages[p].ref[i%chunkRefsPageLen], t.pages[p].ok[i%chunkRefsPageLen]
}

// pendingChunk is a chunk the catalog said another upload is storing, and
// when it said so.
type pendingChunk struct {
	idx   int
	sha   SHA
	raw   uint32
	since time.Time
	// polled: a poll while planning saw it pending, so it has been watched
	// since `since`. A chunk no poll reached gets its PendingWait from the
	// final poll, as the wait ran after the plan before the polls overlapped
	// it. unusable: a poll was told it is stored but could not use that
	// (not raw, not a valid ref, or its pack is gone); the final poll stores
	// it again, so the polls while planning skip it.
	polled, unusable bool
}

type batchChunk struct {
	idx int
	sha SHA
	raw []byte
}

// WriteChunked stores one commit's changed blocks in format 2.
func WriteChunked(ctx context.Context, w ChunkedWrite) (ChunkedResult, error) {
	t0 := time.Now()
	if w.PendingWait <= 0 {
		w.PendingWait = 30 * time.Second
	}
	if w.Logf == nil {
		w.Logf = func(string, ...any) {}
	}
	// What the plan and its refs will hold is charged to the commit's hold
	// before anything is read. Most of it was charged ahead (the commit's
	// dirty blocks before it composed them, its files as its index build
	// handed them over), so only a plan larger than that can still be
	// refused here (ErrWalkBusy, retried).
	charged := plannedChunks(w.Plan) * plannedChunkBytes
	if err := chargePlan(ctx, charged); err != nil {
		return ChunkedResult{}, err
	}
	// Prefetch can retain claims for packs from earlier tries that do not
	// appear in the current plan. Charge their map, channel and entry
	// overhead independently of the plan before starting any workers.
	prefetchClaims := int64(len(w.Prefetch)) * prefetchClaimBytes
	if err := ChargeHeld(ctx, prefetchClaims); err != nil {
		ReleaseHeld(ctx, prefetchClaims)
		if ctx.Err() != nil {
			return ChunkedResult{}, ctx.Err()
		}
		// Prefetch is only a hint. The planner can claim needed packs itself.
		w.Prefetch = nil
	} else {
		defer ReleaseHeld(ctx, prefetchClaims)
	}
	ctx, cancel := context.WithCancel(ctx)
	cw := &chunkWriter{w: &w, ctx: ctx, gone: map[SHA]bool{}, claimed: map[SHA]*packClaim{},
		pbIdx: map[SHA][]int{}, packsAhead: make(chan struct{}, packsAheadMax)}
	cw.pb = NewPackBuilder()
	cw.repCond = sync.NewCond(&cw.repMu)
	cw.repCtx = ctx
	repCancel := func() {}
	if w.Reported != nil {
		cw.repCtx, repCancel = context.WithTimeout(context.WithoutCancel(ctx), catalogBudget)
	}
	// The reporters are joined here, or their wait is handed to the caller.
	joinReports := func() {
		cw.joinOnce.Do(func() {
			if w.Reported == nil {
				cw.reporters.Wait()
				repCancel()
				return
			}
			w.Reported(func() int {
				done := make(chan struct{})
				go func() { cw.reporters.Wait(); close(done) }()
				select {
				case <-done:
				case <-ctx.Done():
					// The commit was called off (an unmount, a delete, a
					// shutdown): its teardown does not wait out the budget.
					select {
					case <-done:
					case <-time.After(reportGrace):
					}
				}
				repCancel()
				return int(cw.catErrs.Load() - cw.catErrsReturned.Load())
			})
		})
	}
	if w.Catalog != nil {
		n := reportWidth
		if w.Parallel > 0 {
			n = w.Parallel
		}
		for range n {
			cw.reporters.Add(1)
			go cw.reporter()
		}
	}
	// Even a panic must join every worker before the caller can unload its
	// journal and release its hold. Cancelling first unblocks outstanding
	// store requests; a late successful PUT still finishes OnStored here.
	defer func() {
		cancel()
		cw.stopRegister()
		cw.uploads.Wait()
		cw.closeReports()
		joinReports()
	}()
	err := cw.write(t0)
	if h := holdOf(ctx); h != nil && cw.plan != nil {
		// The plan's own count, for the rest of the commit.
		if d := int64(len(cw.plan.Chunks))*plannedChunkBytes + extraSpanBytes(cw.plan) - charged; d > 0 {
			KeepHeld(ctx, d)
		} else {
			h.root().release(-d)
		}
	}
	cw.stopRegister()
	cw.uploads.Wait()
	cw.closeReports()
	joinReports()
	cw.res.Stored = cw.stored
	cw.catErrsReturned.Store(cw.catErrs.Load())
	cw.res.CatalogErrors = int(cw.catErrsReturned.Load())
	l := cw.lanes()
	cw.res.CatalogClaims, cw.res.CatalogReg, cw.res.CatalogPolls = l.plan.spentNow(), l.reg.spentNow(), l.poll.spentNow()
	cw.res.CatalogReports = time.Duration(cw.storedSpent.Load())
	cw.res.PackPuts, cw.res.RecipePuts = cw.packClock.times(), cw.recipeClock.times()
	return cw.res, err
}

// extraSpanBytes is what the spans of a plan hold beyond the one a chunk
// (plannedChunkBytes counts it): a git pack cut with its distances out has
// two more for each (packentry.go).
func extraSpanBytes(p *ChunkPlan) int64 {
	var n int
	for _, b := range p.Blocks {
		n += len(b.Spans)
	}
	return int64(max(n-len(p.Chunks), 0)) * planSpanBytes
}

// plannedChunkBytes is what one planned chunk holds until the write ends:
// its plan entry, its ref, its stored ref and the caller's copy of that
// (measured at about 0.6 KB a chunk over millions of small files).
const plannedChunkBytes = 640

// Allow for both claimed and missing-pack maps, their growth, and the
// per-pack claim object and channel on 64-bit hosts. This is separate from
// the per-chunk plan budget and intentionally also charges duplicate hints.
const prefetchClaimBytes = 512

// chunksPerBlock is about how many chunks a block of large files' data is
// cut into.
var chunksPerBlock = int64(BlockSize / FileCDC.Avg)

// plannedChunks is about how many chunks a plan of in lays out: a small
// file is one chunk, and a block of large files' data chunksPerBlock. A
// commit mixes both, so the two are added: a block a small file sits in is
// counted twice, which errs on the side of holding more.
func plannedChunks(in ChunkPlanIn) int64 {
	return int64(len(in.Files)) + int64(len(in.Blocks))*chunksPerBlock
}

// storeShare is the store's share of its request budget right now (a
// store without one has its full budget).
func (cw *chunkWriter) storeShare() (int, bool) {
	if s, ok := cw.w.Store.(interface{ Share() int }); ok {
		return s.Share(), true
	}
	return 0, false
}

// packWidth is how many pack PUTs the host's writers keep in flight. It
// is read at every PUT, so a lowered share (a snapshot upload running)
// narrows the packs that start after it.
func (cw *chunkWriter) packWidth() int64 { return int64(cw.width(packWidthMax)) }

// putWidth is how many store requests, packs and recipes and whole blocks,
// the host's writers keep in flight; it is read at every request.
func (cw *chunkWriter) putWidth() int64 { return int64(cw.width(putWidthMax)) }

func (cw *chunkWriter) width(most int) int {
	if cw.w.Parallel > 0 {
		return cw.w.Parallel
	}
	if n, ok := cw.storeShare(); ok {
		return min(max(n/2, 1), most)
	}
	return most
}

// put runs one store request of the write under writePuts, timed on c. fn is
// handed the context that carries c to the store.
func (cw *chunkWriter) put(ctx context.Context, c *putClock, fn func(context.Context) error) error {
	t0 := time.Now()
	_, err := writePuts.acquire(ctx, 1, cw.putWidth)
	c.gate.Add(int64(time.Since(t0)))
	if err != nil {
		return err
	}
	defer writePuts.release(1)
	c.calls.Add(1)
	t1 := time.Now()
	defer func() { c.store.Add(int64(time.Since(t1))) }()
	return fn(context.WithValue(ctx, putClockKey{}, c))
}

// memWait takes n bytes of writeMem, logging the first time a write waits.
func (cw *chunkWriter) memWait(n int64) error {
	waited, err := writeMem.acquire(cw.ctx, n, func() int64 { return writeMemMax })
	if waited && cw.memWaited.CompareAndSwap(false, true) {
		cw.w.Logf("waited on the host's write memory (%d MiB, shared by every committing mount)", writeMemMax>>20)
	}
	return err
}

func (cw *chunkWriter) write(t0 time.Time) (err error) {
	in := cw.w.Plan
	in.New = func(idx int, sha SHA, raw []byte) error {
		cw.batch = append(cw.batch, batchChunk{idx: idx, sha: sha, raw: append([]byte(nil), raw...)})
		cw.batchBytes += len(raw)
		if cw.batchBytes >= chunkBatchBytes {
			return cw.handOff()
		}
		return cw.upErrNow()
	}
	// The plan stops with the write, and each segment it lays out is
	// progress: a retry whose chunks are all Known stores nothing while it
	// plans, and is still at work.
	in.Ctx = cw.ctx
	in.Progress = func() { Progressed(cw.ctx) }
	stopPrefetch := cw.prefetch()
	defer stopPrefetch()
	stopFlusher := cw.startFlusher()
	defer stopFlusher()
	// A registrar's panic is the write's, on whatever path it returns; a
	// write that fails does not wait for what it still has queued.
	defer func() {
		if err != nil {
			cw.upFail(err)
		}
		cw.stopRegister()
	}()
	plan, err := PlanChunks(in)
	if err != nil {
		// The write is failing: the flusher skips the batch it has queued
		// instead of resolving it (claims, packs, a PUT) first.
		cw.upFail(err)
	}
	// The batches handed off are resolved before the plan is final: the
	// planning that remains was waiting on them.
	tDrain := time.Now()
	stopFlusher()
	cw.res.PlanDrain = time.Since(tDrain)
	tFlush := time.Now()
	cw.res.PlanDur = tFlush.Sub(t0)
	cw.res.PlanBlocked = time.Duration(cw.planBlocked.Load())
	if err != nil {
		return err
	}
	if err := cw.upErrNow(); err != nil {
		return err
	}
	cw.plan = plan
	cw.res.Plan = plan.Stats
	// Packs sealed while planning are still uploading, and each sets the
	// refs of its chunks when it is stored: refs only ever under mu.
	cw.mu.Lock()
	for i, c := range plan.Chunks {
		if c.Inherited {
			cw.refs.set(i, c.Ref)
			cw.res.DedupChunks++
		}
	}
	cw.mu.Unlock()
	if err := cw.flushBatch(); err != nil {
		return err
	}
	cw.stopRegister()
	cw.finishPack()
	tPacks := time.Now()
	cw.res.TailFlush = tPacks.Sub(tFlush)
	cw.uploads.Wait()
	cw.res.PackDrain = time.Since(tPacks)
	if err := cw.upErrNow(); err != nil {
		return err
	}
	tw := time.Now()
	if err := cw.resolvePending(); err != nil {
		return err
	}
	cw.res.WaitDur = time.Since(tw)
	tRecipes := time.Now()
	err = cw.writeRecipes()
	cw.res.RecipeDur = time.Since(tRecipes)
	if err != nil {
		return err
	}
	cw.res.TotalDur = time.Since(t0)
	cw.res.UploadedBytes += cw.uploadedBytes.Load()
	return nil
}

// flushItem is a batch handed to the flusher, and the flushMem it holds.
type flushItem struct {
	batch []batchChunk
	mem   int64
}

// handOff gives the batch built so far to the flusher, which claims it and
// packs what is not stored while the planner goes on cutting and hashing.
// The planner waits here while the flusher is a batch behind, and while the
// host's handed-off batches (flushMem) are at their bound.
func (cw *chunkWriter) handOff() error {
	batch, mem := cw.batch, int64(cw.batchBytes)
	cw.batch, cw.batchBytes = nil, 0
	if cw.flushCh == nil {
		return cw.flushChunks(batch)
	}
	// Waiting on the host's other writers is not a stall of this one: the
	// wait is bracketed by progress.
	Progressed(cw.ctx)
	t0 := time.Now()
	defer func() { cw.planBlocked.Add(int64(time.Since(t0))) }()
	if _, err := flushMem.acquire(cw.ctx, mem, func() int64 { return flushMemMax }); err != nil {
		cw.upFail(err)
		return err
	}
	select {
	case cw.flushCh <- flushItem{batch, mem}:
	case <-cw.ctx.Done():
		flushMem.release(mem)
		err := cw.ctx.Err()
		cw.upFail(err)
		return err
	}
	Progressed(cw.ctx)
	return cw.upErrNow()
}

// startFlusher starts the goroutine that resolves the batches handed off,
// in order, and returns its stop, which waits for the queue to drain and
// may be called again. What flushChunks touches (the claim gate, pending,
// the open pack, the counts) belongs to it while it runs, and to the write
// once stop has returned.
func (cw *chunkWriter) startFlusher() (stop func()) {
	ch := make(chan flushItem, flushAhead)
	done := make(chan struct{})
	cw.flushCh = ch
	cw.flusherOn.Store(true)
	go func() {
		defer close(done)
		for it := range ch {
			if cw.upErr.Load() != nil || cw.ctx.Err() != nil {
				flushMem.release(it.mem)
				continue
			}
			func() {
				defer flushMem.release(it.mem)
				defer func() {
					if r := recover(); r != nil {
						cw.panicked.CompareAndSwap(nil, &panicValue{r})
						cw.upFail(fmt.Errorf("volimg: batch resolution panicked: %v", r))
					}
				}()
				if err := cw.flushChunks(it.batch); err != nil {
					cw.upFail(err)
					return
				}
				if err := cw.pollPending(false); err != nil {
					cw.upFail(err)
				}
			}()
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			close(ch)
			<-done
			cw.flushCh = nil
			cw.flusherOn.Store(false)
		})
		cw.rethrow()
	}
}

func (cw *chunkWriter) upErrNow() error {
	if p := cw.upErr.Load(); p != nil {
		return *p
	}
	return cw.ctx.Err()
}

// flushBatch reuses what an earlier try stored, asks the catalog about the
// rest of the batch, and packs what is this write's to store. A batch that
// gets here resolved is progress, whatever resolved it.
func (cw *chunkWriter) flushBatch() error {
	if cw.flusherOn.Load() {
		panic("volimg: flushBatch while the flusher runs")
	}
	batch := cw.batch
	cw.batch, cw.batchBytes = nil, 0
	return cw.flushChunks(batch)
}

// flushChunks is flushBatch of a batch taken: one goroutine at a time runs
// it (the flusher while the plan runs, the write after).
func (cw *chunkWriter) flushChunks(batch []batchChunk) error {
	if len(batch) == 0 {
		return cw.upErrNow()
	}
	if cw.w.Known != nil {
		var packs []SHA
		for _, c := range batch {
			if r, ok := cw.w.Known(c.sha); ok && r.Sha == c.sha && r.Raw == uint32(len(c.raw)) && r.validate() == nil {
				packs = append(packs, r.Pack)
			}
		}
		cw.claimPacks(packs)
		rest := batch[:0]
		for _, c := range batch {
			if r, ok := cw.w.Known(c.sha); ok && r.Sha == c.sha && r.Raw == uint32(len(c.raw)) && r.validate() == nil && cw.claimPack(r.Pack) == nil {
				cw.setRef(c.idx, r)
				cw.res.DedupChunks++
				continue
			}
			rest = append(rest, c)
		}
		batch = rest
	}
	req := make([]CatalogChunk, cw.claimable(len(batch)))
	for i, c := range batch[:len(req)] {
		req[i] = CatalogChunk{Sha: c.sha, Raw: uint32(len(c.raw))}
	}
	if cw.claimGap > 0 && len(req) < len(batch) {
		cw.register(batch[len(req):])
	}
	lanes := cw.lanes()
	answered := lanes.plan.answeredNow()
	states := cw.claim(lanes.plan, req)
	var packs []SHA
	for _, c := range batch {
		// Only the chunks that will be reused: a pack whose chunk fails the
		// size check below is never claimed.
		if e, ok := states[c.sha]; ok && e.State == CatalogStored && e.Ref.Raw == uint32(len(c.raw)) && e.Ref.validate() == nil {
			packs = append(packs, e.Ref.Pack)
		}
	}
	cw.claimPacks(packs)
	hits := 0
	for _, c := range batch {
		e, ok := states[c.sha]
		switch {
		case ok && e.State == CatalogStored && e.Ref.Raw == uint32(len(c.raw)) && e.Ref.validate() == nil && cw.claimPack(e.Ref.Pack) == nil:
			cw.setRef(c.idx, e.Ref)
			cw.res.DedupChunks++
			hits++
		case ok && e.State == CatalogPending && len(cw.pending) < pendingMax:
			cw.pending = append(cw.pending, pendingChunk{idx: c.idx, sha: c.sha, raw: uint32(len(c.raw)), since: time.Now()})
			hits++
		default:
			cw.addToPack(c.idx, c.sha, c.raw)
		}
	}
	cw.claimYield(lanes.plan.answeredNow()-answered, hits)
	if err := cw.upErrNow(); err != nil {
		return err
	}
	Progressed(cw.ctx)
	return nil
}

// claimable is how many of a batch's n chunks (after Known) the write asks
// the catalog about: all of them, or, while sampling, none or one claim's.
func (cw *chunkWriter) claimable(n int) int {
	if cw.w.Catalog == nil || cw.lanes().plan.isDead() || n == 0 {
		return 0
	}
	if cw.claimGap > 0 && cw.regHit.Swap(false) {
		cw.w.Logf("chunk catalog: a registered chunk was stored or pending; claiming every batch again")
		cw.claimGap, cw.claimSkipped, cw.claimAsked, cw.claimHits = 0, 0, 0, 0
	}
	if cw.claimGap == 0 {
		return n
	}
	if cw.claimSkipped++; cw.claimSkipped < cw.claimGap {
		return 0
	}
	cw.claimSkipped = 0
	return min(n, catalogClaimMax)
}

// claimYield takes what a batch's claims found: of asked chunks the
// catalog answered, hits were stored or pending.
func (cw *chunkWriter) claimYield(asked, hits int) {
	if asked == 0 {
		return
	}
	if cw.claimGap > 0 {
		if hits > 0 {
			cw.w.Logf("chunk catalog: a sampled claim found %d of %d chunks; claiming every batch again", hits, asked)
			cw.claimGap, cw.claimSkipped, cw.claimAsked, cw.claimHits = 0, 0, 0, 0
		} else {
			cw.claimGap = min(2*cw.claimGap, claimGapMax)
		}
		return
	}
	cw.claimAsked += asked
	cw.claimHits += hits
	if cw.claimAsked < claimGateWindow {
		return
	}
	if cw.claimHits*claimGateDiv < cw.claimAsked {
		cw.w.Logf("chunk catalog: %d of the last %d chunks claimed were stored or pending; sampling claims from now on", cw.claimHits, cw.claimAsked)
		cw.claimGap = claimGapMin
		cw.regHit.Store(false)
	}
	cw.claimAsked, cw.claimHits = 0, 0
}

// register claims a batch's chunks the write did not ask about, off the
// planner's path; a full queue drops them.
func (cw *chunkWriter) register(batch []batchChunk) {
	if registerQueue <= 0 || cw.lanes().plan.isDead() {
		return
	}
	req := make([]CatalogChunk, len(batch))
	for i, c := range batch {
		req[i] = CatalogChunk{Sha: c.sha, Raw: uint32(len(c.raw))}
	}
	if cw.regCh == nil {
		cw.regCh, cw.regDone = make(chan []CatalogChunk, registerQueue), make(chan struct{})
		go cw.registrar(cw.regCh, cw.regDone)
	}
	select {
	case cw.regCh <- req:
	default:
	}
}

// registrar claims what register queues, within the same bounds as the
// planner's claims (its own lane: catalogBudget, claimFailMax,
// claimEmptyMax), sharing their width, and says when a chunk it claimed was
// stored or pending.
func (cw *chunkWriter) registrar(ch <-chan []CatalogChunk, done chan<- struct{}) {
	defer close(done)
	l := cw.lanes().reg
	var wg sync.WaitGroup
	defer wg.Wait()
	for req := range ch {
		for len(req) > 0 && cw.upErr.Load() == nil {
			ok, n := cw.startClaim(l, len(req))
			if !ok {
				break
			}
			part := req[:n]
			req = req[n:]
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer cw.capturePanic()
				defer cw.endClaim(l)
				for _, e := range cw.doClaim(l, part) {
					if e.State == CatalogStored || e.State == CatalogPending {
						cw.regHit.Store(true)
						break
					}
				}
			}()
		}
	}
}

// stopRegister waits for the registrations queued; the write's planning is
// done, so the chunks it did not ask about are the registrar's alone.
func (cw *chunkWriter) stopRegister() {
	if cw.regCh == nil {
		return
	}
	// The planner and the flusher are done: the registrations left have
	// the write's whole width, as the commit waits on them.
	cw.lanes().reg.uncap()
	close(cw.regCh)
	<-cw.regDone
	cw.regCh = nil
	cw.rethrow()
}

// claimWidthMax is how many claims one write keeps in flight, all lanes
// together, and claimSlots how many the host's writes do together, so a mass
// stop asks the catalog no more at once than a few large commits. A claim is
// a round trip to the control plane, ~340 ms on the rig, and a commit of
// small files makes one per catalogClaimMax chunks: asked one after another
// they were the commit. (Variables for tests.)
var claimWidthMax = 12

var claimSlots = make(chan struct{}, 32)

// regClaimMax: claims the registrar keeps in flight. It is off the critical
// path (it only says whether the catalog has these chunks), so it never
// holds more than a few of the write's width, and takes width and slots only
// when they are free.
var regClaimMax = 3

// claimLanes are a write's claim lanes and the width they share.
type claimLanes struct {
	plan, reg, poll *claimLane
	width           chan struct{}
}

func (cw *chunkWriter) lanes() *claimLanes {
	cw.lanesOnce.Do(func() {
		cw.claimLns = &claimLanes{
			plan:  &claimLane{budget: func() time.Duration { return catalogBudget }, name: "claims"},
			reg:   &claimLane{budget: func() time.Duration { return catalogBudget }, maxCap: regClaimMax, shed: true},
			poll:  &claimLane{budget: func() time.Duration { return pollBudget }, name: "polls"},
			width: make(chan struct{}, max(1, claimWidthMax)),
		}
	})
	return cw.claimLns
}

// claimLane is one stream of a write's claims, with its own breakers and
// budget. Its claims in flight are capped at one more than the claims it has
// had answered in a row (never more than its breakers still allow while it
// has had none): a lane not yet answered, or answered nothing or an error
// last, makes one claim at a time, so a catalog that fails costs the
// breakers' few calls (claimFailMax), and one that answers is let widen by a
// claim per answer, to the write's width. A claim in flight when the catalog
// turns bad can fail with the others in flight then: at most the answers
// that came before it, not a full width. The budget is the time at least
// one of its claims was in flight, so claims asked together spend it once.
type claimLane struct {
	budget func() time.Duration
	name   string // logged as: chunk catalog <name> ...; empty: silent
	// maxCap > 0 caps the claims in flight below the write's width, and
	// shed makes the lane take its width and host slot only when one is
	// free, dropping the claim otherwise: a hint that never queues in front
	// of the planner's and the flusher's claims.
	maxCap int
	shed   bool

	mu                 sync.Mutex
	fails, empty       int // failed, and answered nothing, in a row
	streak             int // answered in a row
	dead               bool
	reserved, inflight int
	calls              int
	answered           int // chunks the catalog answered a claim about
	since              time.Time
	spent              time.Duration
	logged             bool
	wake               chan struct{} // closed, and replaced, when a claim ends
}

// spentNow is the lane's wall time with a call in flight so far.
func (l *claimLane) spentNow() time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.spentLocked()
}

func (l *claimLane) spentLocked() time.Duration {
	if l.inflight > 0 {
		return l.spent + time.Since(l.since)
	}
	return l.spent
}

func (l *claimLane) openLocked(ctx context.Context) bool {
	return !l.dead && l.fails < claimFailMax && l.spentLocked() < l.budget() && ctx.Err() == nil
}

func (l *claimLane) capLocked() int {
	if l.maxCap > 0 {
		return min(1+l.streak, l.maxCap)
	}
	return 1 + l.streak
}

func (l *claimLane) sheds() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.shed
}

// uncap lifts the lane's cap and shedding: nothing is left for it to make way
// for (the planning is over), and what it has queued is all that is left.
func (l *claimLane) uncap() {
	l.mu.Lock()
	l.maxCap, l.shed = 0, false
	l.signalLocked()
	l.mu.Unlock()
}

func (l *claimLane) signalLocked() {
	if l.wake != nil {
		close(l.wake)
		l.wake = nil
	}
}

func (l *claimLane) isDead() bool {
	if l == nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.dead
}

func (l *claimLane) answeredNow() int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.answered
}

// admit reserves a place for one more claim: ok, or stop when the lane is
// closed, or the channel that is closed when a claim in flight ends.
func (l *claimLane) admit(ctx context.Context) (ok, stop bool, wake <-chan struct{}) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.openLocked(ctx) {
		return false, true, nil
	}
	if l.reserved < l.capLocked() {
		l.reserved++
		return true, false, nil
	}
	if l.wake == nil {
		l.wake = make(chan struct{})
	}
	return false, false, l.wake
}

func (l *claimLane) unreserve() {
	l.mu.Lock()
	l.reserved--
	l.signalLocked()
	l.mu.Unlock()
}

// begin starts the clock of a claim admitted, once it has the write's width
// and a host slot; false (and no reservation) when the lane closed meanwhile.
func (l *claimLane) begin(ctx context.Context) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.openLocked(ctx) {
		l.reserved--
		l.signalLocked()
		return false
	}
	if l.inflight == 0 {
		l.since = time.Now()
	}
	l.inflight++
	l.calls++
	return true
}

const (
	claimFailed = iota
	claimNothing
	claimGot
)

type claimEnded struct {
	fails, empty  int
	nowDead       bool
	spent         time.Duration
	crossedBudget bool
}

// finish ends a claim begun, with what the catalog did; n is the chunks asked.
func (l *claimLane) finish(outcome, n int) claimEnded {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.inflight--; l.inflight == 0 {
		l.spent += time.Since(l.since)
	}
	l.reserved--
	var e claimEnded
	switch outcome {
	case claimFailed:
		l.fails++
		l.streak = 0
	case claimNothing:
		l.fails = 0
		l.streak = 0
		l.empty++
		if l.empty >= claimEmptyMax && !l.dead {
			l.dead, e.nowDead = true, true
		}
	default:
		l.fails, l.empty = 0, 0
		l.streak++
		l.answered += n
	}
	e.fails, e.empty, e.spent = l.fails, l.empty, l.spentLocked()
	if e.spent >= l.budget() && !l.logged {
		l.logged, e.crossedBudget = true, true
	}
	l.signalLocked()
	return e
}

// startClaim reserves a claim of the lane (at most catalogClaimMax of want
// chunks) with the write's width and a host slot, waiting for either; n is
// its size, and endClaim must follow. false when the lane is closed or the
// write done.
func (cw *chunkWriter) startClaim(l *claimLane, want int) (ok bool, n int) {
	ls := cw.lanes()
	for {
		adm, stop, wake := l.admit(cw.ctx)
		if stop {
			return false, 0
		}
		if adm {
			break
		}
		select {
		case <-wake:
		case <-cw.ctx.Done():
			return false, 0
		}
	}
	if l.sheds() {
		select {
		case ls.width <- struct{}{}:
		default:
			l.unreserve()
			return false, 0
		}
		select {
		case claimSlots <- struct{}{}:
		default:
			<-ls.width
			l.unreserve()
			return false, 0
		}
	} else {
		select {
		case ls.width <- struct{}{}:
		case <-cw.ctx.Done():
			l.unreserve()
			return false, 0
		}
		select {
		case claimSlots <- struct{}{}:
		case <-cw.ctx.Done():
			<-ls.width
			l.unreserve()
			return false, 0
		}
	}
	// The slots may have been waited for while other claims ran.
	if !l.begin(cw.ctx) {
		<-claimSlots
		<-ls.width
		return false, 0
	}
	return true, min(want, catalogClaimMax)
}

// endClaim returns the width and slot of a claim begun (deferred by its
// goroutine, after doClaim).
func (cw *chunkWriter) endClaim(*claimLane) {
	<-claimSlots
	<-cw.lanes().width
}

// doClaim makes one claim of the lane, begun by startClaim, and takes its
// answer into the lane's breakers; nil when it failed or answered nothing.
func (cw *chunkWriter) doClaim(l *claimLane, part []CatalogChunk) []CatalogEntry {
	outcome := claimFailed
	defer func() {
		// A panic ends the claim as a failure, so the lane does not hold it.
		e := l.finish(outcome, len(part))
		if l.name != "" {
			cw.logClaimEnd(l, outcome, len(part), e)
		}
	}()
	got, err := cw.w.Catalog.Claim(cw.ctx, cw.w.Org, cw.w.VolumeID, cw.w.Upload, part, cw.goneList())
	switch {
	case err != nil:
		cw.catErrs.Add(1)
		if l.name != "" {
			cw.w.Logf("chunk catalog %s of %d chunks: %v; storing them without it", l.name, len(part), err)
		}
		return nil
	case len(got) == 0:
		// The catalog answers every chunk it is asked about unless this
		// upload's budget there is spent, and every later claim would be
		// answered the same way, a round trip each. A second answer of
		// nothing in a row says so; one alone may be a timeout.
		outcome = claimNothing
		return nil
	}
	outcome = claimGot
	return got
}

func (cw *chunkWriter) logClaimEnd(l *claimLane, outcome, n int, e claimEnded) {
	switch {
	case outcome == claimFailed && e.fails == claimFailMax:
		// Stored still reports where chunks go, for later commits.
		cw.w.Logf("chunk catalog: %d %s failed in a row; storing the rest of this write without asking it", claimFailMax, l.name)
	case e.nowDead:
		cw.w.Logf("chunk catalog: answered nothing to %d %s in a row (its budget for this upload is spent); storing the rest of this write without asking it", e.empty, l.name)
	}
	if e.crossedBudget {
		cw.w.Logf("chunk catalog: %s took %s of this write; storing the rest without asking it", l.name, e.spent.Round(time.Millisecond))
	}
}

// claim asks the catalog about chunks on the lane, catalogClaimMax to a call
// and as many at once as the lane and the write's width allow; anything it
// cannot answer is this write's to store.
func (cw *chunkWriter) claim(l *claimLane, req []CatalogChunk) map[SHA]CatalogEntry {
	out := map[SHA]CatalogEntry{}
	if cw.w.Catalog == nil {
		return out
	}
	var omu sync.Mutex
	var wg sync.WaitGroup
	for len(req) > 0 {
		ok, n := cw.startClaim(l, len(req))
		if !ok {
			break
		}
		part := req[:n]
		req = req[n:]
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer cw.capturePanic()
			defer cw.endClaim(l)
			got := cw.doClaim(l, part)
			omu.Lock()
			for _, e := range got {
				out[e.Sha] = e
			}
			omu.Unlock()
		}()
	}
	wg.Wait()
	cw.rethrow()
	return out
}

// capturePanic, deferred by a goroutine the write started, keeps its panic
// for rethrow: the write's caller recovers one (vold retries the commit on
// a fresh writer), and a panic out of a goroutine of its own would take the
// whole process.
func (cw *chunkWriter) capturePanic() {
	if r := recover(); r != nil {
		cw.panicked.CompareAndSwap(nil, &panicValue{r})
	}
}

type panicValue struct{ v any }

// rethrow panics, on the calling goroutine, with what a goroutine of the
// write panicked with.
func (cw *chunkWriter) rethrow() {
	if p := cw.panicked.Swap(nil); p != nil {
		panic(p.v)
	}
}

// claimPacks claims the distinct packs a batch's answers name, a few at a
// time, so the planner's loop over the batch finds each claim made (a
// pack's claim is a store HEAD, and a copy onto itself when it is old). The
// fence is unchanged: claimPack still answers each chunk's reuse.
func (cw *chunkWriter) claimPacks(packs []SHA) {
	if len(packs) < 2 {
		return
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, prefetchWidth)
	seen := make(map[SHA]bool, len(packs))
	for _, p := range packs {
		if seen[p] {
			continue
		}
		seen[p] = true
		select {
		case sem <- struct{}{}:
		case <-cw.ctx.Done():
		}
		if cw.ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer cw.capturePanic()
			defer func() { <-sem }()
			_ = cw.claimPack(p)
			Progressed(cw.ctx)
		}()
	}
	Progressed(cw.ctx)
	wg.Wait()
	Progressed(cw.ctx)
	cw.rethrow()
}

func (cw *chunkWriter) goneList() []SHA {
	cw.mu.Lock()
	defer cw.mu.Unlock()
	out := make([]SHA, 0, len(cw.gone))
	for p := range cw.gone {
		out = append(out, p)
	}
	return out
}

// packClaim is one pack's claim for a write: done closes once err is set.
type packClaim struct {
	done chan struct{}
	err  error
}

// errClaimAgain: a claim given up by the prefetch that ran it (it stopped),
// not answered; the next caller claims the pack itself.
var errClaimAgain = errors.New("volimg: claim abandoned")

// claimPack claims a pack the catalog or Known named, once per write: a
// caller that finds the pack's claim in flight (the prefetch's) waits for
// its answer instead of asking the store again.
func (cw *chunkWriter) claimPack(p SHA) error { return cw.claimPackCtx(cw.ctx, p) }

func (cw *chunkWriter) claimPackCtx(ctx context.Context, p SHA) error {
	for {
		cw.mu.Lock()
		c, ok := cw.claimed[p]
		if !ok {
			c = &packClaim{done: make(chan struct{})}
			cw.claimed[p] = c
		}
		cw.mu.Unlock()
		if ok {
			select {
			case <-c.done:
			case <-ctx.Done():
				return ctx.Err()
			}
			if c.err == errClaimAgain {
				continue
			}
			return c.err
		}
		err := cw.storeClaim(ctx, c, p)
		cw.mu.Lock()
		if err != nil && ctx.Err() != nil && cw.ctx.Err() == nil {
			// The prefetch stopped under it: no answer about the pack.
			delete(cw.claimed, p)
			c.err = errClaimAgain
		} else {
			c.err = err
			if errors.Is(err, ErrNotFound) {
				cw.gone[p] = true
			}
		}
		close(c.done)
		cw.mu.Unlock()
		if c.err == errClaimAgain {
			return err
		}
		if err != nil && !errors.Is(err, ErrNotFound) {
			cw.w.Logf("claim pack %s: %v; storing its chunks again", p, err)
		}
		return err
	}
}

// packClaims bounds, host-wide, the store requests of pack claims (a HEAD,
// and a copy onto itself when the pack is old). They are small, so they have
// a gate of their own: queued behind pack PUTs (multi-second, writePuts) the
// flusher's batch would wait on upload throughput.
var packClaims = newWeightGate()

var packClaimWidthMax int64 = 16

func (cw *chunkWriter) packClaimWidth() int64 {
	if cw.w.Parallel > 0 {
		return int64(cw.w.Parallel)
	}
	return packClaimWidthMax
}

// storeClaim is the store request of a pack's claim, under packClaims: the
// claims of every write on the host, the prefetch's and the batches', stay
// within its width together. A panic out of the store
// ends the claim as failed, so no other waiter on the pack waits for it.
func (cw *chunkWriter) storeClaim(ctx context.Context, c *packClaim, p SHA) (err error) {
	finished := false
	defer func() {
		if !finished {
			cw.mu.Lock()
			c.err = fmt.Errorf("volimg: claim of pack %s panicked", p)
			close(c.done)
			cw.mu.Unlock()
		}
	}()
	if _, err = packClaims.acquire(ctx, 1, cw.packClaimWidth); err != nil {
		finished = true
		return err
	}
	err = func() error {
		defer packClaims.release(1)
		return cw.w.Store.ClaimPack(ctx, cw.w.Org, p)
	}()
	finished = true
	return err
}

// prefetch claims w.Prefetch prefetchWidth at a time beside the planner,
// each claim progress, until claimFailMax claims in a row fail other than
// ErrNotFound (the planner then claims what is left itself, as it would
// have). The returned stop ends it and waits for its claims.
func (cw *chunkWriter) prefetch() (stop func()) {
	if len(cw.w.Prefetch) == 0 {
		return func() {}
	}
	ctx, cancel := context.WithCancel(cw.ctx)
	next := make(chan SHA)
	var wg sync.WaitGroup
	var fails atomic.Int64
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer close(next)
		for _, p := range cw.w.Prefetch {
			select {
			case next <- p:
			case <-ctx.Done():
				return
			}
		}
	}()
	for range min(prefetchWidth, len(cw.w.Prefetch)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for p := range next {
				// fails too, not only ctx: the worker that trips the breaker
				// cancels a moment after its Add, and in that moment the others
				// would each start one more claim into a failing store.
				if ctx.Err() != nil || fails.Load() >= claimFailMax {
					continue
				}
				err := cw.claimPackCtx(ctx, p)
				if ctx.Err() != nil {
					// A claim that completed is progress even when stop()
					// cancels the moment it does: the planner waiting on it
					// returns, stops the prefetch, and its report would be
					// lost (a 300-claim run reported 299).
					if err == nil {
						Progressed(cw.ctx)
					}
					continue
				}
				Progressed(cw.ctx)
				if err != nil && !errors.Is(err, ErrNotFound) {
					if fails.Add(1) == claimFailMax {
						cw.w.Logf("prefetch: %d pack claims failed in a row; claiming the rest as the plan reaches them", claimFailMax)
						cancel()
					}
				} else {
					fails.Store(0)
				}
			}
		}()
	}
	return func() {
		cancel()
		wg.Wait()
	}
}

func (cw *chunkWriter) setRef(idx int, r ChunkRef) {
	cw.mu.Lock()
	cw.refs.set(idx, r)
	cw.mu.Unlock()
}

func (cw *chunkWriter) addToPack(idx int, sha SHA, raw []byte) {
	cw.pb.Add(sha, raw)
	cw.pbIdx[sha] = append(cw.pbIdx[sha], idx)
	cw.res.NewChunks++
	cw.res.NewBytes += int64(len(raw))
	if cw.pb.Len() >= PackTarget {
		cw.finishPack()
	}
}

// finishPack hands the open pack to an upload, which compresses and stores
// it in the background. The planner waits here while the write has
// packsAheadMax packs ahead, or the host's write memory is spent.
func (cw *chunkWriter) finishPack() {
	if cw.pb.Count() == 0 {
		return
	}
	pb, idx := cw.pb, cw.pbIdx
	cw.pb, cw.pbIdx = NewPackBuilder(), map[SHA][]int{}
	select {
	case cw.packsAhead <- struct{}{}:
	case <-cw.ctx.Done():
		cw.upFail(cw.ctx.Err())
		return
	}
	// The level is chosen as the pack is sealed: the write's new bytes so
	// far include this pack's, and only a full pack compresses at the bulk
	// level (the write's tail is what a small commit waits for).
	level := packLevel(pb.Len() >= PackTarget, cw.res.NewBytes)
	// The raw frames and, while compressing, as much again for the body.
	mem := 2 * int64(pb.Len())
	if err := cw.memWait(mem); err != nil {
		<-cw.packsAhead
		cw.upFail(err)
		return
	}
	cw.res.Packs++
	cw.uploads.Add(1)
	go func() {
		defer cw.uploads.Done()
		defer func() { <-cw.packsAhead }()
		defer func() { writeMem.release(mem) }()
		// Compressing takes a core, not an upload slot.
		select {
		case packCompress <- struct{}{}:
		case <-cw.ctx.Done():
			cw.upFail(cw.ctx.Err())
			return
		}
		body, sha, refs := pb.FinishAt(level)
		<-packCompress
		pb = nil
		// Only the body is held from here on.
		if keep := int64(len(body)); keep < mem {
			writeMem.release(mem - keep)
			mem = keep
		}
		cw.uploadedBytes.Add(int64(len(body)))
		tGate := time.Now()
		_, err := packPuts.acquire(cw.ctx, 1, cw.packWidth)
		cw.packClock.gate.Add(int64(time.Since(tGate)))
		if err != nil {
			cw.upFail(err)
			return
		}
		err = cw.put(cw.ctx, &cw.packClock, func(ctx context.Context) error { return cw.w.Store.PutPack(ctx, cw.w.Org, sha, body) })
		packPuts.release(1)
		if err != nil {
			cw.upFail(fmt.Errorf("put pack %s: %w", sha, err))
			return
		}
		for _, r := range refs {
			for _, i := range idx[r.Sha] {
				cw.setRef(i, r)
			}
		}
		if cw.w.OnStored != nil {
			if err := cw.w.OnStored(refs); err != nil {
				cw.upFail(err)
			}
		} else {
			cw.mu.Lock()
			cw.stored = append(cw.stored, refs...)
			cw.mu.Unlock()
		}
		cw.queueReport(refs)
	}()
}

func (cw *chunkWriter) upFail(err error) { cw.upErr.CompareAndSwap(nil, &err) }

// queueReport hands a stored pack's chunks to the reporters. Only packs
// whose PUT returned are reported: a report sends other writers to the pack.
func (cw *chunkWriter) queueReport(refs []ChunkRef) {
	if cw.w.Catalog == nil {
		return
	}
	cw.repMu.Lock()
	if !cw.repClosed {
		cw.repQ = append(cw.repQ, refs)
	}
	cw.repMu.Unlock()
	cw.repCond.Signal()
}

// closeReports lets the reporters finish once the queue is empty.
func (cw *chunkWriter) closeReports() {
	cw.repMu.Lock()
	cw.repClosed = true
	cw.repMu.Unlock()
	cw.repCond.Broadcast()
}

// reporter tells the catalog where stored packs' chunks are, in the order
// they were stored, while the budget and the breaker allow; past them the
// queue is dropped. A report is a hint for other writers, so it runs off
// the upload slots: a slow catalog costs dedup, not the PUTs. The write
// (or, with ChunkedWrite.Reported, its caller) waits for its reporters;
// what is left for them then is bounded by catalogBudget over the
// reporters.
func (cw *chunkWriter) reporter() {
	defer cw.reporters.Done()
	for {
		cw.repMu.Lock()
		for len(cw.repQ) == 0 && !cw.repClosed {
			cw.repCond.Wait()
		}
		if len(cw.repQ) == 0 {
			cw.repMu.Unlock()
			return
		}
		refs := cw.repQ[0]
		cw.repQ[0] = nil
		cw.repQ = cw.repQ[1:]
		cw.repMu.Unlock()
		cw.report(refs)
	}
}

func (cw *chunkWriter) report(refs []ChunkRef) {
	if cw.storedFails.Load() >= claimFailMax || time.Duration(cw.storedSpent.Load()) >= catalogBudget {
		return
	}
	ctx := cw.repCtx
	if ctx == nil {
		ctx = cw.ctx
	}
	t0 := time.Now()
	err := cw.w.Catalog.Stored(ctx, cw.w.Org, cw.w.VolumeID, cw.w.Upload, refs)
	d := int64(time.Since(t0))
	if after := cw.storedSpent.Add(d); time.Duration(after-d) < catalogBudget && time.Duration(after) >= catalogBudget {
		cw.w.Logf("chunk catalog: reports took %s of this write; storing the rest without reporting it", catalogBudget)
	}
	if err != nil {
		cw.catErrs.Add(1)
		cw.w.Logf("chunk catalog: record pack %s: %v", refs[0].Pack, err)
		if cw.storedFails.Add(1) == claimFailMax {
			cw.w.Logf("chunk catalog: %d reports failed in a row; storing the rest of this write without reporting it", claimFailMax)
		}
	} else {
		cw.storedFails.Store(0)
	}
}

// pollPending asks the catalog again about the chunks another upload was
// storing: those it has stored are reused. With final (the plan is laid
// out), the ones it has not stored in PendingWait of being named pending,
// or the catalog no longer answers for, are stored again; before that the
// plan cannot be read back, and they wait. A poll is at most one per
// pendingPollEvery. It is the flusher's while the plan runs, so waiting for
// another upload overlaps the planning and the packs, not follows them. A
// poll while planning asks about one claim's worth of the pending chunks, the
// next ones each time, on a lane of its own: a long list of them is not
// claimed over again after every batch, and the polls spend neither the
// planner's claims' budget nor their breakers.
func (cw *chunkWriter) pollPending(final bool) error {
	if len(cw.pending) == 0 || time.Since(cw.lastPoll) < pendingPollEvery {
		return nil
	}
	cw.lastPoll = time.Now()
	polled, rest, lane := cw.pending, []pendingChunk(nil), cw.lanes().plan
	if !final {
		lane = cw.lanes().poll
		polled = nil
		for _, p := range cw.pending {
			if len(polled) < catalogClaimMax && !p.unusable {
				polled = append(polled, p)
			} else {
				rest = append(rest, p)
			}
		}
		if len(polled) == 0 {
			return nil
		}
	}
	req := make([]CatalogChunk, len(polled))
	for i, p := range polled {
		req[i] = CatalogChunk{Sha: p.sha, Raw: p.raw}
	}
	states := cw.claim(lane, req)
	var packs []SHA
	for _, p := range polled {
		if e, ok := states[p.sha]; ok && e.State == CatalogStored && e.Ref.Raw == p.raw && e.Ref.validate() == nil {
			packs = append(packs, e.Ref.Pack)
		}
	}
	cw.claimPacks(packs)
	var still []pendingChunk
	for _, p := range polled {
		e, ok := states[p.sha]
		switch {
		case ok && e.State == CatalogStored && e.Ref.Raw == p.raw && e.Ref.validate() == nil && cw.claimPack(e.Ref.Pack) == nil:
			cw.setRef(p.idx, e.Ref)
			cw.res.DedupChunks++
			cw.res.WaitedChunks++
		case !final:
			p.polled = true
			p.unusable = ok && e.State == CatalogStored
			still = append(still, p)
		case ok && e.State == CatalogPending && cw.pendingWithin(&p):
			still = append(still, p)
		default:
			if cw.ctx.Err() != nil {
				return cw.ctx.Err()
			}
			if ok && e.State == CatalogPending {
				cw.expired++
			}
			if err := cw.storeAgain(p.idx); err != nil {
				return err
			}
		}
	}
	// The chunks not polled go first, so the next poll asks about others.
	cw.pending = append(rest, still...)
	return nil
}

// pendingWithin says whether a chunk the final poll found pending is still
// within PendingWait: counted from when a poll while planning first saw it
// pending, or, for a chunk no poll reached, from now.
func (cw *chunkWriter) pendingWithin(p *pendingChunk) bool {
	if !p.polled {
		p.polled, p.since = true, time.Now()
	}
	return time.Since(p.since) < cw.w.PendingWait
}

// resolvePending waits for chunks another upload is storing, and stores
// the ones it does not finish in time. Each has had PendingWait from when
// it was named pending, most of it spent planning.
func (cw *chunkWriter) resolvePending() error {
	if cw.flusherOn.Load() {
		panic("volimg: resolvePending while the flusher runs")
	}
	for len(cw.pending) > 0 {
		wait := pendingPollEvery - time.Since(cw.lastPoll)
		if wait > 0 {
			select {
			case <-cw.ctx.Done():
				return cw.ctx.Err()
			case <-time.After(wait):
			}
		}
		if err := cw.pollPending(true); err != nil {
			return err
		}
	}
	if cw.expired > 0 {
		cw.w.Logf("%d chunks another upload had not stored in %s: stored again", cw.expired, cw.w.PendingWait)
	}
	cw.finishPack()
	cw.uploads.Wait()
	return cw.upErrNow()
}

// storeAgain reads a new chunk's bytes back from the image and packs it.
func (cw *chunkWriter) storeAgain(idx int) error {
	c := cw.plan.Chunks[idx]
	raw := make([]byte, 0, c.Raw)
	for _, x := range c.Src {
		b := make([]byte, x.Len)
		if err := cw.w.Plan.Read(int64(x.ImageOff), b); err != nil {
			return err
		}
		raw = append(raw, b...)
	}
	if Sum(raw) != c.Sha {
		return fmt.Errorf("volimg: chunk %s changed under the commit", c.Sha)
	}
	cw.addToPack(idx, c.Sha, raw)
	return nil
}

// writeRecipes builds, checks and stores every planned block's recipe.
func (cw *chunkWriter) writeRecipes() error {
	blocks := cw.plan.Blocks
	sort.Slice(blocks, func(i, j int) bool { return blocks[i].Blk < blocks[j].Blk })
	var mu sync.Mutex
	var bytesUp int64
	var raws, recs int
	kept := map[int64]*Recipe{}
	g, gctx := newGroup(cw.ctx, int(cw.putWidth()))
	for _, b := range blocks {
		g.Go(func() error {
			sha, ok := cw.w.Shas[b.Blk]
			if !ok {
				return fmt.Errorf("volimg: no sha for planned block %d", b.Blk)
			}
			// The check buffer (and a whole block's, on the rare fallback).
			if err := cw.memWait(BlockSize); err != nil {
				return err
			}
			defer writeMem.release(BlockSize)
			rec, err := cw.recipe(b)
			if err == nil {
				err = cw.check(b, rec)
			}
			if err != nil && cw.w.Keep {
				cw.w.Logf("block %d: %v; not kept", b.Blk, err)
				return nil
			}
			if cw.w.Keep {
				mu.Lock()
				kept[b.Blk] = rec
				mu.Unlock()
				return nil
			}
			if err != nil {
				// Never a wrong recipe: the block goes up whole instead.
				cw.w.Logf("block %d: %v; storing it whole", b.Blk, err)
				buf := make([]byte, BlockSize)
				if rerr := cw.w.Plan.Read(b.Blk*BlockSize, buf); rerr != nil {
					return rerr
				}
				if Sum(buf) != sha {
					return fmt.Errorf("volimg: block %d changed under the commit", b.Blk)
				}
				// Neither a pack nor a recipe, and rare: not reported.
				if perr := cw.put(gctx, new(putClock), func(ctx context.Context) error { _, _, err := cw.w.Store.Put(ctx, cw.w.Org, buf); return err }); perr != nil {
					return perr
				}
				mu.Lock()
				raws++
				bytesUp += BlockSize
				mu.Unlock()
				return nil
			}
			if err := cw.put(gctx, &cw.recipeClock, func(ctx context.Context) error { return cw.w.Store.PutRecipe(ctx, cw.w.Org, sha.String(), rec) }); err != nil {
				return fmt.Errorf("put recipe of block %d: %w", b.Blk, err)
			}
			mu.Lock()
			recs++
			bytesUp += int64(len(EncodeRecipe(rec)))
			mu.Unlock()
			return nil
		})
	}
	err := g.Wait()
	if cw.w.Keep {
		cw.res.Kept = kept
	}
	cw.res.Recipes, cw.res.RawBlocks = recs, raws
	cw.res.UploadedBytes += bytesUp
	return err
}

// recipe turns a planned block into a recipe with every chunk located.
func (cw *chunkWriter) recipe(b PlannedBlock) (*Recipe, error) {
	rec := &Recipe{}
	at := map[int]uint32{}
	cw.mu.Lock()
	defer cw.mu.Unlock()
	for _, s := range b.Spans {
		ci, ok := at[s.Chunk]
		if !ok {
			ref, located := cw.refs.get(s.Chunk)
			if !located {
				return nil, fmt.Errorf("chunk %s was never stored", cw.plan.Chunks[s.Chunk].Sha)
			}
			ci = uint32(len(rec.Chunks))
			at[s.Chunk] = ci
			rec.Chunks = append(rec.Chunks, ref)
		}
		rec.Spans = append(rec.Spans, RecipeSpan{Off: s.Off, Len: s.Len, Chunk: ci, ChunkOff: s.ChunkOff})
	}
	return rec, rec.Validate()
}

// check proves a recipe against the image: the bytes of every span of a new
// chunk are the block's bytes there, and every byte no span covers is zero.
// A span is first matched by where its chunk was read from; a chunk cut once
// and used again (two identical files) is read back and compared. Inherited
// spans come from the base recipe, which was checked when it was written.
func (cw *chunkWriter) check(b PlannedBlock, rec *Recipe) error {
	buf := make([]byte, BlockSize)
	if err := cw.w.Plan.Read(b.Blk*BlockSize, buf); err != nil {
		return err
	}
	base := b.Blk * BlockSize
	var end uint32
	for _, s := range b.Spans {
		if !IsZero(buf[end:s.Off]) {
			return fmt.Errorf("non-zero bytes at %d no span covers", end)
		}
		end = s.Off + s.Len
		c := cw.plan.Chunks[s.Chunk]
		if len(c.Src) == 0 {
			continue // inherited
		}
		got, inPlace, err := cw.spanSource(c, s, base)
		if err != nil {
			return err
		}
		if !inPlace && string(got) != string(buf[s.Off:s.Off+s.Len]) {
			return fmt.Errorf("span at %d differs from its chunk", s.Off)
		}
	}
	if !IsZero(buf[end:]) {
		return fmt.Errorf("non-zero bytes at %d no span covers", end)
	}
	return nil
}

// spanSource walks a new chunk's sources to the bytes a span takes. inPlace:
// they are read from exactly where the span lies (nothing to compare);
// otherwise got holds them.
func (cw *chunkWriter) spanSource(c PlanChunk, s PlanSpan, base int64) (got []byte, inPlace bool, err error) {
	var pos uint64
	want := int64(s.Off) + base
	need := uint64(s.Len)
	from := uint64(s.ChunkOff)
	inPlace = true
	type piece struct{ off, n int64 }
	var pieces []piece
	for _, x := range c.Src {
		if need == 0 {
			break
		}
		if from >= pos+x.Len {
			pos += x.Len
			continue
		}
		lo := from - pos
		n := min(x.Len-lo, need)
		at := int64(x.ImageOff + lo)
		if at != want {
			inPlace = false
		}
		pieces = append(pieces, piece{at, int64(n)})
		want += int64(n)
		need -= n
		from += n
		pos += x.Len
	}
	if need != 0 {
		return nil, false, fmt.Errorf("span at %d runs past its chunk", s.Off)
	}
	if inPlace {
		return nil, true, nil
	}
	got = make([]byte, 0, s.Len)
	for _, p := range pieces {
		b := make([]byte, p.n)
		if err := cw.w.Plan.Read(p.off, b); err != nil {
			return nil, false, err
		}
		got = append(got, b...)
	}
	return got, false, nil
}

// StorePrepared stores recipes a seed write kept (ChunkedWrite.Keep), by
// block sha, for a commit that names those blocks. Each recipe's packs are
// claimed first, as a writer claims any pack it reuses: the claim is the
// sweep's fence, and a pack stored ahead of the commit is referenced by
// nothing until this recipe lands. A recipe with a pack that cannot be
// claimed (gone: the seed was older than the sweep's window) is not stored,
// and is not in the result: the caller writes that block itself.
func StorePrepared(ctx context.Context, st ChunkStore, org string, recs map[SHA]*Recipe, width int) (map[SHA]bool, error) {
	packs := map[SHA]bool{}
	for _, r := range recs {
		for _, p := range r.Packs() {
			packs[p] = true
		}
	}
	var mu sync.Mutex
	claimed := make(map[SHA]bool, len(packs))
	g, gctx := newGroup(ctx, width)
	for p := range packs {
		g.Go(func() error {
			if err := st.ClaimPack(gctx, org, p); err != nil {
				if errors.Is(err, ErrNotFound) {
					return nil
				}
				return fmt.Errorf("claim pack %s: %w", p, err)
			}
			mu.Lock()
			claimed[p] = true
			mu.Unlock()
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	stored := make(map[SHA]bool, len(recs))
	g, gctx = newGroup(ctx, width)
	for sha, r := range recs {
		ok := true
		for _, p := range r.Packs() {
			ok = ok && claimed[p]
		}
		if !ok {
			continue
		}
		g.Go(func() error {
			if err := st.PutRecipe(gctx, org, sha.String(), r); err != nil {
				return fmt.Errorf("put recipe %s: %w", sha, err)
			}
			mu.Lock()
			stored[sha] = true
			mu.Unlock()
			return nil
		})
	}
	return stored, g.Wait()
}

// StorePreparedEncoded is StorePrepared over encoded recipes (EncodeRecipe);
// one that does not decode is left to the caller.
func StorePreparedEncoded(ctx context.Context, st ChunkStore, org string, raw map[SHA][]byte, width int) (map[SHA]bool, error) {
	recs := make(map[SHA]*Recipe, len(raw))
	for sha, b := range raw {
		if r, err := DecodeRecipe(b); err == nil {
			recs[sha] = r
		}
	}
	return StorePrepared(ctx, st, org, recs, width)
}
