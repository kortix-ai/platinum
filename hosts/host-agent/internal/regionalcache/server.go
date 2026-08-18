package regionalcache

import (
	"crypto/sha256"
	"crypto/subtle"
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
	putSlotWait    time.Duration
	putMu          sync.Mutex
	putPending     map[string]struct{}
	serveData      atomic.Bool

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
	rejected            atomic.Uint64
	rejectedGets        atomic.Uint64
	rejectedPutSlots    atomic.Uint64
	rejectedPutMedia    atomic.Uint64
	rejectedPutVerify   atomic.Uint64
	rejectedPutCapacity atomic.Uint64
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
	ClientAborts         uint64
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
		putSlotWait:    cfg.PutSlotWait,
		putPending:     make(map[string]struct{}),
	}
	s.serveData.Store(true)
	return s, nil
}

func (s *Server) SetServeData(allow bool) { s.serveData.Store(allow) }

func (s *Server) Ready() bool { return s.serveData.Load() && s.store.Ready() }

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
		ClientAborts:        s.clientAborts.Load(),
	}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", s.health)
	mux.HandleFunc("/readyz", s.ready)
	mux.HandleFunc("/metrics", loopbackOnly(s.metrics))
	mux.HandleFunc("/v1/chunks/", s.requireDataAuth(s.chunk))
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

func (s *Server) requireDataAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// Bound the whole authenticated data plane before parsing or verifying
		// attacker-controlled grants. Per-method limits below protect file and
		// body resources; this outer cap protects CPU, TLS connections, and
		// Ed25519 verification while health/readiness remain independent.
		select {
		case s.dataSlots <- struct{}{}:
			active := s.activeData.Add(1)
			for peak := s.peakData.Load(); active > peak && !s.peakData.CompareAndSwap(peak, active); peak = s.peakData.Load() {
			}
			defer func() {
				s.activeData.Add(-1)
				<-s.dataSlots
			}()
		default:
			s.rejected.Add(1)
			s.rejectedData.Add(1)
			w.Header().Set("Retry-After", "1")
			http.Error(w, "too many concurrent cache requests", http.StatusServiceUnavailable)
			return
		}
		if !s.serveData.Load() {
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

func (s *Server) getChunk(w http.ResponseWriter, r *http.Request, sha string) {
	s.gets.Add(1)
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
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		s.errors.Add(1)
		http.Error(w, "cache read failed", http.StatusInternalServerError)
		return
	}
	defer f.Close()
	s.hits.Add(1)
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
}

func (s *Server) putChunk(w http.ResponseWriter, r *http.Request, sha string) {
	s.puts.Add(1)
	if ct := r.Header.Get("Content-Type"); ct != "application/octet-stream" {
		s.rejectPut(&s.rejectedPutMedia)
		http.Error(w, "content type must be application/octet-stream", http.StatusUnsupportedMediaType)
		return
	}
	if r.ContentLength > s.store.maxObjectBytes {
		s.rejectPut(&s.rejectedPutMedia)
		http.Error(w, "chunk too large", http.StatusRequestEntityTooLarge)
		return
	}
	// Coalesce identical fills before consuming a scarce verification/write
	// worker. The active leader owns the body and publication; later requests
	// are accepted as redundant asynchronous work and their bodies are closed
	// without verification. This keeps a same-SHA stampede from rejecting an
	// unrelated hot object during a regional burst.
	s.putMu.Lock()
	if _, pending := s.putPending[sha]; pending {
		s.putMu.Unlock()
		s.coalescedPuts.Add(1)
		_ = r.Body.Close()
		w.WriteHeader(http.StatusAccepted)
		return
	}
	s.putPending[sha] = struct{}{}
	s.putMu.Unlock()
	defer func() {
		s.putMu.Lock()
		delete(s.putPending, sha)
		s.putMu.Unlock()
	}()
	if !s.acquirePutSlot(w, r) {
		return
	}
	defer func() {
		s.activePuts.Add(-1)
		<-s.putSlots
	}()
	r.Body = http.MaxBytesReader(w, r.Body, s.store.maxObjectBytes+1)
	created, size, err := s.store.Put(r.Context(), sha, r.Body)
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
		{"platinum_regional_cache_put_rejected_slots_total", s.rejectedPutSlots.Load()},
		{"platinum_regional_cache_put_rejected_media_total", s.rejectedPutMedia.Load()},
		{"platinum_regional_cache_put_rejected_verify_total", s.rejectedPutVerify.Load()},
		{"platinum_regional_cache_put_rejected_capacity_total", s.rejectedPutCapacity.Load()},
		{"platinum_regional_cache_client_aborts_total", s.clientAborts.Load()},
		{"platinum_regional_cache_errors_total", s.errors.Load()},
		{"platinum_regional_cache_bytes_served_total", s.bytesServed.Load()},
		{"platinum_regional_cache_bytes_stored_total", s.bytesStored.Load()},
		{"platinum_regional_cache_put_coalesced_total", s.coalescedPuts.Load()},
		{"platinum_regional_cache_evictions_total", st.Evictions},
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
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_entries %d\n", st.Entries)
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_index_limit %d\n", st.MaxIndexEntries)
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
}
