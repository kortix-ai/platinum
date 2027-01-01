package regionalcache

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

type ServerConfig struct {
	Store             *Store
	BearerToken       string
	LegacyStaticMode  bool
	GrantVerifier     *GrantVerifier
	MaxConcurrentData int
	MaxConcurrentGets int
	MaxConcurrentPuts int
	// PutSlotWait is how long a PUT may wait for a write slot before it is
	// refused. Producers push wider than MaxConcurrentPuts by design, so an
	// instant refusal turns ordinary burstiness into permanently discarded
	// writes; a short wait turns the same burst into a queue. Zero keeps the
	// original instant-refusal behaviour, which is what the operator env var
	// PT_CACHE_PUT_SLOT_WAIT_MS=0 exists to restore without a rebuild. The
	// wait must stay comfortably below the client's fill budget, otherwise the
	// caller gives up on a slot it was about to win.
	PutSlotWait time.Duration
}

type Server struct {
	store          *Store
	tokenDigest    [sha256.Size]byte
	hasStaticToken bool
	grantVerifier  *GrantVerifier
	dataSlots      chan struct{}
	dataLimit      int64
	getSlots       chan struct{}
	getLimit       int64
	putSlots       chan struct{}
	putLimit       int64
	// writeSlots bounds how many PUT-method requests may occupy the data plane
	// at once, so a write flood can never hold the slots reads need. See
	// requireDataAuth.
	writeSlots chan struct{}
	writeLimit int64
	// volWriteSlots is the volume class's share of write admission, at most
	// half of it. A volume commit storm and a template-snapshot upload burst
	// then each keep the other's fills flowing instead of one class holding
	// every write slot the node has.
	volWriteSlots chan struct{}
	volWriteLimit int64
	putSlotWait   time.Duration
	putMu         sync.Mutex
	putPending    map[string]*putFlight
	// pinWaiters is the pinned PUTs waiting on another write of their block
	// (under putMu), at most dataLimit: they hold no admission slot.
	pinWaiters int64
	serveData  atomic.Bool
	// localRefusal is a node-side reason to refuse serving that OUTRANKS the
	// control plane's serve_data. SetServeData is called on every heartbeat,
	// so a one-shot SetServeData(false) at boot survives about five seconds
	// before the first beat turns serving back on. A refusal the node reached
	// by measuring its own disk is not something a control plane can talk it
	// out of, so it is latched here instead.
	localRefusal atomic.Pointer[string]

	gets         atomic.Uint64
	puts         atomic.Uint64
	hits         atomic.Uint64
	misses       atomic.Uint64
	authFailures atomic.Uint64
	// rejected is the umbrella every refusal still bumps: it is a published
	// monitoring contract and must keep meaning "requests this node refused".
	// The counters beside it say *why*, which is what one undifferentiated
	// number could never answer — 33k rejections on a node with a healthy disk
	// and no evictions looked identical to capacity pressure.
	rejected     atomic.Uint64
	rejectedGets atomic.Uint64
	// rejectedPutAdmission is a write refused at the data-plane gate because the
	// node was already carrying its full share of concurrent writes. It is kept
	// apart from rejectedPutSlots because they answer different questions: this
	// one says "the write plane is full", the other says "the write plane got in
	// but the verify/store pool did not free a worker in time".
	rejectedPutAdmission atomic.Uint64
	rejectedPutSlots     atomic.Uint64
	rejectedPutMedia     atomic.Uint64
	rejectedPutVerify    atomic.Uint64
	rejectedPutCapacity  atomic.Uint64
	// rejectedPutFloor is the subset of capacity refusals that were the
	// FILESYSTEM running out, not this cache spending its own budget. It sits
	// beside rejectedPutCapacity rather than replacing it: the capacity
	// counter is a published contract, so a dashboard built on it must not go
	// blind the day the floor starts engaging. A non-zero value here with a
	// node well under its budget is the whole diagnosis.
	rejectedPutFloor atomic.Uint64
	// clientAborts counts requests the caller walked away from. Neither a
	// refusal nor a fault of this node, so it is deliberately outside both
	// `rejected` and `errors`.
	clientAborts  atomic.Uint64
	errors        atomic.Uint64
	bytesServed   atomic.Uint64
	bytesStored   atomic.Uint64
	coalescedPuts atomic.Uint64
	activeGets    atomic.Int64
	peakGets      atomic.Int64
	activePuts    atomic.Int64
	peakPuts      atomic.Int64
	activeData    atomic.Int64
	peakData      atomic.Int64
	rejectedData  atomic.Uint64
	activeWrites  atomic.Int64
	peakWrites    atomic.Int64

	// The volume class's own view of the same traffic (a subset of the totals
	// above), so a volume regression is visible without template noise.
	volGets, volHits, volMisses, volPuts atomic.Uint64
	volBytesServed, volBytesStored       atomic.Uint64
	rejectedVolPuts                      atomic.Uint64

	// The same traffic split by every chunk class the request named
	// (index 0: none or unrecognised).
	byClass [numClasses]classTraffic
	// coldHints counts objects hosts marked cold.
	coldHints atomic.Uint64
}

type classTraffic struct {
	gets, hits, puts, bytesServed, bytesStored atomic.Uint64
}

// requestClass is the request's chunk class index. An unrecognised value is
// unknown (0), never an error: the class only labels and ranks an object.
func requestClass(r *http.Request) int {
	return chunkclass.Index(r.Header.Get(cacheClassHeader))
}

// ServerMetrics is what leaves the box on the node heartbeat. The write-path
// rejections are included because until now they never left: an operator saw
// "errors 93" in the admin UI while the node was quietly discarding 33k writes.
type ServerMetrics struct {
	Hits, Misses, Errors uint64
	Rejected             uint64
	RejectedPutSlots     uint64
	RejectedPutVerify    uint64
	RejectedPutCapacity  uint64
	RejectedPutFloor     uint64
	ClientAborts         uint64
	Gets, Puts           uint64
	BytesServed          uint64
	BytesStored          uint64
}

func NewServer(cfg ServerConfig) (*Server, error) {
	if cfg.Store == nil {
		return nil, errors.New("regional cache: store is required")
	}
	if cfg.BearerToken == "" && cfg.GrantVerifier == nil {
		return nil, errors.New("regional cache: static bearer or grant verifier is required")
	}
	if cfg.BearerToken != "" && !cfg.LegacyStaticMode {
		return nil, errors.New("regional cache: static bearer requires explicit legacy static mode")
	}
	if cfg.BearerToken != "" && cfg.GrantVerifier != nil {
		return nil, errors.New("regional cache: legacy static mode cannot be combined with signed grants")
	}
	if cfg.LegacyStaticMode && cfg.BearerToken == "" {
		return nil, errors.New("regional cache: legacy static mode requires a bearer token")
	}
	if cfg.MaxConcurrentPuts <= 0 {
		return nil, errors.New("regional cache: max concurrent puts must be positive")
	}
	if cfg.MaxConcurrentGets <= 0 {
		return nil, errors.New("regional cache: max concurrent gets must be positive")
	}
	if cfg.MaxConcurrentData <= 0 || cfg.MaxConcurrentData < cfg.MaxConcurrentGets || cfg.MaxConcurrentData < cfg.MaxConcurrentPuts {
		return nil, errors.New("regional cache: max concurrent data requests must cover get and put limits")
	}
	if cfg.PutSlotWait < 0 {
		return nil, errors.New("regional cache: put slot wait must not be negative")
	}
	// Reads are the product; writes are best-effort acceleration. Leave the get
	// limit's worth of data slots that a write can never occupy, and admit PUTs
	// only into what is left over.
	//
	// An operator who configures the two limits equal is asking for a node that
	// reserves every data slot for reads. Taken literally that is "refuse all
	// writes", which would silently turn the whole region into a read-only cache
	// nothing ever fills, so it clamps to one: writes proceed strictly serially,
	// which is the most write-hostile setting that still leaves the cache able to
	// hold anything.
	writeAdmission := cfg.MaxConcurrentData - cfg.MaxConcurrentGets
	if writeAdmission < 1 {
		writeAdmission = 1
	}
	s := &Server{
		store:          cfg.Store,
		tokenDigest:    sha256.Sum256([]byte(cfg.BearerToken)),
		hasStaticToken: cfg.BearerToken != "",
		grantVerifier:  cfg.GrantVerifier,
		dataSlots:      make(chan struct{}, cfg.MaxConcurrentData),
		dataLimit:      int64(cfg.MaxConcurrentData),
		getSlots:       make(chan struct{}, cfg.MaxConcurrentGets),
		getLimit:       int64(cfg.MaxConcurrentGets),
		putSlots:       make(chan struct{}, cfg.MaxConcurrentPuts),
		putLimit:       int64(cfg.MaxConcurrentPuts),
		writeSlots:     make(chan struct{}, writeAdmission),
		writeLimit:     int64(writeAdmission),
		volWriteSlots:  make(chan struct{}, max(1, writeAdmission/2)),
		volWriteLimit:  int64(max(1, writeAdmission/2)),
		putSlotWait:    cfg.PutSlotWait,
		putPending:     make(map[string]*putFlight),
	}
	s.serveData.Store(true)
	return s, nil
}

func (s *Server) SetServeData(allow bool) { s.serveData.Store(allow) }

// RefuseServing latches a local reason to serve nothing, which no subsequent
// SetServeData can lift. An empty reason clears it.
func (s *Server) RefuseServing(reason string) {
	if reason == "" {
		s.localRefusal.Store(nil)
		return
	}
	s.localRefusal.Store(&reason)
}

// LocalRefusal is the latched local reason, or "" when the node is willing to
// serve. It travels out on the heartbeat so the reason reaches an operator
// rather than living only in the node's journal.
func (s *Server) LocalRefusal() string {
	if reason := s.localRefusal.Load(); reason != nil {
		return *reason
	}
	return ""
}

func (s *Server) servingData() bool { return s.serveData.Load() && s.localRefusal.Load() == nil }

func (s *Server) Ready() bool { return s.servingData() && s.store.Ready() }

func (s *Server) ReplaceGrantVerifierKeys(publicKeys map[string][]byte) error {
	if s.grantVerifier == nil {
		return errors.New("regional cache: grant verifier is not configured")
	}
	return s.grantVerifier.ReplacePublicKeys(publicKeys)
}

func (s *Server) Metrics() ServerMetrics {
	return ServerMetrics{
		Hits: s.hits.Load(), Misses: s.misses.Load(), Errors: s.errors.Load(),
		Rejected:            s.rejected.Load(),
		RejectedPutSlots:    s.rejectedPutSlots.Load(),
		RejectedPutVerify:   s.rejectedPutVerify.Load(),
		RejectedPutCapacity: s.rejectedPutCapacity.Load(),
		RejectedPutFloor:    s.rejectedPutFloor.Load(),
		ClientAborts:        s.clientAborts.Load(),
		Gets:                s.gets.Load(),
		Puts:                s.puts.Load(),
		BytesServed:         s.bytesServed.Load(),
		BytesStored:         s.bytesStored.Load(),
	}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", s.health)
	mux.HandleFunc("/readyz", s.ready)
	mux.HandleFunc("/metrics", loopbackOnly(s.metrics))
	mux.HandleFunc("/v1/chunks/", s.requireDataAuth(s.chunk))
	mux.HandleFunc("/v1/pins/", s.requireDataAuth(s.pinsAPI))
	mux.HandleFunc(PinBatchPath, s.requireDataAuth(s.pinExtendBatch))
	mux.HandleFunc("/v1/stats", s.requireDataAuth(s.stats))
	mux.HandleFunc("/v1/cold", s.requireDataAuth(s.cold))
	mux.HandleFunc("/v1/has", s.requireDataAuth(s.has))
	return securityHeaders(mux)
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func loopbackOnly(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil {
			host = r.RemoteAddr
		}
		ip := net.ParseIP(strings.TrimSpace(host))
		if ip == nil || !ip.IsLoopback() {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		next(w, r)
	}
}

func (s *Server) bearer(r *http.Request) string {
	const prefix = "Bearer "
	values := r.Header.Values("Authorization")
	if len(values) != 1 || !strings.HasPrefix(values[0], prefix) || len(values[0]) <= len(prefix) {
		return ""
	}
	return values[0][len(prefix):]
}

func (s *Server) staticAuthorized(candidate string) bool {
	if !s.hasStaticToken {
		return false
	}
	digest := sha256.Sum256([]byte(candidate))
	return subtle.ConstantTimeCompare(digest[:], s.tokenDigest[:]) == 1
}

func (s *Server) unauthorized(w http.ResponseWriter) {
	s.authFailures.Add(1)
	w.Header().Set("WWW-Authenticate", `Bearer realm="regional-cache"`)
	http.Error(w, "unauthorized", http.StatusUnauthorized)
}

// admission is the admission slots one data-plane request holds. Only the
// request's own goroutine uses it.
type admission struct {
	s                     *Server
	write, volWrite, data bool
}

type admissionKey struct{}

// admissionFrom is the request's admission (nil outside requireDataAuth).
func admissionFrom(ctx context.Context) *admission {
	a, _ := ctx.Value(admissionKey{}).(*admission)
	return a
}

func (a *admission) takeWrite() bool {
	s := a.s
	select {
	case s.writeSlots <- struct{}{}:
		active := s.activeWrites.Add(1)
		for peak := s.peakWrites.Load(); active > peak && !s.peakWrites.CompareAndSwap(peak, active); peak = s.peakWrites.Load() {
		}
		a.write = true
		return true
	default:
		return false
	}
}

func (a *admission) takeVolWrite() bool {
	select {
	case a.s.volWriteSlots <- struct{}{}:
		a.volWrite = true
		return true
	default:
		return false
	}
}

func (a *admission) takeData() bool {
	s := a.s
	select {
	case s.dataSlots <- struct{}{}:
		active := s.activeData.Add(1)
		for peak := s.peakData.Load(); active > peak && !s.peakData.CompareAndSwap(peak, active); peak = s.peakData.Load() {
		}
		a.data = true
		return true
	default:
		return false
	}
}

// release hands back every slot held. Safe to call again, and on nil.
func (a *admission) release() {
	if a == nil {
		return
	}
	s := a.s
	if a.volWrite {
		<-s.volWriteSlots
		a.volWrite = false
	}
	if a.write {
		s.activeWrites.Add(-1)
		<-s.writeSlots
		a.write = false
	}
	if a.data {
		s.activeData.Add(-1)
		<-s.dataSlots
		a.data = false
	}
}

// retakePut takes a PUT's slots again after release, without waiting: on
// false it holds none. True on nil (nothing was held).
func (a *admission) retakePut(vol bool) bool {
	if a == nil {
		return true
	}
	if a.takeWrite() && (!vol || a.takeVolWrite()) && a.takeData() {
		return true
	}
	a.release()
	return false
}

func (s *Server) requireDataAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// A write takes its share of the data plane BEFORE the outer data slot,
		// and never more than dataLimit-getLimit of them.
		//
		// Without this the two gates inverted priority. putChunk waits up to
		// putSlotWait for one of the few write workers *while holding a data
		// slot*, so a write flood could park a waiter in all 640 data slots and
		// every GET was refused at the outer gate before it ever reached its own
		// (512-wide, entirely idle) budget. Reads are the product and writes are
		// disposable acceleration, so the resource reads need is the one that
		// gets reserved.
		//
		// Refused exactly like the data-plane refusal below — 503 plus the same
		// Retry-After the client already knows how to honour — but under its own
		// counter, because "the write plane is full" and "the whole node is full"
		// call for completely different operator responses.
		// The slots are held in an admission the handler can hand back while
		// it waits on another request (a coalesced pinned PUT), released at
		// the latest when the request ends.
		adm := &admission{s: s}
		defer adm.release()
		if r.Method == http.MethodPut {
			if !adm.takeWrite() {
				s.rejectPut(&s.rejectedPutAdmission)
				w.Header().Set("Retry-After", "1")
				http.Error(w, "too many concurrent cache writes", http.StatusServiceUnavailable)
				return
			}
			if isVolClass(r) && !adm.takeVolWrite() {
				s.rejectPut(&s.rejectedVolPuts)
				w.Header().Set("Retry-After", "1")
				http.Error(w, "too many concurrent volume cache writes", http.StatusServiceUnavailable)
				return
			}
		}
		// Bound the whole authenticated data plane before parsing or verifying
		// attacker-controlled grants. Per-method limits below protect file and
		// body resources; this outer cap protects CPU, TLS connections, and
		// Ed25519 verification while health/readiness remain independent.
		if !adm.takeData() {
			s.rejected.Add(1)
			s.rejectedData.Add(1)
			w.Header().Set("Retry-After", "1")
			http.Error(w, "too many concurrent cache requests", http.StatusServiceUnavailable)
			return
		}
		r = r.WithContext(context.WithValue(r.Context(), admissionKey{}, adm))
		if !s.servingData() {
			http.Error(w, "cache node disabled", http.StatusServiceUnavailable)
			return
		}
		candidate := s.bearer(r)
		if !s.staticAuthorized(candidate) {
			if s.grantVerifier == nil {
				s.unauthorized(w)
				return
			}
			claims, err := s.grantVerifier.Verify(candidate)
			hostIDs := r.Header.Values("X-Platinum-Host-ID")
			if err != nil || len(hostIDs) != 1 || hostIDs[0] != claims.HostID {
				s.unauthorized(w)
				return
			}
		}
		next(w, r)
	}
}

func methodOnly(w http.ResponseWriter, r *http.Request, method string) bool {
	if r.Method == method {
		return true
	}
	w.Header().Set("Allow", method)
	http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	return false
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	if !methodOnly(w, r, http.MethodGet) {
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, "ok\n")
}

func (s *Server) ready(w http.ResponseWriter, r *http.Request) {
	if !methodOnly(w, r, http.MethodGet) {
		return
	}
	if !s.Ready() {
		http.Error(w, "not ready", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, "ready\n")
}

func (s *Server) chunk(w http.ResponseWriter, r *http.Request) {
	sha := strings.TrimPrefix(r.URL.Path, "/v1/chunks/")
	if !ValidSHA256(sha) || strings.Contains(sha, "/") {
		http.Error(w, "invalid chunk id", http.StatusBadRequest)
		return
	}
	switch r.Method {
	case http.MethodGet:
		s.getChunk(w, r, sha)
	case http.MethodPut:
		s.putChunk(w, r, sha)
	default:
		w.Header().Set("Allow", "GET, PUT")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// PinUntilHeader on a volume-class PUT keeps the object from eviction until
// the given unix time (at most MaxPinFor ahead).
const PinUntilHeader = "X-Platinum-Pin-Until"

// PinHolderHeader names the holder of a pin (the writing host) on a pinned
// PUT, an unpin and an extend: each holder's pin is its own, and an unpin
// releases only its holder's. A request without it is the legacy holder's.
const PinHolderHeader = "X-Platinum-Pin-Holder"

// PinCapsHeader is the node's answer to a pinned PUT, an unpin or an
// extend: what its pins support (PinCaps). A node that does not send it
// keeps one pin per object, whoever took it, and has no extend.
const PinCapsHeader = "X-Platinum-Pin-Caps"

// PinCaps: pins are held per holder, and POST /v1/pins/<sha> extends one.
// "batch" adds POST /v1/pins/extend, which extends many at once
// (pinExtendBatch). A host reads the caps it knows and ignores the rest.
const PinCaps = "holder,extend,batch"

const maxPinHolderLen = 128

// pinHolder is the request's pin holder ("" for the legacy holder).
func pinHolder(r *http.Request) (string, bool) {
	h := strings.TrimSpace(r.Header.Get(PinHolderHeader))
	return h, len(h) <= maxPinHolderLen
}

// pinsAPI serves /v1/pins/<sha>:
//   - DELETE: the holder's S3 copy exists (or it gave up), so its pin goes;
//     other holders' pins stay.
//   - POST with PinUntilHeader: the holder's pin of an object already here
//     is extended, without a write; 404 when the object is not here (the
//     holder writes it again).
func (s *Server) pinsAPI(w http.ResponseWriter, r *http.Request) {
	sha := strings.TrimPrefix(r.URL.Path, "/v1/pins/")
	if !ValidSHA256(sha) || strings.Contains(sha, "/") {
		http.Error(w, "invalid chunk id", http.StatusBadRequest)
		return
	}
	if r.Method != http.MethodDelete && r.Method != http.MethodPost {
		w.Header().Set("Allow", "DELETE, POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set(PinCapsHeader, PinCaps)
	if !isVolClass(r) {
		http.Error(w, "only volume blocks are pinned", http.StatusBadRequest)
		return
	}
	holder, ok := pinHolder(r)
	if !ok {
		http.Error(w, "bad pin holder", http.StatusBadRequest)
		return
	}
	if r.Method == http.MethodDelete {
		s.store.UnpinAs(sha, holder)
		w.WriteHeader(http.StatusNoContent)
		return
	}
	sec, err := strconv.ParseInt(r.Header.Get(PinUntilHeader), 10, 64)
	if err != nil || sec <= 0 {
		http.Error(w, "bad pin time", http.StatusBadRequest)
		return
	}
	switch err := s.store.ExtendPin(sha, holder, time.Unix(sec, 0)); {
	case errors.Is(err, ErrNotFound):
		http.Error(w, "not here", http.StatusNotFound)
	case err != nil:
		w.Header().Set("Retry-After", "1")
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// PinBatchPath is the batch extend endpoint (PinCaps "batch").
const PinBatchPath = "/v1/pins/extend"

// MaxPinBatch is how many objects one batch extend names.
const MaxPinBatch = MaxHintBatch

// PinExtendResult is the answer to a batch extend: the objects the node does
// not have (the holder writes them again: the batch's 404s) and the ones it
// has but could not pin (tried again later). The rest were extended.
type PinExtendResult struct {
	Missing []string `json:"missing,omitempty"`
	Refused []string `json:"refused,omitempty"`
}

// pinExtendBatch serves POST /v1/pins/extend: the body names up to
// MaxPinBatch objects, and this holder's pin of each one the node has moves
// to the time in PinUntilHeader, as for POST /v1/pins/<sha>.
func (s *Server) pinExtendBatch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set(PinCapsHeader, PinCaps)
	if !isVolClass(r) {
		http.Error(w, "only volume blocks are pinned", http.StatusBadRequest)
		return
	}
	holder, ok := pinHolder(r)
	if !ok {
		http.Error(w, "bad pin holder", http.StatusBadRequest)
		return
	}
	sec, err := strconv.ParseInt(r.Header.Get(PinUntilHeader), 10, 64)
	if err != nil || sec <= 0 {
		http.Error(w, "bad pin time", http.StatusBadRequest)
		return
	}
	shas, ok := readSHABatch(w, r)
	if !ok {
		return
	}
	missing, refused := s.store.ExtendPins(shas, holder, time.Unix(sec, 0))
	if len(refused) > 0 {
		w.Header().Set("Retry-After", "1")
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(PinExtendResult{Missing: missing, Refused: refused})
}

func isVolClass(r *http.Request) bool { return r.Header.Get(cacheClassHeader) == VolCacheClass }

// countVol bumps a volume-class counter for a volume-class request.
func countVol(r *http.Request, c *atomic.Uint64, n uint64) {
	if isVolClass(r) {
		c.Add(n)
	}
}

func (s *Server) getChunk(w http.ResponseWriter, r *http.Request, sha string) {
	s.gets.Add(1)
	countVol(r, &s.volGets, 1)
	ct := &s.byClass[requestClass(r)]
	ct.gets.Add(1)
	select {
	case s.getSlots <- struct{}{}:
		active := s.activeGets.Add(1)
		for peak := s.peakGets.Load(); active > peak && !s.peakGets.CompareAndSwap(peak, active); peak = s.peakGets.Load() {
		}
		defer func() {
			s.activeGets.Add(-1)
			<-s.getSlots
		}()
	default:
		s.rejected.Add(1)
		s.rejectedGets.Add(1)
		w.Header().Set("Retry-After", "1")
		http.Error(w, "too many concurrent gets", http.StatusServiceUnavailable)
		return
	}
	f, size, err := s.store.Open(sha)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			s.misses.Add(1)
			countVol(r, &s.volMisses, 1)
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		s.errors.Add(1)
		http.Error(w, "cache read failed", http.StatusInternalServerError)
		return
	}
	defer f.Close()
	s.hits.Add(1)
	countVol(r, &s.volHits, 1)
	ct.hits.Add(1)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	w.Header().Set("X-Content-SHA256", sha)
	w.WriteHeader(http.StatusOK)
	n, err := io.Copy(w, f)
	if err != nil {
		// A read that dies because the caller disconnected says nothing about
		// this node's health, and `errors` is the number an operator reaches
		// for when asking whether the node itself is broken.
		if r.Context().Err() != nil {
			s.clientAborts.Add(1)
			return
		}
		s.errors.Add(1)
		return
	}
	s.bytesServed.Add(uint64(n))
	countVol(r, &s.volBytesServed, uint64(n))
	ct.bytesServed.Add(uint64(n))
}

// putFlight is one PUT of a sha in progress; later PUTs of the sha coalesce
// onto it. stored is set before done closes; waiters (under putMu) counts
// the pinned PUTs waiting on it.
type putFlight struct {
	done    chan struct{}
	stored  bool
	waiters int
}

// maxPinWaitersPerPut bounds the pinned PUTs waiting on one in-flight write
// of a block (a handful of hosts write one block at once).
const maxPinWaitersPerPut = 16

func (s *Server) putChunk(w http.ResponseWriter, r *http.Request, sha string) {
	s.puts.Add(1)
	countVol(r, &s.volPuts, 1)
	class := requestClass(r)
	s.byClass[class].puts.Add(1)
	if ct := r.Header.Get("Content-Type"); ct != "application/octet-stream" {
		s.rejectPut(&s.rejectedPutMedia)
		http.Error(w, "content type must be application/octet-stream", http.StatusUnsupportedMediaType)
		return
	}
	// A fast-acked volume commit pins what it writes until its S3 copy
	// exists. Taken before the write, so no eviction can slip in between.
	if v := r.Header.Get(PinUntilHeader); v != "" {
		if !isVolClass(r) {
			http.Error(w, "only volume blocks can be pinned", http.StatusBadRequest)
			return
		}
		w.Header().Set(PinCapsHeader, PinCaps)
		sec, err := strconv.ParseInt(v, 10, 64)
		holder, hok := pinHolder(r)
		if err != nil || sec <= 0 || !hok {
			http.Error(w, "bad pin time or holder", http.StatusBadRequest)
			return
		}
		if err := s.store.PinAs(sha, holder, time.Unix(sec, 0)); err != nil {
			s.rejectPut(&s.rejectedVolPuts)
			// Not a busy node: a full table empties as commits reach S3, not
			// within a second. The writer stores this block there at once
			// instead of asking again, and its other fills go on.
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
	}
	if r.ContentLength > s.store.maxObjectBytes {
		s.rejectPut(&s.rejectedPutMedia)
		http.Error(w, "chunk too large", http.StatusRequestEntityTooLarge)
		return
	}
	// Coalesce identical fills before consuming a scarce verification/write
	// worker. The active leader owns the body and publication; a later plain
	// fill is accepted as redundant asynchronous work and its body is closed
	// without verification. This keeps a same-SHA stampede from rejecting an
	// unrelated hot object during a regional burst.
	//
	// A pinned PUT is different: its writer acknowledges a commit on the
	// answer, so it must never hear "accepted" for bytes that may not land.
	// It waits for the leader and answers with the leader's real outcome;
	// when the leader failed, it stores its own body (still unread) instead.
	pinned := r.Header.Get(PinUntilHeader) != ""
	var flight *putFlight
	//
	// While it waits it holds no admission slot: the volume write share is
	// small, and followers of one shared block must not refuse every other
	// volume write. The waiters are bounded instead, per block and in all;
	// past that a follower is refused as a busy node would refuse it.
	adm := admissionFrom(r.Context())
	for coalesced, released := false, false; flight == nil; {
		s.putMu.Lock()
		leader, pending := s.putPending[sha]
		if !pending {
			f := &putFlight{done: make(chan struct{})}
			s.putPending[sha] = f
			s.putMu.Unlock()
			// A follower whose leader failed leads now, once admitted again.
			// Only it needs the slots: the others wait on it.
			if released && !adm.retakePut(isVolClass(r)) {
				s.putMu.Lock()
				delete(s.putPending, sha)
				s.putMu.Unlock()
				close(f.done)
				s.rejectPut(&s.rejectedVolPuts)
				w.Header().Set("Retry-After", "1")
				http.Error(w, "too many concurrent volume cache writes", http.StatusServiceUnavailable)
				return
			}
			flight = f
			break
		}
		if !coalesced {
			coalesced = true
			s.coalescedPuts.Add(1)
		}
		if !pinned {
			s.putMu.Unlock()
			_ = r.Body.Close()
			w.WriteHeader(http.StatusAccepted)
			return
		}
		if leader.waiters >= maxPinWaitersPerPut || s.pinWaiters >= s.dataLimit {
			s.putMu.Unlock()
			s.rejectPut(&s.rejectedVolPuts)
			w.Header().Set("Retry-After", "1")
			http.Error(w, "too many writes of this block waiting", http.StatusServiceUnavailable)
			return
		}
		leader.waiters++
		s.pinWaiters++
		// Handed back before a waiter is seen (it never blocks: the slots
		// are held).
		adm.release()
		released = true
		s.putMu.Unlock()
		var cancelled bool
		select {
		case <-leader.done:
		case <-r.Context().Done():
			cancelled = true
		}
		s.putMu.Lock()
		leader.waiters--
		s.pinWaiters--
		s.putMu.Unlock()
		if cancelled {
			s.clientAborts.Add(1)
			http.Error(w, "client cancelled", http.StatusBadRequest)
			return
		}
		if leader.stored {
			_ = r.Body.Close()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		// The leader failed: store this body instead, as the leader unless
		// another got there.
	}
	defer func() {
		s.putMu.Lock()
		delete(s.putPending, sha)
		s.putMu.Unlock()
		close(flight.done)
	}()
	if !s.acquirePutSlot(w, r) {
		return
	}
	defer func() {
		s.activePuts.Add(-1)
		<-s.putSlots
	}()
	r.Body = http.MaxBytesReader(w, r.Body, s.store.maxObjectBytes+1)
	created, size, err := s.store.PutClass(r.Context(), sha, r.Body, chunkclass.Name(class))
	flight.stored = err == nil
	if err != nil {
		if r.Context().Err() != nil {
			// The body stopped arriving because the caller hung up. The status
			// barely matters — nobody is listening — but the accounting does:
			// this is not a refusal and it is not a node fault.
			s.clientAborts.Add(1)
			http.Error(w, "client cancelled", http.StatusBadRequest)
			return
		}
		s.writePutError(w, err)
		return
	}
	if created {
		s.bytesStored.Add(uint64(size))
		countVol(r, &s.volBytesStored, uint64(size))
		s.byClass[class].bytesStored.Add(uint64(size))
		w.WriteHeader(http.StatusCreated)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// acquirePutSlot admits one PUT into the bounded write pool, waiting up to
// putSlotWait for a slot instead of refusing the instant the pool is busy.
// Producers deliberately push wider than this pool, so the old instant refusal
// converted ordinary burstiness into permanently discarded writes — the caller
// treats a 503 as a failed fill, not as backpressure.
//
// Waiting costs no memory: the request body is not read until the slot is won,
// and the outer data-plane cap already bounds how many requests can be in this
// function at once. It reports whether the caller owns a slot; when it returns
// false it has already written the response.
func (s *Server) acquirePutSlot(w http.ResponseWriter, r *http.Request) bool {
	if s.putSlotWait <= 0 {
		// Operator escape hatch: PT_CACHE_PUT_SLOT_WAIT_MS=0 restores the
		// original cliff without a rebuild.
		select {
		case s.putSlots <- struct{}{}:
			s.trackPutAdmission()
			return true
		default:
			s.rejectSaturatedPut(w)
			return false
		}
	}
	timer := time.NewTimer(s.putSlotWait)
	defer timer.Stop()
	select {
	case s.putSlots <- struct{}{}:
		s.trackPutAdmission()
		return true
	case <-r.Context().Done():
		// The producer gave up first. Nothing about this node failed, so it
		// must not land in either the rejection or the error accounting.
		s.clientAborts.Add(1)
		http.Error(w, "client cancelled", http.StatusBadRequest)
		return false
	case <-timer.C:
		s.rejectSaturatedPut(w)
		return false
	}
}

func (s *Server) trackPutAdmission() {
	active := s.activePuts.Add(1)
	for peak := s.peakPuts.Load(); active > peak && !s.peakPuts.CompareAndSwap(peak, active); peak = s.peakPuts.Load() {
	}
}

func (s *Server) rejectSaturatedPut(w http.ResponseWriter) {
	s.rejectPut(&s.rejectedPutSlots)
	w.Header().Set("Retry-After", "1")
	http.Error(w, "too many concurrent puts", http.StatusServiceUnavailable)
}

// rejectPut records one refusal under both its specific reason and the umbrella
// counter, so the published rejected_total keeps its existing meaning while the
// write path finally says which of four unrelated things happened.
func (s *Server) rejectPut(reason *atomic.Uint64) {
	reason.Add(1)
	s.rejected.Add(1)
}

// writePutError owns the accounting for a failed store write. A refusal we can
// name is a rejection; anything left over is a genuine node fault and the only
// thing that may touch the errors counter. Previously the caller bumped
// `rejected` for every failure *and* this function bumped `errors` for the
// unrecognised ones, so real faults were double-counted and invisible inside a
// far larger rejection total.
func (s *Server) writePutError(w http.ResponseWriter, err error) {
	var maxBytesError *http.MaxBytesError
	switch {
	case errors.Is(err, ErrInvalidID):
		s.rejectPut(&s.rejectedPutMedia)
		http.Error(w, "invalid chunk id", http.StatusBadRequest)
	case errors.Is(err, ErrTooLarge):
		s.rejectPut(&s.rejectedPutMedia)
		http.Error(w, "chunk too large", http.StatusRequestEntityTooLarge)
	case errors.As(err, &maxBytesError):
		s.rejectPut(&s.rejectedPutMedia)
		http.Error(w, "chunk too large", http.StatusRequestEntityTooLarge)
	case errors.Is(err, ErrVerify):
		s.rejectPut(&s.rejectedPutVerify)
		http.Error(w, "chunk verification failed", http.StatusUnprocessableEntity)
	// Before the ErrCapacity case, which the floor sentinel deliberately wraps:
	// order here is what keeps the status 507. A 500 would be classified by the
	// host client as a transport fault and retried, against a node that is
	// telling it the exact truth.
	case errors.Is(err, ErrFilesystemFloor):
		s.rejectedPutFloor.Add(1)
		s.rejectPut(&s.rejectedPutCapacity)
		http.Error(w, "cache filesystem floor reached", http.StatusInsufficientStorage)
	case errors.Is(err, ErrCapacity):
		s.rejectPut(&s.rejectedPutCapacity)
		http.Error(w, "cache capacity exhausted", http.StatusInsufficientStorage)
	default:
		s.errors.Add(1)
		http.Error(w, "cache write failed", http.StatusInternalServerError)
	}
}

func (s *Server) metrics(w http.ResponseWriter, r *http.Request) {
	if !methodOnly(w, r, http.MethodGet) {
		return
	}
	st := s.store.Stats()
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	metrics := []struct {
		name  string
		value uint64
	}{
		{"platinum_regional_cache_get_requests_total", s.gets.Load()},
		{"platinum_regional_cache_put_requests_total", s.puts.Load()},
		{"platinum_regional_cache_hits_total", s.hits.Load()},
		{"platinum_regional_cache_misses_total", s.misses.Load()},
		{"platinum_regional_cache_auth_failures_total", s.authFailures.Load()},
		{"platinum_regional_cache_rejected_total", s.rejected.Load()},
		{"platinum_regional_cache_get_rejected_total", s.rejectedGets.Load()},
		{"platinum_regional_cache_data_rejected_total", s.rejectedData.Load()},
		{"platinum_regional_cache_put_rejected_admission_total", s.rejectedPutAdmission.Load()},
		{"platinum_regional_cache_put_rejected_slots_total", s.rejectedPutSlots.Load()},
		{"platinum_regional_cache_put_rejected_media_total", s.rejectedPutMedia.Load()},
		{"platinum_regional_cache_put_rejected_verify_total", s.rejectedPutVerify.Load()},
		{"platinum_regional_cache_put_rejected_capacity_total", s.rejectedPutCapacity.Load()},
		{"platinum_regional_cache_put_rejected_floor_total", s.rejectedPutFloor.Load()},
		{"platinum_regional_cache_client_aborts_total", s.clientAborts.Load()},
		{"platinum_regional_cache_errors_total", s.errors.Load()},
		{"platinum_regional_cache_bytes_served_total", s.bytesServed.Load()},
		{"platinum_regional_cache_bytes_stored_total", s.bytesStored.Load()},
		{"platinum_regional_cache_put_coalesced_total", s.coalescedPuts.Load()},
		{"platinum_regional_cache_evictions_total", st.Evictions},
		{"platinum_regional_cache_vol_get_requests_total", s.volGets.Load()},
		{"platinum_regional_cache_vol_hits_total", s.volHits.Load()},
		{"platinum_regional_cache_vol_misses_total", s.volMisses.Load()},
		{"platinum_regional_cache_vol_put_requests_total", s.volPuts.Load()},
		{"platinum_regional_cache_vol_put_rejected_total", s.rejectedVolPuts.Load()},
		{"platinum_regional_cache_vol_bytes_served_total", s.volBytesServed.Load()},
		{"platinum_regional_cache_vol_bytes_stored_total", s.volBytesStored.Load()},
		{"platinum_regional_cache_cold_hints_total", s.coldHints.Load()},
	}
	for _, m := range metrics {
		_, _ = fmt.Fprintf(w, "%s %d\n", m.name, m.value)
	}
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_capacity_bytes %d\n", st.CapacityBytes)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_high_watermark_bytes %d\n", st.HighBytes)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_low_watermark_bytes %d\n", st.LowBytes)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_used_bytes %d\n", st.UsedBytes)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_reserved_bytes %d\n", st.ReservedBytes)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_physical_reserved_bytes %d\n", st.PhysicalReservedBytes)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_filesystem_available_bytes %d\n", st.FilesystemAvailableBytes)
	// Bytes say nothing about inodes, and a cache of small objects exhausts
	// them first. Both are 0 on a filesystem that does not account inodes.
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_filesystem_free_inodes %d\n", st.FilesystemFreeInodes)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_filesystem_total_inodes %d\n", st.FilesystemTotalInodes)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_min_free_bytes %d\n", st.MinFreeBytes)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_entries %d\n", st.Entries)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_index_limit %d\n", st.MaxIndexEntries)
	// 1 when the FILESYSTEM set the index limit rather than the configuration —
	// a node quietly running at a fraction of its intended index.
	if st.IndexLimitedBy == "" {
		_, _ = io.WriteString(w, "platinum_regional_cache_index_limited_by_filesystem 0\n")
	} else {
		_, _ = io.WriteString(w, "platinum_regional_cache_index_limited_by_filesystem 1\n")
	}
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_index_memory_limit_bytes %d\n", st.MaxIndexMemoryBytes)
	if st.DiskHealthy {
		_, _ = io.WriteString(w, "platinum_regional_cache_disk_healthy 1\n")
	} else {
		_, _ = io.WriteString(w, "platinum_regional_cache_disk_healthy 0\n")
	}
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_get_active %d\n", s.activeGets.Load())
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_get_peak %d\n", s.peakGets.Load())
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_get_limit %d\n", s.getLimit)
	// The write pool was the one saturated resource with no visibility at all,
	// while gets and data both exported active/peak/limit.
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_put_active %d\n", s.activePuts.Load())
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_put_peak %d\n", s.peakPuts.Load())
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_put_limit %d\n", s.putLimit)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_data_active %d\n", s.activeData.Load())
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_data_peak %d\n", s.peakData.Load())
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_data_limit %d\n", s.dataLimit)
	// The share of the data plane writes may occupy. When peak sits at the limit
	// while get_active stays well under get_limit, the node is doing exactly what
	// it should: absorbing what writes it can without spending a read's slot.
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_write_active %d\n", s.activeWrites.Load())
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_write_peak %d\n", s.peakWrites.Load())
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_write_limit %d\n", s.writeLimit)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_vol_write_limit %d\n", s.volWriteLimit)
	for _, c := range s.ClassTraffic() {
		for _, m := range []struct {
			name  string
			value uint64
		}{
			{"get_requests_total", c.Gets}, {"hits_total", c.Hits}, {"put_requests_total", c.Puts},
			{"bytes_served_total", c.BytesServed}, {"bytes_stored_total", c.BytesStored},
		} {
			_, _ = fmt.Fprintf(w, "platinum_regional_cache_class_%s{class=%q} %d\n", m.name, c.Class, m.value)
		}
	}
	for _, c := range s.store.ClassStats() {
		_, _ = fmt.Fprintf(w, "platinum_regional_cache_class_entries{class=%q} %d\n", c.Class, c.Entries)
		_, _ = fmt.Fprintf(w, "platinum_regional_cache_class_bytes{class=%q} %d\n", c.Class, c.Bytes)
		_, _ = fmt.Fprintf(w, "platinum_regional_cache_class_unread_bytes{class=%q} %d\n", c.Class, c.UnreadBytes)
		_, _ = fmt.Fprintf(w, "platinum_regional_cache_class_evicted_bytes_total{class=%q} %d\n", c.Class, c.EvictedBytes)
	}
	copied, handedOff, replFailed := ReplicationTotals()
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_replication_copied_total %d\n", copied)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_replication_handed_off_total %d\n", handedOff)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_replication_failed_total %d\n", replFailed)
	ev := s.store.Eviction()
	evictingLive := 0
	if ev.EvictingLive {
		evictingLive = 1
	}
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_evicting_live %d\n", evictingLive)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_liveset_age_seconds %d\n", ev.LivesetAgeS)
	for _, r := range ev.Ranks {
		_, _ = fmt.Fprintf(w, "platinum_regional_cache_rank_entries{rank=%q} %d\n", r.Rank, r.Entries)
		_, _ = fmt.Fprintf(w, "platinum_regional_cache_rank_bytes{rank=%q} %d\n", r.Rank, r.Bytes)
		_, _ = fmt.Fprintf(w, "platinum_regional_cache_rank_evictions_total{rank=%q} %d\n", r.Rank, r.Evictions)
		_, _ = fmt.Fprintf(w, "platinum_regional_cache_rank_evicted_bytes_total{rank=%q} %d\n", r.Rank, r.EvictedBytes)
	}
}

// ClassTrafficStat is one class's request counters since the process started.
type ClassTrafficStat struct {
	Class       string `json:"class"`
	Gets        uint64 `json:"gets"`
	Hits        uint64 `json:"hits"`
	Puts        uint64 `json:"puts"`
	BytesServed uint64 `json:"bytes_served"`
	BytesStored uint64 `json:"bytes_stored"`
}

// ClassTraffic lists every class that has seen a request.
func (s *Server) ClassTraffic() []ClassTrafficStat {
	out := make([]ClassTrafficStat, 0, numClasses)
	for i := range s.byClass {
		c := &s.byClass[i]
		st := ClassTrafficStat{Class: chunkclass.Label(i), Gets: c.gets.Load(), Hits: c.hits.Load(),
			Puts: c.puts.Load(), BytesServed: c.bytesServed.Load(), BytesStored: c.bytesStored.Load()}
		if st.Gets == 0 && st.Puts == 0 {
			continue
		}
		out = append(out, st)
	}
	return out
}

// NodeStats is GET /v1/stats: what this node holds and serves, per chunk
// class, for hosts and operators. Hosts read it with their ordinary grant.
type NodeStats struct {
	Entries   int                `json:"entries"`
	UsedBytes int64              `json:"used_bytes"`
	HighBytes int64              `json:"high_bytes"`
	Evictions uint64             `json:"evictions"`
	Classes   []ClassStat        `json:"classes"`
	Traffic   []ClassTrafficStat `json:"traffic"`
	EvictionState
}

// Stats is the node's NodeStats now.
func (s *Server) Stats() NodeStats {
	st := s.store.Stats()
	return NodeStats{
		Entries: st.Entries, UsedBytes: st.UsedBytes, HighBytes: st.HighBytes, Evictions: st.Evictions,
		Classes: s.store.ClassStats(), Traffic: s.ClassTraffic(),
		EvictionState: s.store.Eviction(),
	}
}

func (s *Server) stats(w http.ResponseWriter, r *http.Request) {
	if !methodOnly(w, r, http.MethodGet) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(s.Stats())
}

// shaBatch is the body of POST /v1/cold and /v1/has.
type shaBatch struct {
	SHAs []string `json:"shas"`
}

// readSHABatch decodes a bounded batch of valid SHAs, writing the error
// response itself when it cannot.
func readSHABatch(w http.ResponseWriter, r *http.Request) ([]string, bool) {
	if !methodOnly(w, r, http.MethodPost) {
		return nil, false
	}
	var body shaBatch
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, int64(MaxHintBatch)*72+1024))
	if err := dec.Decode(&body); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return nil, false
	}
	if len(body.SHAs) > MaxHintBatch {
		http.Error(w, "too many shas", http.StatusRequestEntityTooLarge)
		return nil, false
	}
	for _, sha := range body.SHAs {
		if !ValidSHA256(sha) {
			http.Error(w, "invalid chunk id", http.StatusBadRequest)
			return nil, false
		}
	}
	return body.SHAs, true
}

// cold serves POST /v1/cold: a host replaced the manifest that last used
// these objects. It only reorders eviction.
func (s *Server) cold(w http.ResponseWriter, r *http.Request) {
	shas, ok := readSHABatch(w, r)
	if !ok {
		return
	}
	marked := s.store.Cold(shas)
	s.coldHints.Add(uint64(marked))
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]int{"marked": marked})
}

// has serves POST /v1/has: which of these objects this node holds, so a
// caller can skip re-sending what is already here.
func (s *Server) has(w http.ResponseWriter, r *http.Request) {
	shas, ok := readSHABatch(w, r)
	if !ok {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(shaBatch{SHAs: s.store.Has(shas)})
}
