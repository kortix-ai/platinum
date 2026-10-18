package cas

import (
	"context"
	"errors"
	"io/fs"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// This file is the measurement layer for one doMaterialize call: which storage
// tier served each chunk, how many bytes came from where, and how the wall
// clock split between waiting for a host slot and waiting on a remote fetch.
// It is bounded and additive by construction — nothing here can change what a
// materialize does, only what it reports having done. A nil *MaterializeStats
// anywhere in the call chain means none of this runs at all.
//
// Three different "time" numbers are recorded, and they are named to keep
// them from being confused with one another downstream:
//
//   - hist:      one fixed-bucket histogram sample per REAL observation (one
//     L2 Get, one S3 GET attempt, one slot wait, one whole fetch call). Sound
//     to average or graph like any request-latency histogram.
//   - worker_ms: the SUM of per-chunk durations in a tier, across however many
//     workers were doing that tier's work concurrently — CPU-time-style, not
//     latency. worker_ms / wall_ms estimates mean concurrency in that tier; it
//     is not a p-anything.
//   - occupied_ms: the WALL-CLOCK UNION of intervals during which at least one
//     worker of this materialize was in that phase (slot_wait or fetch only).
//     wall_ms - fetch_occupied_ms - slot_occupied_ms is the floor spent on
//     local clone/assembly work with no worker blocked on either.
//
// decode (codec decode + sha256 verify), publish (the L1 cache-file write) and
// place (the clone-or-pwrite into the assembled file) ARE recorded, per chunk
// that did that work: on prod a remote memory chunk's GET took 25-50 ms while
// its whole fetch took 100-200 ms (2026-10-17, .122), and the difference is
// time a host-wide budget slot was held for — invisible until these existed.
//
// Deliberately NOT recorded: averages, trash GET latency (the quarantine path
// is rare and diagnostic, not a tier to optimize), and the intra-materialize
// `sem` wait — that throttles the producer loop that hands out chunk indices,
// not a worker doing tier work.

// LatencyBuckets is the fixed histogram width shared by every latency field in
// MaterializeStats. Bucket LatencyBuckets-1 is the +Inf overflow bucket.
const LatencyBuckets = 12

// latencyBucketLE holds the LatencyBuckets-1 finite upper edges, in
// milliseconds. Edge choices (plan section 1e): 1ms separates "no wait" from
// waiting at all; 100/200ms are the regional cache's own slow-threshold and
// request-timeout (client.go); 500/1000ms bracket cas's outer L2 deadline; the
// 2500/5000ms edges cover S3 throttle backoff plus the multi-second slot
// waits seen in the 2026-08-13 fan-out incident. A histogram that never lands
// above 1000ms in the L2 buckets is a correctness signal, not noise: the L2
// timeout can never actually take that long.
var latencyBucketLE = [LatencyBuckets - 1]int64{1, 5, 10, 25, 50, 100, 200, 500, 1000, 2500, 5000}

// LatencyBucketLE returns a copy of the finite bucket edges (milliseconds),
// so an event carrying a histogram can describe its own buckets once instead
// of every consumer hardcoding them.
func LatencyBucketLE() []int64 {
	out := make([]int64, len(latencyBucketLE))
	copy(out, latencyBucketLE[:])
	return out
}

// latencyBucketIndex maps a duration to its bucket. Non-positive durations
// (a clock that didn't move, or a caller passing a zero value on purpose)
// land in bucket 0 rather than underflowing; anything past the last finite
// edge lands in the +Inf bucket.
func latencyBucketIndex(d time.Duration) int {
	if d <= 0 {
		return 0
	}
	for i, edgeMS := range latencyBucketLE {
		if d <= time.Duration(edgeMS)*time.Millisecond {
			return i
		}
	}
	return LatencyBuckets - 1
}

// msFromDuration matches the non-negative-milliseconds convention used
// elsewhere for these events: a duration that somehow went negative (a stale
// snapshot value, a mocked clock in a test) reports as zero rather than as a
// wraparound-looking huge number.
func msFromDuration(d time.Duration) int64 {
	if d <= 0 {
		return 0
	}
	return d.Milliseconds()
}

// TierLatency is the wire shape of one histogram: how many real observations,
// their summed worker time, and the bucket counts. JSON tags are the shape a
// consumer parses.
type TierLatency struct {
	Samples  int64                 `json:"samples"`
	WorkerMS int64                 `json:"worker_ms"`
	Hist     [LatencyBuckets]int64 `json:"hist"`
}

// latencyHist is the concurrent-safe accumulator behind one TierLatency.
// Plain atomics, not a mutex: every chunk worker observes independently and
// nothing here needs a consistent read until snapshot, which runs once after
// every worker has already finished.
type latencyHist struct {
	samples  atomic.Int64
	workerNS atomic.Int64
	buckets  [LatencyBuckets]atomic.Int64
}

func (h *latencyHist) observe(d time.Duration) {
	if d < 0 {
		d = 0
	}
	h.samples.Add(1)
	h.workerNS.Add(int64(d))
	h.buckets[latencyBucketIndex(d)].Add(1)
}

func (h *latencyHist) snapshot() TierLatency {
	var out TierLatency
	out.Samples = h.samples.Load()
	out.WorkerMS = h.workerNS.Load() / int64(time.Millisecond)
	for i := range h.buckets {
		out.Hist[i] = h.buckets[i].Load()
	}
	return out
}

// occupancy tracks the wall-clock UNION of "at least one worker is in this
// phase", not the sum of individual waits. Two workers waiting on a slot at
// the same time occupy it for one wall-clock interval, not two — which is
// exactly the distinction worker_ms cannot make on its own.
type occupancy struct {
	mu      sync.Mutex
	active  int
	since   time.Time
	totalNS int64
}

func (o *occupancy) enter(now time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.active == 0 {
		o.since = now
	}
	o.active++
}

func (o *occupancy) exit(now time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.active <= 0 {
		// Should not happen — every enter is paired with exactly one exit —
		// but an interval accounting bug here must never go negative or
		// panic; it would corrupt every materialize sharing the process.
		o.active = 0
		return
	}
	o.active--
	if o.active == 0 {
		if d := now.Sub(o.since); d > 0 {
			o.totalNS += int64(d)
		}
	}
}

// totalMS returns the accumulated union so far, INCLUDING an interval still
// open right now. A materialize that fails while a worker is mid-fetch must
// still report that time; waiting for a matching exit that will never come
// would under-report exactly the runs an operator most wants to see.
func (o *occupancy) totalMS() int64 {
	o.mu.Lock()
	defer o.mu.Unlock()
	total := o.totalNS
	if o.active > 0 {
		if open := time.Since(o.since); open > 0 {
			total += int64(open)
		}
	}
	if total < 0 {
		total = 0
	}
	return total / int64(time.Millisecond)
}

// l2Outcome classifies one L2 attempt. Zero value (l2None) means "no attempt
// was made" — either no cache is configured, or the chunk was already an L1
// hit and L2 was never consulted.
type l2Outcome uint8

const (
	l2None l2Outcome = iota
	l2Hit
	l2Miss
	l2Timeout
	l2Error
	l2Disabled
)

// classifyL2Err turns an L2 Get/GetVerified error into a fixed outcome.
// ErrUnsupported (regionalcache.ErrDisabled) means the host was never
// granted L2 at all — that must not count as an attempt, or a fleet with
// most hosts ungranted would report a fabricated L2 error rate. Order
// matters only in that ErrUnsupported is checked first: a disabled client
// never actually reaches the point of returning a miss or a timeout.
//
// The errors.Is(err, errors.ErrUnsupported) check is deliberately loose: it
// only guarantees "this error, as constructed by this codebase's disabled
// path, matches ErrUnsupported" — it does NOT guarantee "any error matching
// ErrUnsupported proves the host was never granted L2". Since Go 1.21,
// syscall.Errno.Is aliases ENOTSUP/EOPNOTSUPP/ENOSYS to errors.ErrUnsupported,
// so a genuine transport error of that shape (e.g. a url.Error wrapping a
// net.OpError wrapping an os.SyscallError for EOPNOTSUPP, or the stdlib's own
// http.ErrNotSupported) would also match here and get misclassified as
// l2Disabled instead of l2Error. This is a known, accepted imprecision, not a
// guarantee this function upholds: it is practically unreachable on a Linux
// TCP client talking to regionalcache (there is no local syscall boundary in
// that path that would surface ENOTSUP/EOPNOTSUPP/ENOSYS), and this function
// exists purely for operational attribution, not correctness — a misfire
// here misattributes one histogram bucket, it never changes fetch behaviour.
func classifyL2Err(err error) l2Outcome {
	switch {
	case errors.Is(err, errors.ErrUnsupported):
		return l2Disabled
	case errors.Is(err, fs.ErrNotExist):
		return l2Miss
	case errors.Is(err, context.DeadlineExceeded):
		return l2Timeout
	default:
		return l2Error
	}
}

// fillOutcome classifies one attempt to populate L2 after an S3 hit. Zero
// value (fillNone) means the fill was never offered — no cache configured,
// or the chunk did not come from S3 in the first place.
type fillOutcome uint8

const (
	fillNone fillOutcome = iota
	fillAccepted
	fillDeclined
	fillDisabled
)

// classifyFillErr mirrors classifyL2Err for the write side: a disabled host
// is not a failed fill, it is a fill that could never have been offered.
// Everything else — a rejected write, a suppressed circuit, the fetch's own
// ctx already gone — is "declined": attempted, not taken.
func classifyFillErr(err error) fillOutcome {
	if errors.Is(err, errors.ErrUnsupported) {
		return fillDisabled
	}
	return fillDeclined
}

// fetchTrace is produced once by fetchChunkLeader and stored on the
// chunkFetchJob before its done channel closes. A follower that shares the
// leader's flight copies this value (the channel close is the happens-before
// edge) and sets coalesced=true; it never repeats the leader's L2/S3 work, so
// it must never repeat the leader's samples either.
type fetchTrace struct {
	l1Read      bool
	l2          l2Outcome
	l2Wait      time.Duration
	s3Attempts  uint8
	s3Errors    uint8
	s3Hedges    uint8 // hedged duplicate GETs started (hedge.go)
	s3HedgeWins uint8 // of those, how many answered first
	s3Wait      [chunkFetchTries]time.Duration
	trash       bool
	fill        fillOutcome
	coalesced   bool
	decodeWait  time.Duration // codec decode + sha256 verify of the bytes that served the chunk
	publishWait time.Duration // writing them into the local (L1) chunk cache
}

// Fixed outcome labels for MaterializeStats.Outcome. "fresh" and "coalesced"
// never reach doMaterialize, so they're set directly by materializeFrom;
// doMaterialize itself only ever produces "materialized" or "failed".
const (
	materializeOutcomeFresh        = "fresh"
	materializeOutcomeMaterialized = "materialized"
	materializeOutcomeCoalesced    = "coalesced"
	materializeOutcomeFailed       = "failed"
)

// MaterializeStats is the plain snapshot handed to an optional caller-owned
// out-param. Every field is a bounded count, byte total, or fixed-bucket
// histogram — never a sandbox id, org, sha, host, path, or raw error string,
// so it is safe to fold directly into a log line or an operational event.
type MaterializeStats struct {
	Outcome string `json:"outcome"` // "fresh" | "materialized" | "coalesced" | "failed"
	WallMS  int64  `json:"wall_ms"`
	Chunks  int64  `json:"chunks"`

	// Zeroed..Coalesced are per-materialization hit counters: a coalesced
	// follower that shares a leader's chunk counts here (see consume), so
	// L2Hit/S3Hit measure how many chunk *slots* in this materialize were
	// served from each tier, including ones a follower never itself
	// requested. A manifest that repeats one SHA at two offsets can
	// therefore report L2Hit/S3Hit greater than L2Attempts/S3Attempts below
	// — that is by design, not an accounting bug (see consume's coalesced
	// early-return). Contrast with L2Attempts..S3Errors and the SlotWait/
	// L2Get/S3Get/Fetch histograms further down, which are per-request:
	// only the leader that actually made the call records into them, so a
	// coalesced follower is invisible there. To recover the leader-only L2
	// hit count implied by the per-request counters (e.g. to sanity-check
	// L2Hit against real request volume), derive it rather than reading
	// L2Hit directly: L2Get.Samples - L2Misses - L2Timeouts - L2Errors.
	Zeroed    int64 `json:"zeroed"`
	L1Clone   int64 `json:"l1_clone"`
	L1Read    int64 `json:"l1_read"`
	L2Hit     int64 `json:"l2_hit"`
	S3Hit     int64 `json:"s3_hit"`
	TrashHit  int64 `json:"trash_hit"`
	Coalesced int64 `json:"coalesced"`

	Cloned int64 `json:"cloned"`
	Copied int64 `json:"copied"`

	BytesL2    int64 `json:"bytes_l2"`
	BytesS3    int64 `json:"bytes_s3"`
	BytesTrash int64 `json:"bytes_trash"`

	// L2Attempts counts real L2 requests the leader actually sent — see the
	// per-materialization-vs-per-request note on L2Hit above. It is also
	// inflated by circuit-breaker behaviour: regionalcache.Client.GetVerified
	// returns ErrUnavailable without sending anything when the endpoint
	// breaker is open, classifyL2Err maps that to l2Error, and consume counts
	// it as both an attempt and an error. During an L2 brown-out, L2Attempts
	// and L2Errors therefore measure breaker-open time as much as real
	// request volume. The tell: those breaker-skip errors land in L2Get's
	// near-zero-latency bucket (no request was ever sent), so a spike in
	// L2Errors concentrated at <=1ms is breaker state, not the remote
	// failing real requests.
	L2Attempts int64 `json:"l2_attempts"`
	L2Misses   int64 `json:"l2_misses"`
	L2Timeouts int64 `json:"l2_timeouts"`
	L2Errors   int64 `json:"l2_errors"`
	L2Disabled int64 `json:"l2_disabled"`

	// S3Attempts counts live-key GETs including retries; the quarantine GET
	// on the trash fallback path is deliberately not counted here (rare,
	// diagnostic, not a tier whose latency this exists to track).
	S3Attempts int64 `json:"s3_attempts"`
	S3Errors   int64 `json:"s3_errors"`
	// S3Hedges counts hedged duplicate chunk GETs (hedge.go); S3HedgeWins how
	// many of them answered before the original.
	S3Hedges    int64 `json:"s3_hedges"`
	S3HedgeWins int64 `json:"s3_hedge_wins"`

	FillOffered  int64 `json:"fill_offered"`
	FillAccepted int64 `json:"fill_accepted"`
	FillDeclined int64 `json:"fill_declined"`
	FillDisabled int64 `json:"fill_disabled"`

	SlotWait TierLatency `json:"slot_wait"`
	L2Get    TierLatency `json:"l2_get"`
	S3Get    TierLatency `json:"s3_get"`
	Fetch    TierLatency `json:"fetch"`
	// Decode/Publish: per remote-served chunk, recorded by the leader only (a
	// coalesced follower did neither). Place: per chunk assembled from fetched
	// bytes (clone from the just-published cache file, else pwrite).
	Decode  TierLatency `json:"decode"`
	Publish TierLatency `json:"publish"`
	Place   TierLatency `json:"place"`

	SlotOccupiedMS  int64 `json:"slot_occupied_ms"`
	FetchOccupiedMS int64 `json:"fetch_occupied_ms"`
}

// materializeCounters is the concurrent-safe accumulator owned by exactly one
// doMaterialize call. Every field is written by chunk-worker goroutines and
// read once, after wg.Wait(), when the call's defer snapshots it — so plain
// atomics are enough; nothing here needs a lock across fields.
type materializeCounters struct {
	// chunks is set once, before any worker starts, and read only after
	// wg.Wait() — safe without atomics under that happens-before ordering.
	chunks int64

	zeroed, l1Clone, l1Read, l2Hit, s3Hit, trashHit, coalesced atomic.Int64
	cloned, copied                                             atomic.Int64
	bytesL2, bytesS3, bytesTrash                               atomic.Int64

	l2Attempts, l2Misses, l2Timeouts, l2Errors, l2Disabled atomic.Int64
	s3Attempts, s3Errors                                   atomic.Int64
	s3Hedges, s3HedgeWins                                  atomic.Int64
	fillOffered, fillAccepted, fillDeclined, fillDisabled  atomic.Int64

	slotWait, l2Get, s3Get, fetch latencyHist
	decode, publish, place        latencyHist
	slotOcc, fetchOcc             occupancy
}

// localHits mirrors the existing local_hit log field: an L1 clone and an L1
// read are both "no remote tier touched", the only distinction the old log
// line ever made.
func (c *materializeCounters) localHits() int64 {
	return c.l1Clone.Load() + c.l1Read.Load()
}

// bytesFetched mirrors the existing bytes_fetched log field: bytes that
// crossed the network from ANY remote tier.
func (c *materializeCounters) bytesFetched() int64 {
	return c.bytesL2.Load() + c.bytesS3.Load() + c.bytesTrash.Load()
}

// consume attributes ONE fetchChunkTraced result to this materialize.
//
// A coalesced follower shares the leader's bytes and genuinely waited on the
// leader's request, so it counts toward the source hit, the bytes, and its
// own fetch-latency sample (it really did observe that wall-clock wait) —
// but not toward attempts, L2/S3 histogram samples, or fill outcome, because
// it made none of those requests. Recording those a second time per follower
// would multiply the fleet's real request count by however many templates
// happened to share the chunk.
func (c *materializeCounters) consume(source ChunkSource, tr fetchTrace, n int, fetchDur time.Duration) {
	switch source {
	case ChunkSourceL2:
		c.l2Hit.Add(1)
		c.bytesL2.Add(int64(n))
	case ChunkSourceS3:
		c.s3Hit.Add(1)
		c.bytesS3.Add(int64(n))
	case ChunkSourceTrash:
		c.trashHit.Add(1)
		c.bytesTrash.Add(int64(n))
	default: // ChunkSourceL1
		c.l1Read.Add(1)
	}
	c.fetch.observe(fetchDur)

	if tr.coalesced {
		c.coalesced.Add(1)
		return
	}

	switch tr.l2 {
	case l2Hit:
		c.l2Attempts.Add(1)
		c.l2Get.observe(tr.l2Wait)
	case l2Miss:
		c.l2Attempts.Add(1)
		c.l2Misses.Add(1)
		c.l2Get.observe(tr.l2Wait)
	case l2Timeout:
		c.l2Attempts.Add(1)
		c.l2Timeouts.Add(1)
		c.l2Get.observe(tr.l2Wait)
	case l2Error:
		c.l2Attempts.Add(1)
		c.l2Errors.Add(1)
		c.l2Get.observe(tr.l2Wait)
	case l2Disabled:
		// Not an attempt: the host was never granted L2, so it never sent a
		// request at all. Counting this as an attempt+error would make the
		// fleet-wide L2 error rate reflect grant coverage, not L2 health.
		c.l2Disabled.Add(1)
	case l2None:
		// No cache configured, or L1 already served the chunk.
	}

	for i := 0; i < int(tr.s3Attempts); i++ {
		c.s3Attempts.Add(1)
		c.s3Get.observe(tr.s3Wait[i])
	}
	c.s3Errors.Add(int64(tr.s3Errors))
	if tr.decodeWait > 0 {
		c.decode.observe(tr.decodeWait)
	}
	if tr.publishWait > 0 {
		c.publish.observe(tr.publishWait)
	}
	c.s3Hedges.Add(int64(tr.s3Hedges))
	c.s3HedgeWins.Add(int64(tr.s3HedgeWins))

	switch tr.fill {
	case fillAccepted:
		c.fillOffered.Add(1)
		c.fillAccepted.Add(1)
	case fillDeclined:
		c.fillOffered.Add(1)
		c.fillDeclined.Add(1)
	case fillDisabled:
		c.fillOffered.Add(1)
		c.fillDisabled.Add(1)
	case fillNone:
		// No cache configured, or the chunk didn't come from S3.
	}
}

// snapshot copies every counter into the plain wire struct. Called exactly
// once per materialize, from the doMaterialize defer, after wg.Wait() — so
// every Load() below observes a value no worker will ever change again.
func (c *materializeCounters) snapshot(outcome string, wall time.Duration) MaterializeStats {
	return MaterializeStats{
		Outcome: outcome,
		WallMS:  msFromDuration(wall),
		Chunks:  c.chunks,

		Zeroed:    c.zeroed.Load(),
		L1Clone:   c.l1Clone.Load(),
		L1Read:    c.l1Read.Load(),
		L2Hit:     c.l2Hit.Load(),
		S3Hit:     c.s3Hit.Load(),
		TrashHit:  c.trashHit.Load(),
		Coalesced: c.coalesced.Load(),

		Cloned: c.cloned.Load(),
		Copied: c.copied.Load(),

		BytesL2:    c.bytesL2.Load(),
		BytesS3:    c.bytesS3.Load(),
		BytesTrash: c.bytesTrash.Load(),

		L2Attempts: c.l2Attempts.Load(),
		L2Misses:   c.l2Misses.Load(),
		L2Timeouts: c.l2Timeouts.Load(),
		L2Errors:   c.l2Errors.Load(),
		L2Disabled: c.l2Disabled.Load(),

		S3Attempts:  c.s3Attempts.Load(),
		S3Errors:    c.s3Errors.Load(),
		S3Hedges:    c.s3Hedges.Load(),
		S3HedgeWins: c.s3HedgeWins.Load(),

		FillOffered:  c.fillOffered.Load(),
		FillAccepted: c.fillAccepted.Load(),
		FillDeclined: c.fillDeclined.Load(),
		FillDisabled: c.fillDisabled.Load(),

		SlotWait: c.slotWait.snapshot(),
		L2Get:    c.l2Get.snapshot(),
		S3Get:    c.s3Get.snapshot(),
		Fetch:    c.fetch.snapshot(),
		Decode:   c.decode.snapshot(),
		Publish:  c.publish.snapshot(),
		Place:    c.place.snapshot(),

		SlotOccupiedMS:  c.slotOcc.totalMS(),
		FetchOccupiedMS: c.fetchOcc.totalMS(),
	}
}

// TierTotals is the process-lifetime sum of every doMaterialize's counters:
// where this host's chunks have come from since the agent started. It rides
// the heartbeat as cumulative values rather than deltas, so a dropped beat
// loses nothing; the CP diffs consecutive beats and pairs them with
// agentInstanceId to recognise a restart (every field returns to zero).
//
// The chunk-source fields (L1, L2, S3, Trash, Zeroed) count chunk SLOTS, so a
// coalesced follower counts toward the tier its leader fetched from. The
// L2*/S3* request fields count real requests only — derive L2 hits as
// L2Attempts - L2Misses - L2Timeouts - L2Errors, never from L2 (see the
// L2Hit note on MaterializeStats).
//
// Failed materializes are included: the L2 timeouts that push a chunk to S3
// are most visible exactly there. The chunk warmer calls fetchChunk directly
// and never goes through a materialize, so its reads are not in here.
type TierTotals struct {
	Materializes int64 `json:"materializes"`

	L1     int64 `json:"l1"`
	L2     int64 `json:"l2"`
	S3     int64 `json:"s3"`
	Trash  int64 `json:"trash"`
	Zeroed int64 `json:"zeroed"`

	L2Attempts int64 `json:"l2Attempts"`
	L2Misses   int64 `json:"l2Misses"`
	L2Timeouts int64 `json:"l2Timeouts"`
	L2Errors   int64 `json:"l2Errors"`
	S3Attempts int64 `json:"s3Attempts"`
	S3Errors   int64 `json:"s3Errors"`

	BytesL2    int64 `json:"bytesL2"`
	BytesS3    int64 `json:"bytesS3"`
	BytesTrash int64 `json:"bytesTrash"`

	// Chunk slots served from L2 and S3 by chunk class. Other classes
	// (volume, unlabelled) are in the totals above only.
	L2Template   int64 `json:"l2Template"`
	S3Template   int64 `json:"s3Template"`
	L2SnapMem    int64 `json:"l2SnapMem"`
	S3SnapMem    int64 `json:"s3SnapMem"`
	L2SnapRootfs int64 `json:"l2SnapRootfs"`
	S3SnapRootfs int64 `json:"s3SnapRootfs"`
	// S3 chunk slots by the operation that paid for them (chunkclass.Cause*).
	S3Create  int64 `json:"s3Create"`
	S3Resume  int64 `json:"s3Resume"`
	S3Fetch   int64 `json:"s3Fetch"`
	S3Prewarm int64 `json:"s3Prewarm"`
	S3Warm    int64 `json:"s3Warm"`
	S3Other   int64 `json:"s3Other"`
	// S3 chunk slots of snapshots by how long ago the snapshot was uploaded.
	S3SnapUnder1d int64 `json:"s3SnapUnder1d"`
	S3Snap1To3d   int64 `json:"s3Snap1To3d"`
	S3SnapOver3d  int64 `json:"s3SnapOver3d"`
}

var tierTotals struct {
	materializes                                                     atomic.Int64
	l1, l2, s3, trash, zeroed                                        atomic.Int64
	l2Attempts, l2Misses, l2Timeouts, l2Errors, s3Attempts, s3Errors atomic.Int64
	bytesL2, bytesS3, bytesTrash                                     atomic.Int64

	l2Template, s3Template, l2SnapMem, s3SnapMem, l2SnapRootfs, s3SnapRootfs atomic.Int64
	s3Create, s3Resume, s3Fetch, s3Prewarm, s3Warm, s3Other                  atomic.Int64
	s3SnapUnder1d, s3Snap1To3d, s3SnapOver3d                                 atomic.Int64
}

// addToTotals folds one finished materialize into the process totals. Called
// once per doMaterialize, from its defer, after wg.Wait() — a handful of
// atomic adds per materialize, never per chunk.
func (c *materializeCounters) addToTotals(l chunkclass.Labels) {
	l2, s3 := c.l2Hit.Load(), c.s3Hit.Load()
	switch l.Class {
	case chunkclass.Template:
		tierTotals.l2Template.Add(l2)
		tierTotals.s3Template.Add(s3)
	case chunkclass.SnapMem:
		tierTotals.l2SnapMem.Add(l2)
		tierTotals.s3SnapMem.Add(s3)
	case chunkclass.SnapRootfs:
		tierTotals.l2SnapRootfs.Add(l2)
		tierTotals.s3SnapRootfs.Add(s3)
	}
	switch l.Cause {
	case chunkclass.CauseCreate:
		tierTotals.s3Create.Add(s3)
	case chunkclass.CauseResume:
		tierTotals.s3Resume.Add(s3)
	case chunkclass.CauseFetch:
		tierTotals.s3Fetch.Add(s3)
	case chunkclass.CausePrewarm:
		tierTotals.s3Prewarm.Add(s3)
	case chunkclass.CauseWarm:
		tierTotals.s3Warm.Add(s3)
	default:
		tierTotals.s3Other.Add(s3)
	}
	if l.Class == chunkclass.SnapMem || l.Class == chunkclass.SnapRootfs {
		switch age := l.SnapshotAge; {
		case age <= 0:
		case age < 24*time.Hour:
			tierTotals.s3SnapUnder1d.Add(s3)
		case age < 72*time.Hour:
			tierTotals.s3Snap1To3d.Add(s3)
		default:
			tierTotals.s3SnapOver3d.Add(s3)
		}
	}
	tierTotals.materializes.Add(1)
	tierTotals.l1.Add(c.localHits())
	tierTotals.l2.Add(c.l2Hit.Load())
	tierTotals.s3.Add(c.s3Hit.Load())
	tierTotals.trash.Add(c.trashHit.Load())
	tierTotals.zeroed.Add(c.zeroed.Load())
	tierTotals.l2Attempts.Add(c.l2Attempts.Load())
	tierTotals.l2Misses.Add(c.l2Misses.Load())
	tierTotals.l2Timeouts.Add(c.l2Timeouts.Load())
	tierTotals.l2Errors.Add(c.l2Errors.Load())
	tierTotals.s3Attempts.Add(c.s3Attempts.Load())
	tierTotals.s3Errors.Add(c.s3Errors.Load())
	tierTotals.bytesL2.Add(c.bytesL2.Load())
	tierTotals.bytesS3.Add(c.bytesS3.Load())
	tierTotals.bytesTrash.Add(c.bytesTrash.Load())
}

// TierTotalsSnapshot reads the process totals. Fields are loaded one at a
// time, so a snapshot taken while a materialize is folding in can be split
// across it; the next snapshot includes the rest, and cumulative consumers
// never see a value go backwards.
func TierTotalsSnapshot() TierTotals {
	return TierTotals{
		Materializes: tierTotals.materializes.Load(),
		L1:           tierTotals.l1.Load(),
		L2:           tierTotals.l2.Load(),
		S3:           tierTotals.s3.Load(),
		Trash:        tierTotals.trash.Load(),
		Zeroed:       tierTotals.zeroed.Load(),
		L2Attempts:   tierTotals.l2Attempts.Load(),
		L2Misses:     tierTotals.l2Misses.Load(),
		L2Timeouts:   tierTotals.l2Timeouts.Load(),
		L2Errors:     tierTotals.l2Errors.Load(),
		S3Attempts:   tierTotals.s3Attempts.Load(),
		S3Errors:     tierTotals.s3Errors.Load(),
		BytesL2:      tierTotals.bytesL2.Load(),
		BytesS3:      tierTotals.bytesS3.Load(),
		BytesTrash:   tierTotals.bytesTrash.Load(),

		L2Template:   tierTotals.l2Template.Load(),
		S3Template:   tierTotals.s3Template.Load(),
		L2SnapMem:    tierTotals.l2SnapMem.Load(),
		S3SnapMem:    tierTotals.s3SnapMem.Load(),
		L2SnapRootfs: tierTotals.l2SnapRootfs.Load(),
		S3SnapRootfs: tierTotals.s3SnapRootfs.Load(),

		S3Create:  tierTotals.s3Create.Load(),
		S3Resume:  tierTotals.s3Resume.Load(),
		S3Fetch:   tierTotals.s3Fetch.Load(),
		S3Prewarm: tierTotals.s3Prewarm.Load(),
		S3Warm:    tierTotals.s3Warm.Load(),
		S3Other:   tierTotals.s3Other.Load(),

		S3SnapUnder1d: tierTotals.s3SnapUnder1d.Load(),
		S3Snap1To3d:   tierTotals.s3Snap1To3d.Load(),
		S3SnapOver3d:  tierTotals.s3SnapOver3d.Load(),
	}
}
