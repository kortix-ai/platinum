package regionalcache

import (
	"context"
	"encoding/hex"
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
	dynamicVetoed   bool
	static          *Client
	staticOnly      bool
	closed          bool
	verifier        func(string, []byte) ([]byte, error)
	retired         Metrics

	// Producer-path deadness detector. On 2026-08-21 one prod host missed its
	// private-network VLAN entirely: every producer fill failed instantly, the
	// L2 cache silently served that host's chunks to nobody, and the only
	// evidence was a counter in a per-upload log line nobody reads. A path
	// that is 100% dead while a grant is active is an operator error (a
	// missing route, a broken pin, a dead node), not background noise — it
	// alerts ONCE per continuous breakage and re-arms on the first success.
	// alertFn is captureErr in the host-agent; nil in tests and library use.
	//
	// A count alone is not deadness: suppressed fills at stop-snapshot burst
	// rate cross 512 inside one 30 s fill window on a healthy node, which paged
	// 124 times in 3 days on paths whose fills succeeded seconds later. A run
	// must also span producerDeadMinSpan, and a silence longer than that span
	// starts a new run, so an upload that ended inside a window is not stitched
	// to the next upload's slot-busy prefix (64 workers vs 8 write slots).
	alertFn             func(error)
	consecFillErrs      int64
	consecFillErrsSince time.Time // first counted failure of the current run
	lastFillErrAt       time.Time // most recent counted failure
	producerPathAlerted bool
	now                 func() time.Time // nil = time.Now; tests pin it
}

// producerDeadAfter is how many CONSECUTIVE failed producer fills, spanning at
// least producerDeadMinSpan, declare the path dead. One big memory manifest is ~2000 fills, so a fully-broken path
// crosses this inside its first upload; a healthy path with a few-percent
// error rate has a success long before 512 and keeps resetting.
const producerDeadAfter = 512

// producerDeadMinSpan is how long a run of failed fills must last before it
// counts as a dead path. It is longer than any jittered fill/read suppression
// window (max 39 s), the 45 s grant TTL and a heartbeat stall; a host missing
// its private-network VLAN still pages within minutes of L2 being enabled.
const producerDeadMinSpan = 5 * time.Minute

func (m *Manager) clock() time.Time {
	if m.now != nil {
		return m.now()
	}
	return time.Now()
}

func NewManager(static *Client) *Manager { return &Manager{static: static} }

// SetAlertFunc installs the callback the producer-deadness detector fires
// through. Call once at wiring time, before the manager serves traffic.
func (m *Manager) SetAlertFunc(fn func(error)) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.alertFn = fn
	m.mu.Unlock()
}

// noteProducerOutcome feeds the deadness detector. Counting lives here — above
// the per-endpoint circuits — because suppressed fills (circuit already open)
// are exactly what a dead path produces after its first window, and they must
// keep counting toward deadness rather than reset or stall it.
func (m *Manager) noteProducerOutcome(err error) {
	var fire func(error)
	m.mu.Lock()
	if err == nil {
		m.consecFillErrs = 0
		m.producerPathAlerted = false
	} else {
		now := m.clock()
		// A silence longer than the span ends the run. producerPathAlerted is
		// deliberately kept: only a success re-arms, or a long outage with
		// sparse uploads would page once per gap.
		if m.consecFillErrs > 0 && now.Sub(m.lastFillErrAt) > producerDeadMinSpan {
			m.consecFillErrs = 0
		}
		if m.consecFillErrs == 0 {
			m.consecFillErrsSince = now
		}
		m.lastFillErrAt = now
		m.consecFillErrs++
		if m.consecFillErrs >= producerDeadAfter && now.Sub(m.consecFillErrsSince) >= producerDeadMinSpan &&
			!m.producerPathAlerted && m.alertFn != nil {
			m.producerPathAlerted = true
			fire = m.alertFn
		}
	}
	m.mu.Unlock()
	if fire != nil {
		// Fixed text on purpose: the alert text is the Better Stack
		// fingerprint, so counts and endpoints ride in tags, never here.
		fire(errors.New("regional cache producer path dead: every fill is failing while a grant is active — this host's chunks are not reaching the L2 cache (check the private-network route to the cache node, then the SPKI pin)"))
	}
}

// NewStaticManager creates the explicitly opted-in legacy mode. It can never
// adopt a CP-issued signed topology, which prevents static fleet credentials
// from being silently combined with the normal short-lived grant path.
func NewStaticManager(static *Client) *Manager {
	return &Manager{static: static, staticOnly: true}
}

// VetoDynamic permanently blocks this Manager from ever adopting a
// heartbeat-discovered topology, even one the control plane approves. It
// exists for exactly one caller: an explicit local
// PT_REGIONAL_CACHE_ENABLED=0/false. L2 enablement is now a control-plane
// decision delivered every heartbeat instead of a boot-time env gate, but
// the operator standing at the box still gets the last word — same as any
// other local override of a control-plane instruction.
func (m *Manager) VetoDynamic() {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.dynamicVetoed = true
	m.mu.Unlock()
}

// HasStaticCredentials reports whether this Manager was built from the
// legacy static endpoint/token env configuration. It exists so callers can
// tell "an operator explicitly wired up static credentials" (where a broken
// TLS/CA file is that operator's own mistake and worth failing loud over)
// apart from "the default always-on Manager, which was never asked to talk
// to anything" (where the same broken leftover file must not brick boot).
func (m *Manager) HasStaticCredentials() bool {
	if m == nil {
		return false
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.static != nil
}

func (m *Manager) Update(cfg DynamicConfig) error {
	m.mu.RLock()
	closed := m.closed
	vetoed := m.dynamicVetoed
	m.mu.RUnlock()
	if closed {
		return ErrDisabled
	}
	if vetoed {
		// PT_REGIONAL_CACHE_ENABLED=0 is a standing local veto (see
		// VetoDynamic); the control plane can propose all it wants, the box
		// still gets the last word. Silently discarding rather than erroring
		// keeps this quiet on every single 5s heartbeat instead of logging
		// the same rejection forever.
		return nil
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
	// Trust material is part of topology, not a side channel refreshed for
	// free alongside the bearer. Before this, the fingerprint was URL+weight
	// only, so a changed pin set on an otherwise-unchanged endpoint list hit
	// the "same topology" branch below and kept the OLD Client — meaning the
	// OLD pinned Transport, meaning a rotated/compromised key would still be
	// the one this host trusted until something else forced a rebuild.
	topology := ""
	for _, ep := range cfg.Endpoints {
		topology += ep.URL + "\x00" + fmt.Sprintf("%g", ep.Weight)
		for _, pin := range ep.Pins {
			topology += "\x00" + hex.EncodeToString(pin[:])
		}
		topology += "\x1e" // endpoint separator, distinct from the pin/field one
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

// GetVerifiedAt is Client.GetVerifiedAt on the selected client.
func (m *Manager) GetVerifiedAt(ctx context.Context, sha, node string) ([]byte, []byte, error) {
	if m == nil {
		return nil, nil, ErrDisabled
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return nil, nil, ErrDisabled
	}
	return c.GetVerifiedAt(ctx, sha, node)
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
		// No active grant: the CP turned L2 off for this host. Not a path
		// failure, so it must not count toward deadness.
		return ErrDisabled
	}
	err := c.PutProducer(ctx, sha, blob)
	m.noteProducerOutcome(err)
	return err
}

// Demote is Client.Demote on the active client. It does not count toward the
// producer-dead alert: an eviction pass is not the producer path.
func (m *Manager) Demote(ctx context.Context, sha string, blob []byte) error {
	if m == nil {
		return ErrDisabled
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return ErrDisabled
	}
	return c.Demote(ctx, sha, blob)
}

// PutPinned writes a volume block the node keeps from eviction until until.
func (m *Manager) PutPinned(ctx context.Context, sha string, blob []byte, until time.Time) (string, error) {
	if m == nil {
		return "", ErrDisabled
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return "", ErrDisabled
	}
	node, err := c.PutPinned(ctx, sha, blob, until)
	m.noteProducerOutcome(err)
	return node, err
}

// Unpin releases a PutPinned object.
func (m *Manager) Unpin(ctx context.Context, sha string) error {
	if m == nil {
		return ErrDisabled
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return ErrDisabled
	}
	return c.Unpin(ctx, sha)
}

// ExtendPin extends this host's pin of a PutPinned object (Client.ExtendPin).
func (m *Manager) ExtendPin(ctx context.Context, sha string, until time.Time) error {
	if m == nil {
		return ErrDisabled
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return ErrDisabled
	}
	return c.ExtendPin(ctx, sha, until)
}

// PinCapsFor is Client.PinCapsFor of the selected client.
func (m *Manager) PinCapsFor(sha string) (holder, extend bool) {
	if m == nil {
		return false, false
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return false, false
	}
	return c.PinCapsFor(sha)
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
		FillsSuppressed: a.FillsSuppressed + b.FillsSuppressed,
		PinWaits:        a.PinWaits + b.PinWaits,
		FillTimeouts:    a.FillTimeouts + b.FillTimeouts,
		Corruptions:     a.Corruptions + b.Corruptions, SlowResponses: a.SlowResponses + b.SlowResponses,
		RunnerUpHits: a.RunnerUpHits + b.RunnerUpHits, ReadRepairs: a.ReadRepairs + b.ReadRepairs,
		FillsRedirected: a.FillsRedirected + b.FillsRedirected,
		SecondCopies:    a.SecondCopies + b.SecondCopies, SecondCopyErrors: a.SecondCopyErrors + b.SecondCopyErrors,
	}
}

// Cold is Client.Cold on the selected client.
func (m *Manager) Cold(ctx context.Context, shas []string) (int, error) {
	if m == nil {
		return 0, ErrDisabled
	}
	m.mu.RLock()
	c := m.selected()
	m.mu.RUnlock()
	if c == nil {
		return 0, ErrDisabled
	}
	return c.Cold(ctx, shas)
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

func (m *Manager) client() *Client {
	if m == nil {
		return nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.selected()
}

// Order is Client.Order on the selected client; nil when there is none.
func (m *Manager) Order(sha string) []string {
	if c := m.client(); c != nil {
		return c.Order(sha)
	}
	return nil
}

// Has is Client.Has on the selected client.
func (m *Manager) Has(ctx context.Context, node string, shas []string) ([]string, error) {
	if c := m.client(); c != nil {
		return c.Has(ctx, node, shas)
	}
	return nil, ErrDisabled
}

// PutTo is Client.PutTo on the selected client.
func (m *Manager) PutTo(ctx context.Context, node, sha string, blob []byte, class string) error {
	if c := m.client(); c != nil {
		return c.PutTo(ctx, node, sha, blob, class)
	}
	return ErrDisabled
}

// Ready reports whether a ring is selected now, so a write can reach a node.
// It is false on a host never given a ring (a region without an L2), once its
// dynamic ring has expired, and after Close: every write then fails at once
// with ErrDisabled.
func (m *Manager) Ready() bool {
	if m == nil {
		return false
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return !m.closed && m.selected() != nil
}

// Topology identifies the selected ring (endpoints, weights, pins); it changes
// exactly when the ring does. Empty when there is no dynamic ring.
func (m *Manager) Topology() string {
	if m == nil {
		return ""
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.selected() != m.dynamic {
		return ""
	}
	return m.dynamicTopology
}
