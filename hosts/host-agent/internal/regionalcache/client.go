package regionalcache

import (
	"bytes"
	"context"
	crand "crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"math/rand"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

const (
	// Regional cache is an optional accelerator. A slow node must lose the
	// race quickly enough that falling through to authoritative S3 does not
	// become a new cold-resume tail.
	defaultRequestTimeout = 200 * time.Millisecond
	defaultSlowThreshold  = 100 * time.Millisecond
	defaultFillTimeout    = 2 * time.Second
	defaultMaxBlobBytes   = 2 << 20
	// Refills after an S3 read are queued, not written inline, so a restore
	// never waits on the cache. The queue has to hold a burst: one memory
	// restore of a snapshot the cache has lost pulls ~2,000 chunks from S3 in
	// a few seconds, and at 64 MiB with 2 workers prod dropped 29-64% of those
	// refills, so the next host to resume the same snapshot read S3 again.
	defaultFillQueue      = 1024
	defaultFillQueueBytes = int64(256 << 20)
	// Workers default to the per-node write bound times the number of nodes
	// (see NewClient), so the queue drains as fast as the nodes may be written
	// and scales with the ring instead of a fleet-sized constant. A worker
	// past a node's bound only waits for a slot inside its fill budget.
	maxDefaultFillWorkers = 64
	// A read asks the chunk's owner, then its runner-up. Rendezvous hashing
	// moves a chunk only when the ring changes, and every single change leaves
	// the chunk's previous owner in second place: a node that joins takes keys
	// whose old owner is now second, and a node that drops out (a missed
	// heartbeat window, a depool) hands its keys to their second, which is where
	// fills land until it returns. With one owner, every such change strands
	// the warm copy on a node no host asks, and the region reads S3 until the
	// new owner refills from scratch. The second probe costs one extra 404 on a
	// genuine miss, and only after the owner has answered one.
	defaultMaxReadNodes = 2
	// Eight 1 MiB reads fit inside the 100 ms slow-response budget even on
	// the minimum supported 1 Gbps cache-node link. Without client admission,
	// a normal 64-wide materialize burst makes every otherwise healthy request
	// on that link appear slow, opens the breaker, and needlessly falls to S3.
	defaultReadsPerEndpoint = 8
	// Producer writes get the same per-endpoint admission bound as reads, and
	// for the same reason. Without one, PutProducer fanned out as wide as the
	// upload workers (PT_CAS_PARALLELISM is 64 on a compute host), so a single
	// host could hold 64 concurrent writes against one node — while its reads,
	// which matter far more, were politely limited to eight. Eight is not a
	// throughput ceiling here: fills wait for a slot within their existing
	// write budget. Dropping immediately discards fresh chunks just because
	// healthy upload workers briefly outnumber the slots.
	defaultProducerWritesPerEndpoint = 8
	defaultOpenAfter                 = 3
	defaultOpenFor                   = 30 * time.Second
	defaultFillOpenFor               = 30 * time.Second
	// A node that refuses admission is busy, not broken. It answers with
	// Retry-After: 1, so honour exactly that instead of standing the whole
	// endpoint down for the full capacity window — a single refusal used to
	// silence every fill for 30 s, turning a modest refusal rate into a far
	// larger share of writes that were never even attempted.
	defaultFillRefusalOpenFor = 1 * time.Second
	// A node that runs past our write budget is the same "busy" condition as a
	// 503, detected one hop earlier, so it earns the same short stand-down. It
	// still has to happen defaultOpenAfter times in a row to earn one at all:
	// an isolated slow chunk says nothing about the endpoint, and opening a
	// window on it would cost every chunk behind it in the same burst.
	defaultFillSlowOpenFor = 1 * time.Second
	// A read that runs past RequestTimeout is the same busy condition on the
	// read side, and it gets the same short window. PROD 2026-10-15: both nodes
	// slowed under GC pressure, three timeouts stood each endpoint down for
	// defaultOpenFor, and ~72k timeouts became ~10.9M reads sent straight to S3
	// while the nodes still answered most requests in time. A node we cannot
	// reach at all still earns the full window, and one whose every probe
	// times out backs off to it (see endpointState.slowOpens).
	defaultReadSlowOpenFor = 1 * time.Second
	// Every suppression window above is a fixed duration, and a fleet of hosts
	// that all back off for exactly the same interval comes back at exactly the
	// same instant. The node refuses the resulting wall, every host opens an
	// identical window again, and the refuse/release sawtooth gets sharper with
	// every host added — the classic synchronised-retry failure, arrived at
	// without anyone configuring anything.
	//
	// Each window is therefore spread by +/-30% per client. This is a property
	// of correct backoff, not a policy an operator should be tuning, so it is a
	// build constant with no env var behind it.
	windowJitterFraction = 0.3
)

// fillFailureClass separates "this endpoint is unhealthy" from "this endpoint
// is momentarily busy" from "this particular chunk was unacceptable". Only the
// first two say anything about the endpoint, and they deserve very different
// suppression windows.
type fillFailureClass int

const (
	// fillFailureTransport is a dial/timeout/reset or an unexpected 5xx. It is
	// the only class that accumulates toward the consecutive-failure threshold,
	// mirroring the foreground read circuit.
	fillFailureTransport fillFailureClass = iota
	// fillFailureAdmission is a refusal to start work now (HTTP 503/429).
	fillFailureAdmission
	// fillFailureSlow is a write the endpoint did not complete inside our own
	// budget. Like transport it accumulates toward the consecutive threshold,
	// because one slow chunk is noise; unlike transport it then opens only the
	// short busy window, because "slow" and "refusing" are the same condition.
	fillFailureSlow
	// fillFailureCapacity is HTTP 507: the node is full. Other chunks will not
	// fare better, so back off for the full window immediately.
	fillFailureCapacity
	// fillFailureDown is a node that answered it is not serving (a 503
	// without Retry-After). Back off for the full window immediately, like
	// capacity: waiting a second does not bring it back.
	fillFailureDown
	// fillFailureChunk is a per-chunk rejection (400/413/415/422). The endpoint
	// is healthy and the next chunk may well be accepted, so open no window.
	fillFailureChunk
)

// classifyFillRequestErr maps a failed fill *request* to its suppression class,
// and says whether the endpoint should be blamed for it at all.
//
// The distinction that matters is between an endpoint we could not reach and an
// endpoint that simply did not finish inside our own write budget. A node that
// runs past FillTimeout is busy, which is the same condition it reports
// explicitly as 503 + Retry-After: 1 — the difference is only whether we or it
// noticed first. Charging that to the transport class stood the whole endpoint
// down for defaultFillOpenFor after defaultOpenAfter of them, so three slow
// writes silenced every fill for the next 30 s. A producer publishing a memory
// snapshot emits thousands of chunks over tens of seconds, so one such window
// swallowed a contiguous slice of a single sandbox's dump and left those chunks
// out of the region for good.
//
// Treating the timeout as its own short-window class is safe because a node that is reachable
// but genuinely wedged fails its *reads* too, and availableForFill already
// honours the read circuit — so the long stand-down still happens, just on the
// evidence that actually implies it.
//
// A caller that walked away teaches us nothing about the endpoint, so it is not
// blamed at all.
func classifyFillRequestErr(parent context.Context, err error) (fillFailureClass, bool) {
	if parent.Err() != nil {
		return 0, false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fillFailureSlow, true
	}
	return fillFailureTransport, true
}

// classifyFillStatus maps a cache-node response to its suppression class.
// 401/403 are deliberately not fillFailureChunk: an expired or wrong grant is
// endpoint-level health, not a property of the chunk, and must be allowed to
// accumulate toward the consecutive-failure threshold rather than let a whole
// producer burst hammer a node that will reject every single request.
func classifyFillStatus(status int) fillFailureClass {
	switch {
	case status == http.StatusInsufficientStorage:
		return fillFailureCapacity
	case status == http.StatusServiceUnavailable, status == http.StatusTooManyRequests:
		return fillFailureAdmission
	case status == http.StatusUnauthorized, status == http.StatusForbidden:
		return fillFailureTransport
	case status >= 400 && status < 500:
		return fillFailureChunk
	default:
		return fillFailureTransport
	}
}

var (
	// ErrDisabled is dependency-neutral for the same reason as ErrMiss below: a
	// host the CP has never granted returns this from every call, and the CAS
	// materializer needs to tell "not attempted" from "attempted and failed"
	// without importing this package. errors.ErrUnsupported is Go's stdlib
	// sentinel for exactly that shape of condition.
	ErrDisabled = fmt.Errorf("regional cache disabled: %w", errors.ErrUnsupported)
	// ErrMiss is dependency-neutral so the CAS materializer can recognize a
	// normal miss without importing this package (and this package need not
	// import cas). It is intentionally compatible with fs.ErrNotExist.
	ErrMiss        = fs.ErrNotExist
	ErrQueueFull   = errors.New("regional cache fill queue full")
	ErrUnavailable = errors.New("regional cache unavailable")
	// errFillSuppressed is the ErrUnavailable returned when a fill was never
	// attempted because the endpoint's write (or read) circuit is open. Callers
	// separate it from an attempted-and-failed write so FillErrors keeps
	// meaning "we tried and the node did not take it".
	errFillSuppressed = fmt.Errorf("%w: fill suppressed", ErrUnavailable)
)

// Endpoint is one disposable cache worker. Weight is relative capacity; a
// worker with twice the usable bytes should normally receive weight 2. Pins
// is the accepted SPKI set for this endpoint's TLS leaf certificate; empty is
// only legal for a plain-HTTP endpoint (validateHostEndpointTransport already
// restricts that to loopback), because there is no other transport where "no
// pin" can mean anything but "don't verify" — see pinnedTLSConfig.
type Endpoint struct {
	URL    string
	Weight float64
	Pins   []SPKIPin
}

// Config intentionally contains no S3 credentials. Regional cache workers are
// disposable accelerators and must never become an origin or durability tier.
type Config struct {
	Endpoints      []Endpoint
	BearerToken    string
	HostID         string
	RequestTimeout time.Duration
	FillTimeout    time.Duration
	MaxBlobBytes   int64
	FillQueue      int
	FillQueueBytes int64
	FillWorkers    int
	MaxReadNodes   int
	// MaxConcurrentReadsPerEndpoint bounds this client's active HTTP GETs to a
	// single node. Waiting still consumes the caller's outer L2 budget, so an
	// overloaded accelerator fails open without manufacturing breaker failures.
	MaxConcurrentReadsPerEndpoint int
	// MaxConcurrentProducerWritesPerEndpoint is the read bound's counterpart for
	// fills. Admission and transfer share FillTimeout; a fill that exhausts its
	// admission budget is suppressed without marking the endpoint unhealthy.
	MaxConcurrentProducerWritesPerEndpoint int
	// jitterSource replaces the per-client random source that spreads
	// suppression windows. Unexported on purpose: it is a determinism hook for
	// this package's tests, never an operator knob.
	jitterSource  rand.Source
	OpenAfter     int
	OpenFor       time.Duration
	SlowThreshold time.Duration
	HTTPClient    *http.Client
	// Class is sent as X-Platinum-Cache-Class on every request ("" for
	// template chunks, VolCacheClass for volume blocks).
	Class string
}

type endpointState struct {
	base   *url.URL
	weight float64
	reads  chan struct{}
	// writes is the fill-side counterpart of reads. Acquired without waiting:
	// a queued fill would only convert this host's over-eagerness into latency
	// somewhere else, and the bytes are already durable in S3.
	writes chan struct{}
	// httpClient is non-nil only for a pinned endpoint (see pinnedHTTPClient
	// in pin.go). It carries a private *http.Transport whose TLSClientConfig
	// trusts nothing but this endpoint's own SPKI set — deliberately never a
	// shared tls.Config looked up by address, because a lookup miss on that
	// shape fails open to whatever the zero-value entry verifies with. nil
	// means "use the Client-wide cfg.HTTPClient", the legacy CA-pinned path.
	httpClient *http.Client

	// pinCaps is what the node's pins support (pinCapHolder, pinCapExtend),
	// from its last answer to a pin request.
	pinCaps atomic.Uint32

	mu        sync.Mutex
	failures  int
	openUntil time.Time
	probing   bool
	// slowOpens counts consecutive slow windows with no answered read between
	// them. Each doubles the next slow window up to the full openFor, so a node
	// that is merely slow keeps the short window while one that stopped
	// answering altogether (its pooled connections time out rather than
	// refuse) backs off to the full window within about that long.
	slowOpens int
	// readOpenSlow: the open read circuit is a slow window, not a node
	// that failed (a pinned write waits a short one out: pinWait).
	readOpenSlow bool
	// Fill failures have their own suppression window. A full or write-broken
	// cache node must not poison its healthy read circuit, but producers also
	// must not pay one timeout for every chunk after a node stops accepting PUTs.
	fillOpenUntil time.Time
	// fillOpenBusy: the open fill window is a busy one (a refusal or a slow
	// write), which a pinned write waits out; else the node is down or full.
	fillOpenBusy bool
	// pins paces this host's pinned writes to the node (pinpace.go). They
	// do not share writes with the best-effort fills.
	pins *pinGate
	// pinSilentAt is when a pinned write to a node that has answered no
	// write since last went without an answer; pinDownUntil is the stand-down
	// the next one opens (notePinSilent). Any answer to a write clears both.
	pinSilentAt  time.Time
	pinDownUntil time.Time
	// fillFailures counts consecutive transport- and slow-class fill failures,
	// so a healthy node is not stood down by one unlucky reset or one slow
	// chunk — the same rule the foreground read circuit has always used. The
	// two classes share the counter because both are endpoint health; they
	// differ only in how long the window they eventually open lasts. Admission
	// and capacity refusals carry their own explicit windows and never
	// accumulate here.
	fillFailures int
}

// acquireRead admits ordinary closed-state reads and exactly one half-open
// probe after the open interval. Without the probe bit, a burst of resumes
// would all stampede a recovering node at the same instant.
func (e *endpointState) acquireRead(now time.Time) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if now.Before(e.openUntil) {
		return false
	}
	if !e.openUntil.IsZero() {
		if e.probing {
			return false
		}
		e.probing = true
	}
	return true
}

// availableForFill keeps disposable background writes from consuming the
// single half-open recovery probe reserved for foreground resume reads.
//
// An EXPIRED read window admits fills. This used to require openUntil.IsZero(),
// i.e. "a read has proven the node healthy since it last failed" — but only a
// foreground read can zero it, and a producer-heavy host can go hours without
// one. PROD 2026-08-21 (ams-3): the read circuit opened during a network
// outage, the outage was fixed, and every fill stayed suppressed for the rest
// of the agent's life because no restore ever came to run the probe — the
// producer path could not heal itself by construction. Fills carry their own
// circuit (fillOpenUntil/fillFailures), so if the node is still bad the first
// post-window fill re-suppresses them within one failure window; what they must
// never do is wait on read traffic that may never arrive. A genuinely open
// window and an in-flight read probe still suppress, as before.
func (e *endpointState) availableForFill(now time.Time) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return !now.Before(e.openUntil) && !e.probing && !now.Before(e.fillOpenUntil)
}

// client returns this endpoint's own pinned http.Client when it has one,
// otherwise the Client-wide fallback. Kept on endpointState rather than
// resolved once and cached elsewhere so there is exactly one place that
// decides "pinned or shared" per request.
func (e *endpointState) client(fallback *http.Client) *http.Client {
	if e.httpClient != nil {
		return e.httpClient
	}
	return fallback
}

func (e *endpointState) fillSuccess() {
	e.mu.Lock()
	e.fillOpenUntil = time.Time{}
	e.fillFailures = 0
	e.mu.Unlock()
}

// fillFailure opens the write-only suppression window sized to what actually
// went wrong. openAfter is the same consecutive-failure threshold the read
// circuit uses and applies only to the transport class. window spreads each
// nominal duration so a fleet does not retry in lockstep; see
// windowJitterFraction.
func (e *endpointState) fillFailure(now time.Time, class fillFailureClass, openAfter int, window func(time.Duration) time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	switch class {
	case fillFailureChunk:
		// The node is fine; this chunk was not. Suppressing here would let one
		// malformed object stop every unrelated write to a healthy endpoint.
		return
	case fillFailureCapacity, fillFailureDown:
		e.fillOpenUntil = now.Add(window(defaultFillOpenFor))
		e.fillOpenBusy = false
	case fillFailureAdmission:
		if until := now.Add(window(defaultFillRefusalOpenFor)); until.After(e.fillOpenUntil) {
			e.fillOpenUntil, e.fillOpenBusy = until, true
		}
	case fillFailureSlow:
		e.fillFailures++
		if e.fillFailures >= openAfter {
			if until := now.Add(window(defaultFillSlowOpenFor)); until.After(e.fillOpenUntil) {
				e.fillOpenUntil, e.fillOpenBusy = until, true
			}
		}
	default:
		e.fillFailures++
		if e.fillFailures >= openAfter {
			e.fillOpenUntil = now.Add(window(defaultFillOpenFor))
			e.fillOpenBusy = false
		}
	}
}

// newWindowJitter returns a function that scales a nominal window by a uniform
// factor in [1-windowJitterFraction, 1+windowJitterFraction]. The source is
// per-client and never the math/rand global: a shared source would still be a
// shared source, and tests need a stream they can pin.
func newWindowJitter(src rand.Source) func(time.Duration) time.Duration {
	r := rand.New(src)
	var mu sync.Mutex
	return func(d time.Duration) time.Duration {
		if d <= 0 {
			return d
		}
		mu.Lock()
		f := r.Float64()
		mu.Unlock()
		return time.Duration(float64(d) * (1 - windowJitterFraction + 2*windowJitterFraction*f))
	}
}

// randomJitterSeed draws from the OS so two hosts booted by the same automation
// in the same second do not derive the same retry schedule — which is the exact
// synchronisation the jitter exists to break. A failed draw falls back to the
// clock rather than failing client construction: an unjittered window is the
// behaviour that shipped before this, not a fault.
func randomJitterSeed() int64 {
	var b [8]byte
	if _, err := crand.Read(b[:]); err != nil {
		return time.Now().UnixNano()
	}
	return int64(binary.BigEndian.Uint64(b[:]))
}

func (e *endpointState) success() {
	e.mu.Lock()
	e.failures = 0
	e.openUntil = time.Time{}
	e.probing = false
	e.slowOpens = 0
	e.mu.Unlock()
}

// abandoned returns a read the caller walked away from without judging the
// endpoint, freeing the half-open probe slot it may have held.
func (e *endpointState) abandoned() {
	e.mu.Lock()
	e.probing = false
	e.mu.Unlock()
}

// slowFailure is failure for a read that timed out: the window starts at base
// and doubles per consecutive slow window, capped at max.
func (e *endpointState) slowFailure(now time.Time, openAfter int, base, max time.Duration, window func(time.Duration) time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.failures++
	e.probing = false
	if e.failures < openAfter {
		return
	}
	d := base
	for i := 0; i < e.slowOpens && d < max; i++ {
		d *= 2
	}
	if d > max {
		d = max
	}
	e.slowOpens++
	e.openUntil = now.Add(window(d))
	e.readOpenSlow = true
}

func (e *endpointState) failure(now time.Time, openAfter int, openFor time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.failures++
	e.probing = false
	if e.failures >= openAfter {
		e.openUntil = now.Add(openFor)
		e.readOpenSlow = false
	}
}

type fillRequest struct {
	sha  string
	blob []byte
	// pinUntil (unix seconds, 0: none) asks the node to keep the object from
	// eviction until then.
	pinUntil int64
	// class is sent as the request's X-Platinum-Cache-Class ("" falls back to
	// the client's own class).
	class string
	// copy (0: the owner) writes to the copy-th node of the chunk's
	// rendezvous order instead of the owner, and never redirects.
	copy int
	// ownerOnly keeps the write on the chunk's owner even when the owner is
	// not taking writes. A read-repair sets it: its bytes came from the
	// runner-up, so the only useful destination is the owner.
	ownerOnly bool
}

// Metrics is a lock-free snapshot suitable for host heartbeat metadata and
// tests. It deliberately distinguishes misses from failures: a miss is normal,
// while a timeout/corrupt response is operationally actionable.
type Metrics struct {
	Hits           uint64
	Misses         uint64
	Errors         uint64
	CircuitSkips   uint64
	BytesRead      uint64
	FillsQueued    uint64
	FillsCoalesced uint64
	FillsStored    uint64
	FillsDropped   uint64
	FillErrors     uint64
	// FillTimeouts counts fills the endpoint did not complete inside the write
	// budget. They are a subset of FillErrors, broken out because a rising
	// timeout rate is the leading indicator of a node under write pressure and
	// is otherwise indistinguishable from a node that is refusing or unreachable.
	FillTimeouts uint64
	// FillsSuppressed counts fills that were never put on the wire because the
	// endpoint's write window (or its read circuit) was open. Kept apart from
	// FillErrors so an operator can tell "the node refused our writes" from
	// "we stopped offering them".
	FillsSuppressed uint64
	// PinWaits counts pinned writes that waited out a busy node (a refusal,
	// a slow write or its window) and asked again.
	PinWaits      uint64
	Corruptions   uint64
	SlowResponses uint64
	// RunnerUpHits counts reads the owner could not serve and its runner-up
	// did: the copies a ring change or an owner outage would otherwise have
	// sent to S3. A burst after a node joins or returns is expected; a steady
	// rate with a healthy owner means hosts disagree about the ring.
	// ReadRepairs is how many were queued back to the owner.
	RunnerUpHits uint64
	ReadRepairs  uint64
	// FillsRedirected counts fills written to the runner-up because the owner
	// was not taking writes.
	FillsRedirected uint64
	// SecondCopies counts template chunks also written to the runner-up;
	// SecondCopyErrors the ones that failed there.
	SecondCopies     uint64
	SecondCopyErrors uint64
}

type counters struct {
	hits, misses, errs, circuitSkips atomic.Uint64
	bytesRead                        atomic.Uint64
	fillsQueued, fillsCoalesced      atomic.Uint64
	fillsStored                      atomic.Uint64
	fillsDropped, fillErrs           atomic.Uint64
	fillTimeouts                     atomic.Uint64
	fillsSuppressed                  atomic.Uint64
	pinWaits                         atomic.Uint64
	corruptions, slowResponses       atomic.Uint64
	runnerUpHits, readRepairs        atomic.Uint64
	fillsRedirected                  atomic.Uint64
	secondCopies, secondCopyErrors   atomic.Uint64
}

// Client implements cas.EncodedChunkCache without importing the cas package.
// Get is bounded and synchronous; Put copies into a bounded background queue so
// a cache fill can never extend a sandbox resume's critical path.
type Client struct {
	endpoints      []*endpointState
	token          string
	tokenMu        sync.RWMutex
	hostID         string
	class          string
	http           *http.Client
	requestTimeout time.Duration
	fillTimeout    time.Duration
	maxBlobBytes   int64
	maxFillBytes   int64
	maxReadNodes   int
	openAfter      int
	openFor        time.Duration
	slowThreshold  time.Duration
	// window spreads every circuit/suppression duration by windowJitterFraction
	// so hosts that fail together do not recover together.
	window func(time.Duration) time.Duration

	verifyMu sync.RWMutex
	verify   func(string, []byte) ([]byte, error)

	ctx     context.Context
	cancel  context.CancelFunc
	fills   chan fillRequest
	wg      sync.WaitGroup
	metrics counters
	// fillBytes bounds the owned byte slices queued for background PUTs. The
	// count-only channel is not enough: 256 maximum-sized chunks would retain
	// more than 512 MiB in a host-agent during an S3 recovery burst.
	fillBytes   atomic.Int64
	fillMu      sync.Mutex
	fillPending map[string]struct{}
}

func NewClient(cfg Config) (*Client, error) {
	if len(cfg.Endpoints) == 0 {
		return nil, ErrDisabled
	}
	if strings.TrimSpace(cfg.BearerToken) == "" {
		return nil, fmt.Errorf("regional cache bearer token is required")
	}
	if cfg.RequestTimeout <= 0 {
		cfg.RequestTimeout = defaultRequestTimeout
	}
	if cfg.FillTimeout <= 0 {
		cfg.FillTimeout = defaultFillTimeout
	}
	if cfg.MaxBlobBytes <= 0 {
		cfg.MaxBlobBytes = defaultMaxBlobBytes
	}
	if cfg.FillQueue <= 0 {
		cfg.FillQueue = defaultFillQueue
	}
	if cfg.FillQueueBytes <= 0 {
		cfg.FillQueueBytes = defaultFillQueueBytes
	}
	if cfg.FillQueueBytes < cfg.MaxBlobBytes {
		return nil, fmt.Errorf("regional cache fill byte budget must fit one maximum-sized object")
	}
	if cfg.MaxReadNodes <= 0 {
		cfg.MaxReadNodes = defaultMaxReadNodes
	}
	if cfg.MaxConcurrentReadsPerEndpoint <= 0 {
		cfg.MaxConcurrentReadsPerEndpoint = defaultReadsPerEndpoint
	}
	if cfg.MaxConcurrentReadsPerEndpoint > 1024 {
		return nil, fmt.Errorf("regional cache per-endpoint read concurrency must be at most 1024")
	}
	// A bound the caller set caps the pinned writes too (pinpace.go); left
	// unset, they open up to pinGateMax.
	pinMax := pinGateMax
	if cfg.MaxConcurrentProducerWritesPerEndpoint > 0 {
		pinMax = min(cfg.MaxConcurrentProducerWritesPerEndpoint, pinGateMax)
	} else {
		cfg.MaxConcurrentProducerWritesPerEndpoint = defaultProducerWritesPerEndpoint
	}
	if cfg.MaxConcurrentProducerWritesPerEndpoint > 1024 {
		return nil, fmt.Errorf("regional cache per-endpoint write concurrency must be at most 1024")
	}
	if cfg.OpenAfter <= 0 {
		cfg.OpenAfter = defaultOpenAfter
	}
	if cfg.OpenFor <= 0 {
		cfg.OpenFor = defaultOpenFor
	}
	if cfg.SlowThreshold <= 0 {
		cfg.SlowThreshold = defaultSlowThreshold
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{}
	}
	if cfg.jitterSource == nil {
		cfg.jitterSource = rand.NewSource(randomJitterSeed())
	}

	states := make([]*endpointState, 0, len(cfg.Endpoints))
	seen := make(map[string]struct{}, len(cfg.Endpoints))
	for _, raw := range cfg.Endpoints {
		u, err := url.Parse(strings.TrimRight(strings.TrimSpace(raw.URL), "/"))
		if err != nil || u.Scheme == "" || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
			return nil, fmt.Errorf("invalid regional cache endpoint %q", raw.URL)
		}
		if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			return nil, fmt.Errorf("regional cache endpoint must not contain credentials, query, or fragment: %q", raw.URL)
		}
		canonical := u.String()
		if _, ok := seen[canonical]; ok {
			return nil, fmt.Errorf("duplicate regional cache endpoint %q", canonical)
		}
		seen[canonical] = struct{}{}
		weight := raw.Weight
		if weight <= 0 {
			weight = 1
		}
		state := &endpointState{
			base: u, weight: weight,
			reads:  make(chan struct{}, cfg.MaxConcurrentReadsPerEndpoint),
			writes: make(chan struct{}, cfg.MaxConcurrentProducerWritesPerEndpoint),
			pins:   newPinGate(pinMax),
		}
		if len(raw.Pins) > 0 {
			// A dedicated Transport per pinned endpoint, built once here and
			// never shared. See pinnedHTTPClient: the alternative (one
			// tls.Config keyed by address) fails open on a lookup miss.
			state.httpClient = pinnedHTTPClient(cfg.HTTPClient, raw.Pins)
		}
		states = append(states, state)
	}

	ctx, cancel := context.WithCancel(context.Background())
	c := &Client{
		endpoints:      states,
		token:          cfg.BearerToken,
		hostID:         strings.TrimSpace(cfg.HostID),
		class:          cfg.Class,
		http:           cfg.HTTPClient,
		requestTimeout: cfg.RequestTimeout,
		fillTimeout:    cfg.FillTimeout,
		maxBlobBytes:   cfg.MaxBlobBytes,
		maxFillBytes:   cfg.FillQueueBytes,
		maxReadNodes:   min(cfg.MaxReadNodes, len(states)),
		openAfter:      cfg.OpenAfter,
		openFor:        cfg.OpenFor,
		slowThreshold:  cfg.SlowThreshold,
		window:         newWindowJitter(cfg.jitterSource),
		ctx:            ctx,
		cancel:         cancel,
		fills:          make(chan fillRequest, cfg.FillQueue),
		fillPending:    make(map[string]struct{}),
	}
	if cfg.FillWorkers <= 0 {
		cfg.FillWorkers = min(cfg.MaxConcurrentProducerWritesPerEndpoint*len(states), maxDefaultFillWorkers)
	}
	for i := 0; i < cfg.FillWorkers; i++ {
		c.wg.Add(1)
		go c.fillWorker()
	}
	return c, nil
}

func (c *Client) Close() {
	c.cancel()
	c.wg.Wait()
	// Every pinned endpoint's Transport (pinnedHTTPClient) is created fresh
	// in NewClient and owned by nobody else. Manager.Update replaces the
	// whole Client on every topology or trust-material change, so without
	// this a long-lived host-agent would leak one idle connection pool per
	// swap for as long as the process runs.
	for _, ep := range c.endpoints {
		if ep.httpClient != nil {
			ep.httpClient.CloseIdleConnections()
		}
	}
}

func (c *Client) Snapshot() Metrics {
	return Metrics{
		Hits: c.metrics.hits.Load(), Misses: c.metrics.misses.Load(),
		Errors: c.metrics.errs.Load(), CircuitSkips: c.metrics.circuitSkips.Load(),
		BytesRead: c.metrics.bytesRead.Load(), FillsQueued: c.metrics.fillsQueued.Load(),
		FillsCoalesced: c.metrics.fillsCoalesced.Load(),
		FillsStored:    c.metrics.fillsStored.Load(), FillsDropped: c.metrics.fillsDropped.Load(),
		FillErrors:      c.metrics.fillErrs.Load(),
		FillTimeouts:    c.metrics.fillTimeouts.Load(),
		FillsSuppressed: c.metrics.fillsSuppressed.Load(),
		PinWaits:        c.metrics.pinWaits.Load(),
		Corruptions:     c.metrics.corruptions.Load(), SlowResponses: c.metrics.slowResponses.Load(),
		RunnerUpHits: c.metrics.runnerUpHits.Load(), ReadRepairs: c.metrics.readRepairs.Load(),
		FillsRedirected: c.metrics.fillsRedirected.Load(),
		SecondCopies:    c.metrics.secondCopies.Load(), SecondCopyErrors: c.metrics.secondCopyErrors.Load(),
	}
}

// SetVerifier installs the host CAS verifier used before an HTTP 200 is
// counted as a hit. It is safe to update while requests are in flight.
func (c *Client) SetVerifier(verify func(string, []byte) ([]byte, error)) {
	c.verifyMu.Lock()
	c.verify = verify
	c.verifyMu.Unlock()
}

func (c *Client) setBearerToken(token string) {
	c.tokenMu.Lock()
	c.token = token
	c.tokenMu.Unlock()
}

func (c *Client) bearerToken() string {
	c.tokenMu.RLock()
	token := c.token
	c.tokenMu.RUnlock()
	return token
}

func (c *Client) verifyBlob(sha string, blob []byte) ([]byte, error) {
	c.verifyMu.RLock()
	verify := c.verify
	c.verifyMu.RUnlock()
	if verify == nil {
		return nil, nil
	}
	return verify(sha, blob)
}

func (c *Client) Get(ctx context.Context, sha string) ([]byte, error) {
	blob, _, err := c.GetVerified(ctx, sha)
	return blob, err
}

// GetVerified returns both the immutable transport bytes and the decoded
// plaintext produced by the installed CAS verifier. The latter is nil when no
// verifier is installed. CAS Materializer uses this optional extension to
// avoid decompressing every L2 hit twice while retaining endpoint corruption
// accounting and circuit-breaker feedback.
func (c *Client) GetVerified(ctx context.Context, sha string) ([]byte, []byte, error) {
	if !validSHA(sha) {
		return nil, nil, fmt.Errorf("invalid chunk sha")
	}
	order := c.order(sha)
	// ownerErr is what the owner said. When nobody has the chunk, it is the
	// answer: the runner-up is asked only for a copy stranded by a ring change,
	// and its failure says nothing about whether the region has the chunk.
	var lastErr, ownerErr error
	for ownerIndex, ep := range order {
		if ownerIndex == 1 {
			ownerErr = lastErr
		}
		// Count rendezvous owners considered, not only network attempts, so an
		// open circuit on the owner spends its turn and the runner-up still
		// gets exactly one.
		if ownerIndex >= c.maxReadNodes {
			break
		}
		select {
		case ep.reads <- struct{}{}:
		case <-ctx.Done():
			lastErr = ctx.Err()
			continue
		}
		if !ep.acquireRead(time.Now()) {
			<-ep.reads
			c.metrics.circuitSkips.Add(1)
			lastErr = ErrUnavailable
			continue
		}
		started := time.Now()
		blob, status, err := c.getOne(ctx, ep, sha)
		<-ep.reads
		switch {
		case err == nil && status == http.StatusOK:
			verifiedPlaintext, verr := c.verifyBlob(sha, blob)
			if verr != nil {
				ep.failure(time.Now(), c.openAfter, c.window(c.openFor))
				c.metrics.errs.Add(1)
				c.metrics.corruptions.Add(1)
				lastErr = fmt.Errorf("cache endpoint returned corrupt chunk: %w", verr)
				continue
			}
			// A slow hit is still a hit: the bytes arrived, verified, inside
			// the read budget. Blaming the endpoint for it opened the circuit
			// after three slow hits in a burst and sent every read for the next
			// 30 s to S3, which is slower than the hit it was avoiding. A node
			// that is too slow to be useful shows up as timeouts, and those
			// still count.
			if time.Since(started) > c.slowThreshold {
				c.metrics.slowResponses.Add(1)
			}
			ep.success()
			c.metrics.hits.Add(1)
			c.metrics.bytesRead.Add(uint64(len(blob)))
			if ownerIndex > 0 {
				c.repairOwner(order[0], sha, blob, chunkclass.ForFill(c.classFor(ctx)))
			}
			return blob, verifiedPlaintext, nil
		case err == nil && status == http.StatusNotFound:
			ep.success()
			lastErr = ErrMiss
		default:
			// A caller that walked away says nothing about the endpoint.
			if ctx.Err() == nil {
				if errors.Is(err, context.DeadlineExceeded) {
					ep.slowFailure(time.Now(), c.openAfter, defaultReadSlowOpenFor, c.openFor, c.window)
				} else {
					ep.failure(time.Now(), c.openAfter, c.window(c.openFor))
				}
			} else {
				ep.abandoned()
			}
			c.metrics.errs.Add(1)
			if err != nil {
				lastErr = err
			} else {
				lastErr = fmt.Errorf("cache endpoint returned status %d", status)
			}
		}
	}
	if ownerErr != nil {
		lastErr = ownerErr
	}
	if lastErr == nil {
		lastErr = ErrUnavailable
	}
	// One outcome per read: an owner 404 the runner-up then served is a hit.
	if errors.Is(lastErr, ErrMiss) {
		c.metrics.misses.Add(1)
	}
	return nil, nil, lastErr
}

// repairOwner copies a chunk found on the runner-up onto its owner, so the
// fallback read is paid once per chunk rather than on every read until the
// stranded copy ages out. It rides the ordinary fill queue (Put targets the
// owner), so it is bounded, coalesced and dropped under pressure like any
// other fill, and never delays the read that found it. An owner that is
// standing down would only refuse it, so it is not offered one.
func (c *Client) repairOwner(owner *endpointState, sha string, blob []byte, class string) {
	c.metrics.runnerUpHits.Add(1)
	if !owner.availableForFill(time.Now()) {
		return
	}
	if c.enqueueFill(c.ctx, fillRequest{sha: sha, blob: blob, ownerOnly: true, class: class}) == nil {
		c.metrics.readRepairs.Add(1)
	}
}

// GetVerifiedAt reads a block from every node of the ring, starting with
// node (the one a fast ack wrote it to; "" when not known), whatever
// MaxReadNodes says. It answers ErrMiss only when node (or, with node "",
// every node) answered a definite 404; an unreachable, unknown or failing
// node is ErrUnavailable or its error, never a miss. volume.flush_l2 uses it:
// a miss there rewinds a volume, so it must be proven.
func (c *Client) GetVerifiedAt(ctx context.Context, sha, node string) ([]byte, []byte, error) {
	if !validSHA(sha) {
		return nil, nil, fmt.Errorf("invalid chunk sha")
	}
	order := c.order(sha)
	if node != "" {
		for i, ep := range order {
			if ep.base.String() == node {
				order = append([]*endpointState{ep}, append(append([]*endpointState(nil), order[:i]...), order[i+1:]...)...)
				break
			}
		}
	}
	namedMiss, allMiss := false, len(order) > 0
	var lastErr error
	for _, ep := range order {
		isNamed := node != "" && ep.base.String() == node
		blob, status, err := c.getOne(ctx, ep, sha)
		switch {
		case err == nil && status == http.StatusOK:
			plain, verr := c.verifyBlob(sha, blob)
			if verr != nil {
				c.metrics.corruptions.Add(1)
				lastErr = fmt.Errorf("cache endpoint returned corrupt chunk: %w", verr)
				allMiss = false
				continue
			}
			c.metrics.hits.Add(1)
			return blob, plain, nil
		case err == nil && status == http.StatusNotFound:
			if isNamed {
				namedMiss = true
			}
		default:
			allMiss = false
			if err != nil {
				lastErr = err
			} else {
				lastErr = fmt.Errorf("cache endpoint returned status %d", status)
			}
		}
	}
	if (node != "" && namedMiss) || (node == "" && allMiss) {
		return nil, nil, ErrMiss
	}
	if lastErr == nil {
		lastErr = ErrUnavailable // the named node is not in this host's ring
	}
	return nil, nil, lastErr
}

func (c *Client) getOne(parent context.Context, ep *endpointState, sha string) ([]byte, int, error) {
	ctx, cancel := context.WithTimeout(parent, c.requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, chunkURL(ep.base, sha), nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.bearerToken())
	if c.hostID != "" {
		req.Header.Set("X-Platinum-Host-ID", c.hostID)
	}
	if class := c.classFor(parent); class != "" {
		req.Header.Set(cacheClassHeader, class)
	}
	resp, err := ep.client(c.http).Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
		return nil, resp.StatusCode, nil
	}
	blob, err := io.ReadAll(io.LimitReader(resp.Body, c.maxBlobBytes+1))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	if int64(len(blob)) > c.maxBlobBytes {
		return nil, resp.StatusCode, fmt.Errorf("cache blob exceeds %d bytes", c.maxBlobBytes)
	}
	return blob, resp.StatusCode, nil
}

func (c *Client) Put(ctx context.Context, sha string, encoded []byte) error {
	return c.enqueueFill(ctx, fillRequest{sha: sha, blob: encoded, class: c.classFor(ctx)})
}

// classFor is the class a request made under ctx carries: the caller's label
// when it set one, else this client's own (volume traffic), else none.
func (c *Client) classFor(ctx context.Context) string {
	if class := chunkclass.From(ctx).Class; class != "" {
		return class
	}
	return c.class
}

func (c *Client) enqueueFill(ctx context.Context, fill fillRequest) error {
	sha, encoded := fill.sha, fill.blob
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := c.ctx.Err(); err != nil {
		return ErrUnavailable
	}
	if !validSHA(sha) {
		return fmt.Errorf("invalid chunk sha")
	}
	if len(encoded) == 0 || int64(len(encoded)) > c.maxBlobBytes {
		return fmt.Errorf("invalid encoded chunk size %d", len(encoded))
	}
	c.fillMu.Lock()
	if _, pending := c.fillPending[sha]; pending {
		c.fillMu.Unlock()
		c.metrics.fillsCoalesced.Add(1)
		return nil
	}
	if !c.reserveFillBytes(int64(len(encoded))) {
		c.fillMu.Unlock()
		c.metrics.fillsDropped.Add(1)
		return ErrQueueFull
	}
	c.fillPending[sha] = struct{}{}
	c.fillMu.Unlock()
	req := fill
	req.blob = bytes.Clone(encoded)
	select {
	case <-ctx.Done():
		c.releaseFill(req)
		return ctx.Err()
	case <-c.ctx.Done():
		c.releaseFill(req)
		return ErrUnavailable
	case c.fills <- req:
		c.metrics.fillsQueued.Add(1)
		return nil
	default:
		c.releaseFill(req)
		c.metrics.fillsDropped.Add(1)
		return ErrQueueFull
	}
}

// PutProducer stores a chunk synchronously after its authoritative S3 object
// exists. Upload workers use this path so publishing the manifest cannot race a
// bounded background queue that silently drops most chunks of a fresh snapshot.
// Failure remains best-effort and uses a write-only suppression window; it never
// opens the foreground read circuit.
//
// The budget is FillTimeout, not RequestTimeout. RequestTimeout is the
// foreground read budget: a read that misses this deadline is *supposed* to
// lose the race and fall through to authoritative S3, so it is deliberately
// shorter than a single 1 MiB HTTPS round trip on a busy node. A write has no
// such fallback — a producer PUT that times out is simply a chunk the region
// never caches — and it moves exactly the same bytes as the background
// fillWorker, which has always used FillTimeout for the identical payload.
// Charging a synchronous write to the read budget discarded a fifth of all
// writes on a healthy node while its disk sat nearly empty.
func (c *Client) PutProducer(ctx context.Context, sha string, encoded []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := c.ctx.Err(); err != nil {
		return ErrUnavailable
	}
	if !validSHA(sha) {
		return fmt.Errorf("invalid chunk sha")
	}
	if len(encoded) == 0 || int64(len(encoded)) > c.maxBlobBytes {
		return fmt.Errorf("invalid encoded chunk size %d", len(encoded))
	}
	class := c.classFor(ctx)
	if class == chunkclass.Template && c.maxReadNodes >= 2 && len(c.endpoints) >= 2 {
		return c.putTwoCopies(ctx, fillRequest{sha: sha, blob: encoded, class: class})
	}
	err := c.putOne(ctx, fillRequest{sha: sha, blob: encoded, class: class}, c.fillTimeout)
	c.recordFillOutcome(err)
	return err
}

// putTwoCopies writes a template chunk to its owner and its runner-up, the
// two nodes every read asks. A template is read by every create in the
// region, so losing its only node would send all of them to S3 at once. The
// copies go in parallel inside one write budget; the owner's outcome is the
// result, the runner-up's is counted on its own.
func (c *Client) putTwoCopies(ctx context.Context, fill fillRequest) error {
	second := fill
	second.copy = 1
	done := make(chan error, 1)
	go func() { done <- c.putOne(ctx, second, c.fillTimeout) }()
	err := c.putOne(ctx, fill, c.fillTimeout)
	c.recordFillOutcome(err)
	if err2 := <-done; err2 == nil {
		c.metrics.secondCopies.Add(1)
	} else if !errors.Is(err2, errFillSuppressed) {
		c.metrics.secondCopyErrors.Add(1)
	}
	return err
}

// Demote stores a chunk the host is about to evict from its local cache, so
// the next read of it is an L2 hit instead of an S3 GET. It is synchronous:
// the caller deletes its copy only after this returns nil. It waits for a
// write slot on the node (that wait is the backpressure for an eviction pass)
// instead of going through the background fill queue, which drops when full.
// A fill already queued for the same chunk counts as demoted.
func (c *Client) Demote(ctx context.Context, sha string, encoded []byte) error {
	c.fillMu.Lock()
	_, pending := c.fillPending[sha]
	c.fillMu.Unlock()
	if pending {
		c.metrics.fillsCoalesced.Add(1)
		return nil
	}
	return c.PutProducer(ctx, sha, encoded)
}

// errPinUnconfirmed: the node accepted a pinned write without confirming the
// block is stored (an older node that coalesced it onto another write).
var errPinUnconfirmed = errors.New("regional cache: pinned write not confirmed stored")

// pinConfirmAttempts and pinConfirmBackoff bound how often PutPinned asks
// again after an unconfirmed answer before reporting the block unstored.
const (
	pinConfirmAttempts = 4
	pinConfirmBackoff  = 50 * time.Millisecond
)

// Unpin releases this host's pin of a PutPinned object on the node that
// holds it (on a node without holder pins, the object's one pin).
func (c *Client) Unpin(ctx context.Context, sha string) error {
	code, err := c.pinRequest(ctx, http.MethodDelete, sha, time.Time{})
	if err != nil {
		return err
	}
	if code != http.StatusNoContent && code != http.StatusOK {
		return fmt.Errorf("cache unpin returned status %d", code)
	}
	return nil
}

// ExtendPin moves this host's pin of an object the node holds to until,
// without writing it again. ErrMiss: the node does not have it (write it
// again); ErrUnsupported: the node cannot extend (PinCapsFor).
func (c *Client) ExtendPin(ctx context.Context, sha string, until time.Time) error {
	if _, ext := c.PinCapsFor(sha); !ext {
		return ErrUnsupported
	}
	code, err := c.pinRequest(ctx, http.MethodPost, sha, until)
	switch {
	case err != nil:
		return err
	case code == http.StatusNotFound:
		return ErrMiss
	case code == http.StatusMethodNotAllowed:
		return ErrUnsupported
	case code != http.StatusNoContent && code != http.StatusOK:
		return fmt.Errorf("cache pin extend returned status %d", code)
	}
	return nil
}

// extendFallbackParallel is how many single extends run at once against a
// node that extends but not in batches.
const extendFallbackParallel = 8

// ExtendPins is ExtendPin for many objects: the result holds the objects
// that were not extended, each with why (ErrMiss: the node does not have it;
// ErrUnsupported: it cannot extend; else the request failed). Objects the
// node holds are sent to it in batches when it takes them, else one request
// each. Nil when all were extended.
func (c *Client) ExtendPins(ctx context.Context, shas []string, until time.Time) map[string]error {
	var failed map[string]error
	fail := func(sha string, err error) {
		if failed == nil {
			failed = map[string]error{}
		}
		failed[sha] = err
	}
	// Each object goes to the node that holds it.
	byNode := map[*endpointState][]string{}
	for _, sha := range shas {
		order := c.order(sha)
		switch {
		case !validSHA(sha):
			fail(sha, fmt.Errorf("invalid chunk sha"))
		case len(order) == 0:
			fail(sha, ErrUnavailable)
		default:
			byNode[order[0]] = append(byNode[order[0]], sha)
		}
	}
	for ep, group := range byNode {
		v := ep.pinCaps.Load()
		if c.hostID == "" || v&pinCapExtend == 0 {
			for _, sha := range group {
				fail(sha, ErrUnsupported)
			}
			continue
		}
		if v&pinCapBatch == 0 {
			var mu sync.Mutex
			var wg sync.WaitGroup
			sem := make(chan struct{}, extendFallbackParallel)
			for _, sha := range group {
				wg.Add(1)
				sem <- struct{}{}
				go func(sha string) {
					defer wg.Done()
					defer func() { <-sem }()
					if err := c.ExtendPin(ctx, sha, until); err != nil {
						mu.Lock()
						fail(sha, err)
						mu.Unlock()
					}
				}(sha)
			}
			wg.Wait()
			continue
		}
		for len(group) > 0 {
			n := min(len(group), MaxPinBatch)
			res, err := c.extendBatch(ctx, ep, group[:n], until)
			for _, sha := range group[:n] {
				if err != nil {
					fail(sha, err)
				}
			}
			for _, sha := range res.Missing {
				fail(sha, ErrMiss)
			}
			for _, sha := range res.Refused {
				fail(sha, fmt.Errorf("cache refused to pin %s: table full", sha))
			}
			group = group[n:]
		}
	}
	return failed
}

// extendBatch sends one batch extend to ep.
func (c *Client) extendBatch(ctx context.Context, ep *endpointState, shas []string, until time.Time) (PinExtendResult, error) {
	var res PinExtendResult
	body, err := json.Marshal(struct {
		SHAs []string `json:"shas"`
	}{shas})
	if err != nil {
		return res, err
	}
	u := *ep.base
	u.Path = strings.TrimRight(u.Path, "/") + PinBatchPath
	ctx, cancel := context.WithTimeout(ctx, c.fillTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(body))
	if err != nil {
		return res, err
	}
	req.Header.Set("Authorization", "Bearer "+c.bearerToken())
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Platinum-Host-ID", c.hostID)
	req.Header.Set(PinHolderHeader, c.hostID)
	if c.class != "" {
		req.Header.Set(cacheClassHeader, c.class)
	}
	req.Header.Set(PinUntilHeader, strconv.FormatInt(until.Unix(), 10))
	resp, err := ep.client(c.http).Do(req)
	if err != nil {
		return res, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusServiceUnavailable {
		ep.notePinCaps(resp.Header)
	}
	switch {
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusBadRequest && resp.Header.Get(PinCapsHeader) == "":
		return res, ErrUnsupported // a node of an earlier build
	case resp.StatusCode != http.StatusOK:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
		return res, fmt.Errorf("cache pin batch extend returned status %d", resp.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, int64(MaxPinBatch)*72*2+1024)).Decode(&res); err != nil {
		return PinExtendResult{}, fmt.Errorf("cache pin batch extend: %w", err)
	}
	return res, nil
}

// ErrUnsupported: the node does not support the request.
var ErrUnsupported = errors.New("regional cache: not supported by the node")

// PinCapsFor reports what the pins of the node that holds sha support, as
// it last answered a pin request: holder (each host's pin is its own) and
// extend. Both false until it answered one, and for a client that names no
// host (its pins would all be the legacy holder's).
func (c *Client) PinCapsFor(sha string) (holder, extend bool) {
	order := c.order(sha)
	if len(order) == 0 || c.hostID == "" {
		return false, false
	}
	v := order[0].pinCaps.Load()
	return v&pinCapHolder != 0, v&pinCapExtend != 0
}

// pinBatchFor reports whether the node that holds sha extends pins in
// batches (PinBatchPath), as it last answered a pin request.
func (c *Client) pinBatchFor(sha string) bool {
	order := c.order(sha)
	if len(order) == 0 || c.hostID == "" {
		return false
	}
	return order[0].pinCaps.Load()&pinCapBatch != 0
}

const (
	pinCapHolder = 1 << iota
	pinCapExtend
	pinCapBatch
)

// notePinCaps records a node's pin capabilities from its answer to a pin
// request (none: an older node).
func (ep *endpointState) notePinCaps(h http.Header) {
	var v uint32
	for _, f := range strings.Split(h.Get(PinCapsHeader), ",") {
		switch strings.TrimSpace(f) {
		case "holder":
			v |= pinCapHolder
		case "extend":
			v |= pinCapExtend
		case "batch":
			v |= pinCapBatch
		}
	}
	ep.pinCaps.Store(v)
}

// pinRequest sends a pin request for sha to the node that holds it, and
// returns its status.
func (c *Client) pinRequest(ctx context.Context, method, sha string, until time.Time) (int, error) {
	if !validSHA(sha) {
		return 0, fmt.Errorf("invalid chunk sha")
	}
	order := c.order(sha)
	if len(order) == 0 {
		return 0, ErrUnavailable
	}
	ep := order[0]
	u := *ep.base
	u.Path = strings.TrimRight(u.Path, "/") + "/v1/pins/" + sha
	ctx, cancel := context.WithTimeout(ctx, c.fillTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, u.String(), nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.bearerToken())
	if c.hostID != "" {
		req.Header.Set("X-Platinum-Host-ID", c.hostID)
		req.Header.Set(PinHolderHeader, c.hostID)
	}
	if c.class != "" {
		req.Header.Set(cacheClassHeader, c.class)
	}
	if !until.IsZero() {
		req.Header.Set(PinUntilHeader, strconv.FormatInt(until.Unix(), 10))
	}
	resp, err := ep.client(c.http).Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusServiceUnavailable {
		ep.notePinCaps(resp.Header)
	}
	return resp.StatusCode, nil
}

// recordFillOutcome is the single place both fill paths account for a write, so
// a suppressed fill can never be double-counted as an endpoint failure.
func (c *Client) recordFillOutcome(err error) {
	switch {
	case err == nil:
		c.metrics.fillsStored.Add(1)
	case errors.Is(err, errFillSuppressed):
		c.metrics.fillsSuppressed.Add(1)
	default:
		c.metrics.fillErrs.Add(1)
		// A timeout is still a fill error; it is additionally counted on its own
		// so "the node is slow" is separable from "the node is unreachable or
		// refusing", which FillErrors alone can never distinguish.
		if errors.Is(err, context.DeadlineExceeded) {
			c.metrics.fillTimeouts.Add(1)
		}
	}
}

func (c *Client) releaseFill(fill fillRequest) {
	c.fillMu.Lock()
	delete(c.fillPending, fill.sha)
	c.fillMu.Unlock()
	c.fillBytes.Add(-int64(len(fill.blob)))
}

func (c *Client) reserveFillBytes(size int64) bool {
	for {
		current := c.fillBytes.Load()
		if size > c.maxFillBytes-current {
			return false
		}
		if c.fillBytes.CompareAndSwap(current, current+size) {
			return true
		}
	}
}

func (c *Client) fillWorker() {
	defer c.wg.Done()
	for {
		select {
		case <-c.ctx.Done():
			return
		case fill := <-c.fills:
			// The byte reservation covers the full network write and is released
			// only after putOne stops retaining the slice.
			c.recordFillOutcome(c.putOne(c.ctx, fill, c.fillTimeout))
			c.releaseFill(fill)
		}
	}
}

func (c *Client) putOne(parent context.Context, fill fillRequest, timeout time.Duration) error {
	order := c.order(fill.sha)
	if len(order) == 0 {
		return ErrUnavailable
	}
	if fill.copy > 0 {
		if fill.copy >= len(order) || !order[fill.copy].availableForFill(time.Now()) {
			return errFillSuppressed
		}
		return c.putTo(parent, order[fill.copy], fill, timeout)
	}
	ep := order[0]
	// availableForFill also honours an open *read* circuit: a node that cannot
	// serve reads has no business absorbing the recovery probe's bandwidth.
	// That is deliberate, and now countable.
	//
	// When the owner is standing down, the write goes to the runner-up, the
	// one other node a read asks. Otherwise an unreachable or refusing owner
	// loses its whole share of the keyspace to S3 for as long as it stays
	// down: its reads fail over, but nothing ever fills the node they fail
	// over to. A pinned block stays on its owner, because PutPinned reports
	// and Unpin addresses the owner.
	if !ep.availableForFill(time.Now()) {
		if fill.ownerOnly || fill.pinUntil > 0 || c.maxReadNodes < 2 || len(order) < 2 || !order[1].availableForFill(time.Now()) {
			return errFillSuppressed
		}
		ep = order[1]
		c.metrics.fillsRedirected.Add(1)
	}
	return c.putTo(parent, ep, fill, timeout)
}

// putTo writes one fill to one endpoint inside the write budget.
func (c *Client) putTo(parent context.Context, ep *endpointState, fill fillRequest, timeout time.Duration) error {
	// Admission and HTTP share one budget. Callers already own these bytes:
	// waiting adds no queue/copy and keeps both the endpoint concurrency cap
	// and background fill byte cap intact. A busy healthy slot is not evidence
	// that this chunk should be omitted from L2.
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	select {
	case ep.writes <- struct{}{}:
		defer func() { <-ep.writes }()
	case <-ctx.Done():
		if err := parent.Err(); err != nil {
			return err
		}
		return errFillSuppressed
	case <-c.ctx.Done():
		return errFillSuppressed
	}
	// Another in-flight fill may have opened suppression while we waited.
	// Also resolve cancellation if both it and the slot were ready in select.
	if err := parent.Err(); err != nil {
		return err
	}
	if ctx.Err() != nil || c.ctx.Err() != nil || !ep.availableForFill(time.Now()) {
		return errFillSuppressed
	}
	return c.send(parent, ctx, ep, fill)
}

// send is one PUT of fill to ep under ctx (parent is the caller's: a
// timeout of ctx alone is the node's slowness). A 503 or 429 comes back as
// a *busyError.
func (c *Client) send(parent, ctx context.Context, ep *endpointState, fill fillRequest) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, chunkURL(ep.base, fill.sha), bytes.NewReader(fill.blob))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.bearerToken())
	if c.hostID != "" {
		req.Header.Set("X-Platinum-Host-ID", c.hostID)
	}
	if class := fill.class; class != "" {
		req.Header.Set(cacheClassHeader, class)
	} else if c.class != "" {
		req.Header.Set(cacheClassHeader, c.class)
	}
	if fill.pinUntil > 0 {
		req.Header.Set(PinUntilHeader, strconv.FormatInt(fill.pinUntil, 10))
		if c.hostID != "" {
			req.Header.Set(PinHolderHeader, c.hostID)
		}
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.ContentLength = int64(len(fill.blob))
	sent := time.Now()
	resp, err := ep.client(c.http).Do(req)
	if err != nil {
		if now := time.Now(); fill.pinUntil > 0 && errors.Is(err, context.DeadlineExceeded) && now.Sub(sent) >= pinSilentAfter {
			ep.notePinSilent(sent, now, c.window)
		}
		if class, blame := classifyFillRequestErr(parent, err); blame {
			ep.fillFailure(time.Now(), class, c.openAfter, c.window)
		}
		return err
	}
	defer resp.Body.Close()
	ep.noteWriteAnswered()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
	if fill.pinUntil > 0 && resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusServiceUnavailable {
		ep.notePinCaps(resp.Header)
	}
	if fill.pinUntil > 0 && resp.StatusCode == http.StatusAccepted {
		// An older node coalesced this pinned write onto another in flight
		// and answered before the bytes were stored. Not a stored block, and
		// not a node fault.
		return errPinUnconfirmed
	}
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusAccepted && resp.StatusCode != http.StatusNoContent {
		class := classifyFillStatus(resp.StatusCode)
		retryAfter := resp.Header.Get("Retry-After")
		if class == fillFailureAdmission && retryAfter == "" {
			// Every admission refusal names when to ask again. A 503
			// without one is a node not serving (disabled by the control
			// plane, a storage or disk guard, starting or stopping): down,
			// not busy.
			class = fillFailureDown
		}
		ep.fillFailure(time.Now(), class, c.openAfter, c.window)
		if class == fillFailureAdmission {
			return &busyError{status: resp.StatusCode, retryAfter: parseRetryAfter(retryAfter)}
		}
		return fmt.Errorf("cache fill returned status %d", resp.StatusCode)
	}
	ep.fillSuccess()
	return nil
}

func (c *Client) order(sha string) []*endpointState {
	type scored struct {
		ep    *endpointState
		score float64
	}
	all := make([]scored, 0, len(c.endpoints))
	for _, ep := range c.endpoints {
		sum := sha256.Sum256([]byte(sha + "\x00" + ep.base.String()))
		n := binary.BigEndian.Uint64(sum[:8])
		u := (float64(n) + 1) / (float64(^uint64(0)) + 1)
		// Weighted rendezvous: the smallest exponential race wins. This
		// preserves minimal remapping while assigning proportional capacity.
		all = append(all, scored{ep: ep, score: -math.Log(u) / ep.weight})
	}
	sort.Slice(all, func(i, j int) bool { return all[i].score < all[j].score })
	out := make([]*endpointState, len(all))
	for i := range all {
		out[i] = all[i].ep
	}
	return out
}

func chunkURL(base *url.URL, sha string) string {
	u := *base
	u.Path = strings.TrimRight(u.Path, "/") + "/v1/chunks/" + sha
	return u.String()
}

func validSHA(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, r := range s {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			return false
		}
	}
	return true
}

// Cold tells the nodes that may hold these chunks (the first MaxReadNodes of
// each one's rendezvous order) that the manifest last using them was
// replaced. It only reorders eviction there. Best-effort: a node that is down
// or refuses simply keeps its order.
func (c *Client) Cold(ctx context.Context, shas []string) (int, error) {
	byNode := map[*endpointState][]string{}
	for _, sha := range shas {
		if !validSHA(sha) {
			continue
		}
		for i, ep := range c.order(sha) {
			if i >= c.maxReadNodes {
				break
			}
			byNode[ep] = append(byNode[ep], sha)
		}
	}
	marked := 0
	var firstErr error
	for ep, list := range byNode {
		for start := 0; start < len(list); start += MaxHintBatch {
			end := min(start+MaxHintBatch, len(list))
			var out struct {
				Marked int `json:"marked"`
			}
			if err := c.postBatch(ctx, ep, "/v1/cold", list[start:end], &out); err != nil {
				if firstErr == nil {
					firstErr = err
				}
				break
			}
			marked += out.Marked
		}
	}
	return marked, firstErr
}

// HasAny is which of shas the nodes a read would try (the first
// MaxReadNodes of each one's rendezvous order) hold. A node that does not
// answer holds nothing as far as the caller knows; the first failure is
// returned beside what the others said.
func (c *Client) HasAny(ctx context.Context, shas []string) ([]string, error) {
	byNode := map[*endpointState][]string{}
	for _, sha := range shas {
		if !validSHA(sha) {
			continue
		}
		for i, ep := range c.order(sha) {
			if i >= c.maxReadNodes {
				break
			}
			byNode[ep] = append(byNode[ep], sha)
		}
	}
	var (
		mu       sync.Mutex
		held     []string
		firstErr error
		wg       sync.WaitGroup
	)
	seen := map[string]bool{}
	for ep, list := range byNode {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for start := 0; start < len(list); start += MaxHintBatch {
				var out shaBatch
				err := c.postBatch(ctx, ep, "/v1/has", list[start:min(start+MaxHintBatch, len(list))], &out)
				mu.Lock()
				if err != nil && firstErr == nil {
					firstErr = err
				}
				for _, s := range out.SHAs {
					if !seen[s] {
						seen[s] = true
						held = append(held, s)
					}
				}
				mu.Unlock()
				if err != nil {
					return
				}
			}
		}()
	}
	wg.Wait()
	return held, firstErr
}

// Has asks one node which of shas it holds.
func (c *Client) Has(ctx context.Context, node string, shas []string) ([]string, error) {
	for _, ep := range c.endpoints {
		if ep.base.String() != node {
			continue
		}
		held := make([]string, 0, len(shas))
		for start := 0; start < len(shas); start += MaxHintBatch {
			end := min(start+MaxHintBatch, len(shas))
			var out shaBatch
			if err := c.postBatch(ctx, ep, "/v1/has", shas[start:end], &out); err != nil {
				return nil, err
			}
			held = append(held, out.SHAs...)
		}
		return held, nil
	}
	return nil, ErrUnavailable
}

func (c *Client) postBatch(parent context.Context, ep *endpointState, path string, shas []string, out any) error {
	body, err := json.Marshal(shaBatch{SHAs: shas})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(parent, c.fillTimeout)
	defer cancel()
	u := *ep.base
	u.Path = strings.TrimRight(u.Path, "/") + path
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.bearerToken())
	if c.hostID != "" {
		req.Header.Set("X-Platinum-Host-ID", c.hostID)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := ep.client(c.http).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
		return fmt.Errorf("cache %s returned status %d", path, resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, int64(MaxHintBatch)*72+1024)).Decode(out)
}

// Order is sha's rendezvous order as endpoint URLs, owner first: the same
// order every host computes for the same ring.
func (c *Client) Order(sha string) []string {
	order := c.order(sha)
	out := make([]string, len(order))
	for i, ep := range order {
		out[i] = ep.base.String()
	}
	return out
}

// PutTo writes one chunk to one named node, synchronously, inside the write
// budget. A cache node uses it to hand chunks to peers.
func (c *Client) PutTo(ctx context.Context, node, sha string, blob []byte, class string) error {
	for _, ep := range c.endpoints {
		if ep.base.String() == node {
			err := c.putTo(ctx, ep, fillRequest{sha: sha, blob: blob, class: class}, c.fillTimeout)
			c.recordFillOutcome(err)
			return err
		}
	}
	return ErrUnavailable
}
