package regionalcache

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultRequestTimeout = 750 * time.Millisecond
	defaultFillTimeout    = 2 * time.Second
	defaultMaxBlobBytes   = 2 << 20
	defaultFillQueue      = 256
	defaultFillWorkers    = 2
	defaultOpenAfter      = 3
	defaultOpenFor        = 5 * time.Second
)

var (
	ErrDisabled = errors.New("regional cache disabled")
	// ErrMiss is dependency-neutral so the CAS materializer can recognize a
	// normal miss without importing this package (and this package need not
	// import cas). It is intentionally compatible with fs.ErrNotExist.
	ErrMiss        = fs.ErrNotExist
	ErrQueueFull   = errors.New("regional cache fill queue full")
	ErrUnavailable = errors.New("regional cache unavailable")
)

// Endpoint is one disposable cache worker. Weight is relative capacity; a
// worker with twice the usable bytes should normally receive weight 2.
type Endpoint struct {
	URL    string
	Weight float64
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
	FillWorkers    int
	MaxReadNodes   int
	OpenAfter      int
	OpenFor        time.Duration
	HTTPClient     *http.Client
}

type endpointState struct {
	base   *url.URL
	weight float64

	mu        sync.Mutex
	failures  int
	openUntil time.Time
}

func (e *endpointState) available(now time.Time) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return !now.Before(e.openUntil)
}

func (e *endpointState) success() {
	e.mu.Lock()
	e.failures = 0
	e.openUntil = time.Time{}
	e.mu.Unlock()
}

func (e *endpointState) failure(now time.Time, openAfter int, openFor time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.failures++
	if e.failures >= openAfter {
		e.openUntil = now.Add(openFor)
	}
}

type fillRequest struct {
	sha  string
	blob []byte
}

// Metrics is a lock-free snapshot suitable for host heartbeat metadata and
// tests. It deliberately distinguishes misses from failures: a miss is normal,
// while a timeout/corrupt response is operationally actionable.
type Metrics struct {
	Hits         uint64
	Misses       uint64
	Errors       uint64
	CircuitSkips uint64
	BytesRead    uint64
	FillsQueued  uint64
	FillsStored  uint64
	FillsDropped uint64
	FillErrors   uint64
}

type counters struct {
	hits, misses, errs, circuitSkips atomic.Uint64
	bytesRead                        atomic.Uint64
	fillsQueued, fillsStored         atomic.Uint64
	fillsDropped, fillErrs           atomic.Uint64
}

// Client implements cas.EncodedChunkCache without importing the cas package.
// Get is bounded and synchronous; Put copies into a bounded background queue so
// a cache fill can never extend a sandbox resume's critical path.
type Client struct {
	endpoints      []*endpointState
	token          string
	hostID         string
	http           *http.Client
	requestTimeout time.Duration
	fillTimeout    time.Duration
	maxBlobBytes   int64
	maxReadNodes   int
	openAfter      int
	openFor        time.Duration

	ctx     context.Context
	cancel  context.CancelFunc
	fills   chan fillRequest
	wg      sync.WaitGroup
	metrics counters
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
	if cfg.FillWorkers <= 0 {
		cfg.FillWorkers = defaultFillWorkers
	}
	if cfg.MaxReadNodes <= 0 {
		// One weighted-rendezvous owner per chunk. A miss or failure falls
		// directly through to authoritative S3 instead of probing the region and
		// multiplying latency/load across cache nodes. Tests and future measured
		// hot-key policy can opt into more explicitly.
		cfg.MaxReadNodes = 1
	}
	if cfg.OpenAfter <= 0 {
		cfg.OpenAfter = defaultOpenAfter
	}
	if cfg.OpenFor <= 0 {
		cfg.OpenFor = defaultOpenFor
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{}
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
		states = append(states, &endpointState{base: u, weight: weight})
	}

	ctx, cancel := context.WithCancel(context.Background())
	c := &Client{
		endpoints:      states,
		token:          cfg.BearerToken,
		hostID:         strings.TrimSpace(cfg.HostID),
		http:           cfg.HTTPClient,
		requestTimeout: cfg.RequestTimeout,
		fillTimeout:    cfg.FillTimeout,
		maxBlobBytes:   cfg.MaxBlobBytes,
		maxReadNodes:   min(cfg.MaxReadNodes, len(states)),
		openAfter:      cfg.OpenAfter,
		openFor:        cfg.OpenFor,
		ctx:            ctx,
		cancel:         cancel,
		fills:          make(chan fillRequest, cfg.FillQueue),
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
}

func (c *Client) Snapshot() Metrics {
	return Metrics{
		Hits: c.metrics.hits.Load(), Misses: c.metrics.misses.Load(),
		Errors: c.metrics.errs.Load(), CircuitSkips: c.metrics.circuitSkips.Load(),
		BytesRead: c.metrics.bytesRead.Load(), FillsQueued: c.metrics.fillsQueued.Load(),
		FillsStored: c.metrics.fillsStored.Load(), FillsDropped: c.metrics.fillsDropped.Load(),
		FillErrors: c.metrics.fillErrs.Load(),
	}
}

func (c *Client) Get(ctx context.Context, sha string) ([]byte, error) {
	if !validSHA(sha) {
		return nil, fmt.Errorf("invalid chunk sha")
	}
	order := c.order(sha)
	var lastErr error
	tried := 0
	for _, ep := range order {
		if tried >= c.maxReadNodes {
			break
		}
		if !ep.available(time.Now()) {
			c.metrics.circuitSkips.Add(1)
			continue
		}
		tried++
		blob, status, err := c.getOne(ctx, ep, sha)
		switch {
		case err == nil && status == http.StatusOK:
			ep.success()
			c.metrics.hits.Add(1)
			c.metrics.bytesRead.Add(uint64(len(blob)))
			return blob, nil
		case err == nil && status == http.StatusNotFound:
			ep.success()
			c.metrics.misses.Add(1)
			lastErr = ErrMiss
		default:
			ep.failure(time.Now(), c.openAfter, c.openFor)
			c.metrics.errs.Add(1)
			if err != nil {
				lastErr = err
			} else {
				lastErr = fmt.Errorf("cache endpoint returned status %d", status)
			}
		}
	}
	if lastErr == nil {
		lastErr = ErrUnavailable
	}
	return nil, lastErr
}

func (c *Client) getOne(parent context.Context, ep *endpointState, sha string) ([]byte, int, error) {
	ctx, cancel := context.WithTimeout(parent, c.requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, chunkURL(ep.base, sha), nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	if c.hostID != "" {
		req.Header.Set("X-Platinum-Host-ID", c.hostID)
	}
	resp, err := c.http.Do(req)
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
	req := fillRequest{sha: sha, blob: bytes.Clone(encoded)}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.ctx.Done():
		return ErrUnavailable
	case c.fills <- req:
		c.metrics.fillsQueued.Add(1)
		return nil
	default:
		c.metrics.fillsDropped.Add(1)
		return ErrQueueFull
	}
}

func (c *Client) fillWorker() {
	defer c.wg.Done()
	for {
		select {
		case <-c.ctx.Done():
			return
		case fill := <-c.fills:
			if err := c.putOne(fill); err != nil {
				c.metrics.fillErrs.Add(1)
			} else {
				c.metrics.fillsStored.Add(1)
			}
		}
	}
}

func (c *Client) putOne(fill fillRequest) error {
	order := c.order(fill.sha)
	if len(order) == 0 {
		return ErrUnavailable
	}
	ep := order[0]
	if !ep.available(time.Now()) {
		return ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(c.ctx, c.fillTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, chunkURL(ep.base, fill.sha), bytes.NewReader(fill.blob))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	if c.hostID != "" {
		req.Header.Set("X-Platinum-Host-ID", c.hostID)
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.ContentLength = int64(len(fill.blob))
	resp, err := c.http.Do(req)
	if err != nil {
		ep.failure(time.Now(), c.openAfter, c.openFor)
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusNoContent {
		ep.failure(time.Now(), c.openAfter, c.openFor)
		return fmt.Errorf("cache fill returned status %d", resp.StatusCode)
	}
	ep.success()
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
