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
// read lock covers each operation, so a swapped client's workers cannot close
// under an active call.
type Manager struct {
	mu              sync.RWMutex
	dynamic         *Client
	dynamicExpires  time.Time
	dynamicTopology string
	static          *Client
	staticOnly      bool
	closed          bool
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
	m.mu.RLock()
	unchangedAndFresh := m.dynamic != nil && m.dynamicTopology == topology && m.dynamicExpires.After(time.Now().Add(15*time.Second))
	m.mu.RUnlock()
	if unchangedAndFresh {
		return nil
	}
	clientCfg := Config{}
	if cfg.HTTPClientConfig != nil {
		clientCfg = *cfg.HTTPClientConfig
	}
	clientCfg.Endpoints, clientCfg.BearerToken, clientCfg.HostID = cfg.Endpoints, cfg.Grant, cfg.HostID
	next, err := NewClient(clientCfg)
	if err != nil {
		return err
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		next.Close()
		return ErrDisabled
	}
	old := m.dynamic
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
	m.mu.RLock()
	defer m.mu.RUnlock()
	c := m.selected()
	if c == nil {
		return nil, ErrDisabled
	}
	return c.Get(ctx, sha)
}
func (m *Manager) Put(ctx context.Context, sha string, blob []byte) error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	c := m.selected()
	if c == nil {
		return ErrDisabled
	}
	return c.Put(ctx, sha, blob)
}
func (m *Manager) Snapshot() Metrics {
	m.mu.RLock()
	defer m.mu.RUnlock()
	c := m.selected()
	if c == nil {
		return Metrics{}
	}
	return c.Snapshot()
}
func (m *Manager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	d, s := m.dynamic, m.static
	m.dynamic, m.static = nil, nil
	m.mu.Unlock()
	if d != nil {
		d.Close()
	}
	if s != nil {
		s.Close()
	}
}
