package regionalcache

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

type DynamicConfig struct {
	Endpoints        []Endpoint
	Grant            string
	GrantExpiresAt   time.Time
	HostID           string
	HTTPClientConfig *Config
}

// Manager atomically swaps heartbeat-discovered clients. An explicitly-created
// legacy manager remains static-only; it is never a discovery fallback. Its
// Calls snapshot the selected client under the read lock, then release it before
// doing network I/O. Client.Close is safe to race with an in-flight request, and
// grant refreshes must not convoy behind a slow cache node.
type Manager struct {
	mu              sync.RWMutex
	dynamic         *Client
	dynamicExpires  time.Time
	dynamicTopology string
	static          *Client
	staticOnly      bool
	closed          bool
	verifier        func(string, []byte) ([]byte, error)
	retired         Metrics
}

func NewManager(static *Client) *Manager { return &Manager{static: static} }

// NewStaticManager creates the explicitly opted-in legacy mode. It can never
// adopt a CP-issued signed topology, which prevents static fleet credentials
// from being silently combined with the normal short-lived grant path.
func NewStaticManager(static *Client) *Manager {
	return &Manager{static: static, staticOnly: true}
}

func (m *Manager) Update(cfg DynamicConfig) error {
	m.mu.RLock()
	closed := m.closed
	m.mu.RUnlock()
	if closed {
		return ErrDisabled
	}
	if m.staticOnly {
		return errors.New("regional cache: legacy static mode cannot accept signed discovery")
	}
	if len(cfg.Endpoints) == 0 || cfg.Grant == "" {
		m.ClearDynamic()
		return nil
	}
	if cfg.HostID == "" || !cfg.GrantExpiresAt.After(time.Now().Add(2*time.Second)) {
		return errors.New("regional cache: dynamic grant is missing or too close to expiry")
	}
	topology := ""
	for _, ep := range cfg.Endpoints {
		topology += ep.URL + "\x00" + fmt.Sprintf("%g", ep.Weight) + "\x00"
	}
	// Grants rotate much more frequently than topology. Refresh the token and
	// expiry in place so endpoint breaker state, counters, and fill workers
	// survive every heartbeat/key rotation.
	m.mu.Lock()
	if m.dynamic != nil && m.dynamicTopology == topology {
		m.dynamic.setBearerToken(cfg.Grant)
		m.dynamicExpires = cfg.GrantExpiresAt
		m.mu.Unlock()
		return nil
	}
	verifier := m.verifier
	m.mu.Unlock()
	clientCfg := Config{}
	if cfg.HTTPClientConfig != nil {
		clientCfg = *cfg.HTTPClientConfig
	}
	clientCfg.Endpoints, clientCfg.BearerToken, clientCfg.HostID = cfg.Endpoints, cfg.Grant, cfg.HostID
	next, err := NewClient(clientCfg)
	if err != nil {
		return err
	}
	next.SetVerifier(verifier)
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		next.Close()
		return ErrDisabled
	}
	old := m.dynamic
	if old != nil {
		m.retired = addMetrics(m.retired, old.Snapshot())
	}
	m.dynamic, m.dynamicExpires, m.dynamicTopology = next, cfg.GrantExpiresAt, topology
	m.mu.Unlock()
	if old != nil {
		old.Close()
	}
	return nil
}

func (m *Manager) ClearDynamic() {
	m.mu.Lock()
	old := m.dynamic
	if old != nil {
		m.retired = addMetrics(m.retired, old.Snapshot())
	}
	m.dynamic = nil
	m.dynamicExpires = time.Time{}
	m.dynamicTopology = ""
	m.mu.Unlock()
	if old != nil {
		old.Close()
	}
}

func (m *Manager) selected() *Client {
	if m.dynamic != nil && time.Now().Before(m.dynamicExpires) {
		return m.dynamic
	}
	return m.static
}

func (m *Manager) Get(ctx context.Context, sha string) ([]byte, error) {
	blob, _, err := m.GetVerified(ctx, sha)
	return blob, err
}

func (m *Manager) GetVerified(ctx context.Context, sha string) ([]byte, []byte, error) {
	if m == nil {
		return nil, nil, ErrDisabled
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return nil, nil, ErrDisabled
	}
	return c.GetVerified(ctx, sha)
}
func (m *Manager) Put(ctx context.Context, sha string, blob []byte) error {
	if m == nil {
		return ErrDisabled
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return ErrDisabled
	}
	return c.Put(ctx, sha, blob)
}

func (m *Manager) PutProducer(ctx context.Context, sha string, blob []byte) error {
	if m == nil {
		return ErrDisabled
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return ErrDisabled
	}
	return c.PutProducer(ctx, sha, blob)
}
func (m *Manager) Snapshot() Metrics {
	if m == nil {
		return Metrics{}
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	total := m.retired
	if m.dynamic != nil {
		total = addMetrics(total, m.dynamic.Snapshot())
	}
	if m.static != nil && m.static != m.dynamic {
		total = addMetrics(total, m.static.Snapshot())
	}
	return total
}

// SetVerifier applies a CAS wire verifier to every live and future client.
// Host-agent installs this before accepting heartbeat discovery so corrupt
// HTTP 200 responses feed endpoint health rather than only the outer fallback.
func (m *Manager) SetVerifier(verify func(string, []byte) ([]byte, error)) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.verifier = verify
	if m.dynamic != nil {
		m.dynamic.SetVerifier(verify)
	}
	if m.static != nil {
		m.static.SetVerifier(verify)
	}
	m.mu.Unlock()
}

func addMetrics(a, b Metrics) Metrics {
	return Metrics{
		Hits: a.Hits + b.Hits, Misses: a.Misses + b.Misses,
		Errors: a.Errors + b.Errors, CircuitSkips: a.CircuitSkips + b.CircuitSkips,
		BytesRead:   a.BytesRead + b.BytesRead,
		FillsQueued: a.FillsQueued + b.FillsQueued, FillsCoalesced: a.FillsCoalesced + b.FillsCoalesced,
		FillsStored:  a.FillsStored + b.FillsStored,
		FillsDropped: a.FillsDropped + b.FillsDropped, FillErrors: a.FillErrors + b.FillErrors,
		Corruptions: a.Corruptions + b.Corruptions, SlowResponses: a.SlowResponses + b.SlowResponses,
	}
}
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	d, s := m.dynamic, m.static
	if d != nil {
		m.retired = addMetrics(m.retired, d.Snapshot())
	}
	if s != nil && s != d {
		m.retired = addMetrics(m.retired, s.Snapshot())
	}
	m.dynamic, m.static = nil, nil
	m.mu.Unlock()
	if d != nil {
		d.Close()
	}
	if s != nil {
		s.Close()
	}
}
