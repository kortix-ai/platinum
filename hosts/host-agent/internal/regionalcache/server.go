package regionalcache

import (
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
)

type ServerConfig struct {
	Store             *Store
	BearerToken       string
	MaxConcurrentPuts int
}

type Server struct {
	store       *Store
	tokenDigest [sha256.Size]byte
	putSlots    chan struct{}

	gets         atomic.Uint64
	puts         atomic.Uint64
	hits         atomic.Uint64
	misses       atomic.Uint64
	authFailures atomic.Uint64
	rejected     atomic.Uint64
	errors       atomic.Uint64
	bytesServed  atomic.Uint64
	bytesStored  atomic.Uint64
}

func NewServer(cfg ServerConfig) (*Server, error) {
	if cfg.Store == nil {
		return nil, errors.New("regional cache: store is required")
	}
	if cfg.BearerToken == "" {
		return nil, errors.New("regional cache: bearer token is required")
	}
	if cfg.MaxConcurrentPuts <= 0 {
		return nil, errors.New("regional cache: max concurrent puts must be positive")
	}
	return &Server{
		store:       cfg.Store,
		tokenDigest: sha256.Sum256([]byte(cfg.BearerToken)),
		putSlots:    make(chan struct{}, cfg.MaxConcurrentPuts),
	}, nil
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", s.health)
	mux.HandleFunc("/readyz", s.ready)
	mux.HandleFunc("/metrics", s.requireAuth(s.metrics))
	mux.HandleFunc("/v1/chunks/", s.requireAuth(s.chunk))
	return securityHeaders(mux)
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		const prefix = "Bearer "
		header := r.Header.Get("Authorization")
		candidate := ""
		if strings.HasPrefix(header, prefix) && len(header) > len(prefix) {
			candidate = header[len(prefix):]
		}
		// Compare fixed-size digests so malformed and wrong-length tokens do
		// not create a length-dependent comparison path.
		digest := sha256.Sum256([]byte(candidate))
		if subtle.ConstantTimeCompare(digest[:], s.tokenDigest[:]) != 1 {
			s.authFailures.Add(1)
			w.Header().Set("WWW-Authenticate", `Bearer realm="regional-cache"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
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
	if !s.store.Ready() {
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
		s.errors.Add(1)
		return
	}
	s.bytesServed.Add(uint64(n))
}

func (s *Server) putChunk(w http.ResponseWriter, r *http.Request, sha string) {
	s.puts.Add(1)
	if ct := r.Header.Get("Content-Type"); ct != "application/octet-stream" {
		s.rejected.Add(1)
		http.Error(w, "content type must be application/octet-stream", http.StatusUnsupportedMediaType)
		return
	}
	if r.ContentLength > s.store.maxObjectBytes {
		s.rejected.Add(1)
		http.Error(w, "chunk too large", http.StatusRequestEntityTooLarge)
		return
	}
	select {
	case s.putSlots <- struct{}{}:
		defer func() { <-s.putSlots }()
	default:
		s.rejected.Add(1)
		w.Header().Set("Retry-After", "1")
		http.Error(w, "too many concurrent puts", http.StatusServiceUnavailable)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, s.store.maxObjectBytes+1)
	created, size, err := s.store.Put(r.Context(), sha, r.Body)
	if err != nil {
		s.rejected.Add(1)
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

func (s *Server) writePutError(w http.ResponseWriter, err error) {
	var maxBytesError *http.MaxBytesError
	switch {
	case errors.Is(err, ErrInvalidID):
		http.Error(w, "invalid chunk id", http.StatusBadRequest)
	case errors.Is(err, ErrTooLarge):
		http.Error(w, "chunk too large", http.StatusRequestEntityTooLarge)
	case errors.As(err, &maxBytesError):
		http.Error(w, "chunk too large", http.StatusRequestEntityTooLarge)
	case errors.Is(err, ErrVerify):
		http.Error(w, "chunk verification failed", http.StatusUnprocessableEntity)
	case errors.Is(err, ErrCapacity):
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
		{"platinum_regional_cache_errors_total", s.errors.Load()},
		{"platinum_regional_cache_bytes_served_total", s.bytesServed.Load()},
		{"platinum_regional_cache_bytes_stored_total", s.bytesStored.Load()},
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
	_, _ = fmt.Fprintf(w, "platinum_regional_cache_entries %d\n", st.Entries)
}
