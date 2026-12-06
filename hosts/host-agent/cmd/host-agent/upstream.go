package main

// The residential upstream: a sandbox whose policy sets Upstream has its
// proxied :80/:443 connections re-originated through an HTTP CONNECT proxy
// (a residential IP provider) instead of dialed from this host's address.
//
// ── Where the credential lives ──────────────────────────────────────────────
// Not in the policy. The policy is persisted (sandboxes.metadata.network,
// host_commands.payload) and read back to tenants; the provider credential is
// Platinum's, spends money, and must be in neither. The host fetches the proxy
// URL for one sandbox from the control plane on first use and keeps it in
// memory for upstreamCredTTL. The guest never sees it.
//
// ── Fail closed ─────────────────────────────────────────────────────────────
// No URL, a refused fetch, or a failed CONNECT is a failed connection. Falling
// back to a direct dial would quietly send the sandbox's traffic from the
// datacenter address it asked not to use. The control plane refusing a sandbox
// (credits exhausted, feature switched off) also drops the cached URL, so the
// next connection fails within one fetch.
//
// ── Metering ────────────────────────────────────────────────────────────────
// The provider bills bytes in both directions on the proxy socket, so that is
// what is counted: every byte read from or written to the upstream connection,
// TLS and CONNECT overhead included. A counter starts at 0, under a random
// epoch minted with it, at the sandbox's first residential connection while it
// has none. It outlives a policy re-push that replaces the proxy entry (the same
// life), and leaves the live set when the entry is removed (the stop, or a
// policy without the proxy): that spools its count as a final. Connections still
// open then keep counting on it, and the last of them to close spools a larger
// final for the same epoch; a final the spool cannot take is tried again a
// bounded number of times (resiFinalRetry), since nothing else carries it. The
// control plane bills a counter only past the highest value its epoch has
// reported, so a counter that restarts at 0 must never reuse an epoch: one
// process-wide epoch let every life after a sandbox's first on this host go
// unbilled until it outgrew the earlier one.

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

const (
	// upstreamCredTTL bounds how long a revoked sandbox keeps its proxy access.
	upstreamCredTTL = 5 * time.Minute
	// upstreamCredStale is how long a cached URL rides out a control plane that
	// cannot be reached. A refusal is not "cannot be reached" and drops it at once.
	upstreamCredStale = 30 * time.Minute
)

var errUpstreamRefused = errors.New("residential proxy not granted to this sandbox")

// errProxyEntryRetired refuses a dial whose proxy entry was removed (the stop)
// or replaced (a policy re-push) while its handler held it. Its connection
// would be refused anyway; the dial must not reach the provider or open a
// counter that no stop will finalize.
var errProxyEntryRetired = errors.New("the sandbox's egress proxy entry was retired")

// ── credential cache ────────────────────────────────────────────────────────

type upstreamCred struct {
	mu sync.Mutex // serializes the fetch per sandbox
	u  *url.URL
	at time.Time
}

var upstreamCreds = struct {
	sync.Mutex
	m map[string]*upstreamCred
}{m: map[string]*upstreamCred{}}

// upstreamFetchFn and upstreamControl are test seams, like dialUpstreamFn:
// tests hand out a loopback proxy, which the real dial guard refuses.
var (
	upstreamFetchFn = fetchUpstreamURL
	upstreamControl = controlDialable
)

func upstreamURLFor(sandboxID string) (*url.URL, error) {
	upstreamCreds.Lock()
	c := upstreamCreds.m[sandboxID]
	if c == nil {
		c = &upstreamCred{}
		upstreamCreds.m[sandboxID] = c
	}
	upstreamCreds.Unlock()

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.u != nil && time.Since(c.at) < upstreamCredTTL {
		return c.u, nil
	}
	u, err := upstreamFetchFn(sandboxID)
	if err != nil {
		if errors.Is(err, errUpstreamRefused) {
			c.u = nil
			return nil, err
		}
		if c.u != nil && time.Since(c.at) < upstreamCredStale {
			return c.u, nil
		}
		return nil, err
	}
	c.u, c.at = u, time.Now()
	return u, nil
}

func forgetUpstreamURL(sandboxID string) {
	upstreamCreds.Lock()
	delete(upstreamCreds.m, sandboxID)
	upstreamCreds.Unlock()
}

type upstreamGrant struct {
	SandboxID string `json:"sandboxId"`
	URL       string `json:"url"`
}

func fetchUpstreamURL(sandboxID string) (*url.URL, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var resp struct {
		Items []upstreamGrant `json:"items"`
	}
	path := "/internal/hosts/" + hostID + "/residential-proxy"
	code, err := cpPostStatusCtx(ctx, path, map[string]any{"sandboxIds": []string{sandboxID}}, &resp, 10*time.Second)
	if err != nil {
		if code == http.StatusForbidden || code == http.StatusNotFound {
			return nil, fmt.Errorf("%w (control plane returned %d)", errUpstreamRefused, code)
		}
		return nil, fmt.Errorf("residential proxy grant: %w", err)
	}
	for _, g := range resp.Items {
		if g.SandboxID != sandboxID {
			continue
		}
		u, err := url.Parse(g.URL)
		if err != nil || u.Scheme != "http" || u.Hostname() == "" || u.Port() == "" {
			return nil, fmt.Errorf("residential proxy grant: unusable proxy URL")
		}
		return u, nil
	}
	return nil, errUpstreamRefused
}

// ── dialing ─────────────────────────────────────────────────────────────────

// upstreamTarget picks the authority the CONNECT asks for.
//
// A name is sent whenever the grant was to a name, so the exit node resolves it
// and DNS answers match the exit's location. Two cases send an address instead:
// an address grant under default-deny (the allow was to that address), and a
// policy with an explicit address deny (the exit's resolution could land on a
// denied address, so the host resolves and filters, as dialUpstreamForPolicy
// does for a direct dial).
func upstreamTarget(p *egresspolicy.Policy, v egresspolicy.Verdict, host string, dst netip.AddrPort, port int) (string, error) {
	if host == "" || (v == egresspolicy.VerdictAllowByCIDR && p.DefaultDeny()) {
		return netip.AddrPortFrom(dst.Addr(), uint16(port)).String(), nil
	}
	if !p.HasExplicitDeny() {
		return net.JoinHostPort(host, strconv.Itoa(port)), nil
	}
	ips, err := lookupUpstreamIPsFn(host)
	if err != nil {
		return "", fmt.Errorf("resolve %s: %w", host, err)
	}
	for _, ip := range egresspolicy.FilterDialable(ips) {
		if p.AllowsDomainAddress(ip) {
			return netip.AddrPortFrom(ip, uint16(port)).String(), nil
		}
	}
	return "", fmt.Errorf("%w: %s resolves only to denied addresses", errEgressPolicyBlocked, host)
}

// dialForEntry is the one dial every proxied connection makes.
func dialForEntry(ent *proxyEntry, v egresspolicy.Verdict, host string, dst netip.AddrPort, port int) (net.Conn, error) {
	if !ent.policy.ViaUpstream(host) {
		return dialUpstreamForPolicy(ent.policy, v, host, dst, port)
	}
	if ent.retired.Load() {
		return nil, errProxyEntryRetired
	}
	target, err := upstreamTarget(ent.policy, v, host, dst, port)
	if err != nil {
		return nil, err
	}
	u, err := upstreamURLFor(ent.sandboxID)
	if err != nil {
		return nil, err
	}
	rc := residentialCounterFor(ent)
	if rc == nil {
		return nil, errProxyEntryRetired
	}
	n := &rc.Uint64
	c, err := connectVia(u, target, n)
	if err != nil && retryableUpstream(err) {
		// 503/504 from the provider is "no exit / exit failed", which a second
		// attempt usually routes around.
		c, err = connectVia(u, target, n)
	}
	if err != nil {
		rc.release()
		return nil, err
	}
	hc := &heldConn{Conn: c, rc: rc}
	if ent.retired.Load() {
		// Retired while dialing. Closing spools the CONNECT's bytes.
		hc.Close()
		return nil, errProxyEntryRetired
	}
	return hc, nil
}

// heldConn is a guest connection's residential tunnel. Closing it releases the
// counter it counts on, once.
type heldConn struct {
	net.Conn
	rc   *resiCounter
	once sync.Once
}

func (h *heldConn) Close() error {
	err := h.Conn.Close()
	h.once.Do(h.rc.release)
	return err
}

// CloseWrite keeps splice's half-close reachable through the wrapper.
func (h *heldConn) CloseWrite() error {
	if cw, ok := h.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return h.Close()
}

type upstreamStatusError struct{ code int }

func (e upstreamStatusError) Error() string {
	return fmt.Sprintf("residential proxy answered %d", e.code)
}

func retryableUpstream(err error) bool {
	var se upstreamStatusError
	return errors.As(err, &se) && (se.code == http.StatusServiceUnavailable || se.code == http.StatusGatewayTimeout)
}

// connectVia opens a CONNECT tunnel to target through the proxy at u. The bytes
// of the handshake count, because the provider bills them.
func connectVia(u *url.URL, target string, n *atomic.Uint64) (net.Conn, error) {
	d := &net.Dialer{Timeout: dialTimeout, Control: upstreamControl}
	raw, err := d.Dial("tcp4", u.Host)
	if err != nil {
		return nil, fmt.Errorf("residential proxy dial: %w", err)
	}
	c := &countingConn{Conn: raw, n: n}
	_ = c.SetDeadline(time.Now().Add(dialTimeout))
	req := "CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n"
	if u.User != nil {
		pw, _ := u.User.Password()
		req += "Proxy-Authorization: Basic " +
			base64.StdEncoding.EncodeToString([]byte(u.User.Username()+":"+pw)) + "\r\n"
	}
	if _, err := c.Write([]byte(req + "\r\n")); err != nil {
		c.Close()
		return nil, fmt.Errorf("residential proxy write: %w", err)
	}
	br := bufio.NewReader(c)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		c.Close()
		return nil, fmt.Errorf("residential proxy read: %w", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		c.Close()
		return nil, upstreamStatusError{resp.StatusCode}
	}
	_ = c.SetDeadline(time.Time{})
	if br.Buffered() > 0 {
		return &bufferedConn{Conn: c, r: br}, nil
	}
	return c, nil
}

// bufferedConn serves bytes the CONNECT response read pulled past its own end.
type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (b *bufferedConn) Read(p []byte) (int, error) { return b.r.Read(p) }

func (b *bufferedConn) CloseWrite() error {
	if cw, ok := b.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return b.Conn.Close()
}

// countingConn adds every byte moved in either direction to n.
type countingConn struct {
	net.Conn
	n *atomic.Uint64
}

func (c *countingConn) Read(p []byte) (int, error) {
	k, err := c.Conn.Read(p)
	c.n.Add(uint64(k))
	return k, err
}

func (c *countingConn) Write(p []byte) (int, error) {
	k, err := c.Conn.Write(p)
	c.n.Add(uint64(k))
	return k, err
}

// CloseWrite keeps splice's half-close reachable through the wrapper.
func (c *countingConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return c.Conn.Close()
}

// ── counters ────────────────────────────────────────────────────────────────

// resiCounter is one life of a sandbox's residential counter and the epoch it
// is reported under.
type resiCounter struct {
	atomic.Uint64
	sandboxID, epoch string
	// The stop's final can come before the last byte: a splice drains after
	// closeAll, and a dial can hold the counter across the stop. open counts the
	// guest connections still counting on it, final is set by the stop, and the
	// last connection to close spools a larger final for the same epoch.
	mu      sync.Mutex
	open    int
	final   bool
	spooled uint64 // the largest count spooled as a final
	// A final the spool did not take: retries counts the failed writes since
	// the last one that went through, retryArmed a try waiting on its timer.
	retries    int
	retryArmed bool
}

// resiFinalRetry is how long each next try of a final the spool did not take
// waits, and so how many there are. The counter has left resiCounters by then,
// so no live record carries its count: without a retry the bytes since the last
// final are never billed. Test seams, with resiSpoolAppend.
var (
	resiFinalRetry  = []time.Duration{time.Second, 5 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute}
	resiSpoolAppend = meterSpoolAppend
)

// release is a guest connection's close.
func (c *resiCounter) release() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.open--
	if c.open == 0 && c.final {
		c.spoolFinalLocked()
	}
}

// spoolFinalLocked spools the count when it is past the last final spooled.
// The control plane bills a final only past what the epoch already reported.
func (c *resiCounter) spoolFinalLocked() {
	v := c.Load()
	if v == 0 || v <= c.spooled {
		return
	}
	r := meterRecord{SandboxID: c.sandboxID, Epoch: c.epoch, ResidentialBytes: v, Final: true, At: time.Now().Unix()}
	if err := resiSpoolAppend(r); err != nil {
		c.retryFinalLocked(v, err)
		return
	}
	c.spooled = v
	c.retries = 0
}

// retryFinalLocked arms the next try of a final the spool did not take, unless
// one is armed already (it spools the count as it is then) or the tries are
// spent (logged as lost).
func (c *resiCounter) retryFinalLocked(v uint64, err error) {
	if c.retryArmed {
		return
	}
	if c.retries >= len(resiFinalRetry) {
		log.Printf("[residential] ERROR spool final for %s (epoch %s, %d bytes): %v; given up after %d tries",
			c.sandboxID, c.epoch, v, err, c.retries+1)
		return
	}
	wait := resiFinalRetry[c.retries]
	c.retries++
	c.retryArmed = true
	log.Printf("[residential] WARN spool final for %s: %v; trying again in %s", c.sandboxID, err, wait)
	time.AfterFunc(wait, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.retryArmed = false
		c.spoolFinalLocked()
	})
}

// newResiEpoch names one counter's life on the meter wire. The "rp" prefix
// never collides with an nft counter epoch, which is exactly 8 hex characters,
// and 64 random bits keep two lives of one sandbox from ever sharing a cursor.
func newResiEpoch() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("rp%016x", uint64(time.Now().UnixNano()))
	}
	return "rp" + hex.EncodeToString(b[:])
}

// isResiEpoch tells a residential epoch from an nft counter's.
func isResiEpoch(epoch string) bool { return strings.HasPrefix(epoch, "rp") }

var resiCounters = struct {
	sync.Mutex
	m map[string]*resiCounter
}{m: map[string]*resiCounter{}}

// residentialCounter is the sandbox's live counter, started at 0 under a new
// epoch when it has none.
func residentialCounter(sandboxID string) *resiCounter {
	resiCounters.Lock()
	defer resiCounters.Unlock()
	return residentialCounterLocked(sandboxID)
}

func residentialCounterLocked(sandboxID string) *resiCounter {
	n := resiCounters.m[sandboxID]
	if n == nil {
		n = &resiCounter{sandboxID: sandboxID, epoch: newResiEpoch()}
		resiCounters.m[sandboxID] = n
	}
	return n
}

// residentialCounterFor is the counter a guest connection through ent counts
// on, held until release; nil once ent is retired. proxyUnregister retires the
// entry before it finalizes, and the check is under the counters' lock, so a
// dial either holds the counter the stop then finalizes or opens none.
func residentialCounterFor(ent *proxyEntry) *resiCounter {
	resiCounters.Lock()
	defer resiCounters.Unlock()
	if ent.retired.Load() {
		return nil
	}
	n := residentialCounterLocked(ent.sandboxID)
	n.mu.Lock()
	n.open++
	n.mu.Unlock()
	return n
}

// residentialLiveRecords is every non-zero counter not acked at its current
// value within meterRefreshEvery, as meter wire records.
func residentialLiveRecords(lastAcked map[meterKey]meterAck, now time.Time) []meterRecord {
	resiCounters.Lock()
	defer resiCounters.Unlock()
	var out []meterRecord
	for sid, n := range resiCounters.m {
		v := n.Load()
		if v == 0 {
			continue
		}
		if a, ok := lastAcked[meterKey{sid, n.epoch}]; ok && a.bytes == v && now.Sub(a.at) < meterRefreshEvery {
			continue
		}
		out = append(out, meterRecord{SandboxID: sid, Epoch: n.epoch, ResidentialBytes: v})
	}
	return out
}

// residentialEpochLive is whether epoch is the sandbox's live counter.
func residentialEpochLive(sandboxID, epoch string) bool {
	resiCounters.Lock()
	defer resiCounters.Unlock()
	n := resiCounters.m[sandboxID]
	return n != nil && n.epoch == epoch
}

// finalizeResidential spools the sandbox's last count when its proxy entry goes
// away, so a sandbox stopped between two reports is still billed in full. Its
// next counter starts under a new epoch; bytes still moving on this one are
// spooled when its last connection closes.
func finalizeResidential(sandboxID string) {
	forgetUpstreamURL(sandboxID)
	resiCounters.Lock()
	n := resiCounters.m[sandboxID]
	delete(resiCounters.m, sandboxID)
	resiCounters.Unlock()
	if n == nil {
		return
	}
	n.mu.Lock()
	n.final = true
	n.spoolFinalLocked()
	n.mu.Unlock()
}

// finalizeAllResidential spools every live counter. The counters exist only in
// this process, so on a graceful shutdown the bytes since the last report
// would otherwise go unbilled with it.
func finalizeAllResidential() {
	resiCounters.Lock()
	ids := make([]string, 0, len(resiCounters.m))
	for sid := range resiCounters.m {
		ids = append(ids, sid)
	}
	resiCounters.Unlock()
	for _, sid := range ids {
		finalizeResidential(sid)
	}
}
