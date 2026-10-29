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
// TLS and CONNECT overhead included. Counters are cumulative per sandbox for
// the life of this process and reported under their own epoch (resiEpoch), so a
// restart starts a new epoch instead of a counter that went backwards.

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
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
	target, err := upstreamTarget(ent.policy, v, host, dst, port)
	if err != nil {
		return nil, err
	}
	u, err := upstreamURLFor(ent.sandboxID)
	if err != nil {
		return nil, err
	}
	n := residentialCounter(ent.sandboxID)
	c, err := connectVia(u, target, n)
	if err != nil && retryableUpstream(err) {
		// 503/504 from the provider is "no exit / exit failed", which a second
		// attempt usually routes around.
		c, err = connectVia(u, target, n)
	}
	if err != nil {
		return nil, err
	}
	return c, nil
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

// resiEpoch names this process's residential counters on the meter wire. It
// never collides with an nft counter epoch, which is exactly 8 hex characters.
var resiEpoch = "rp" + newMeterEpoch()

var resiCounters = struct {
	sync.Mutex
	m map[string]*atomic.Uint64
}{m: map[string]*atomic.Uint64{}}

func residentialCounter(sandboxID string) *atomic.Uint64 {
	resiCounters.Lock()
	defer resiCounters.Unlock()
	n := resiCounters.m[sandboxID]
	if n == nil {
		n = &atomic.Uint64{}
		resiCounters.m[sandboxID] = n
	}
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
		if a, ok := lastAcked[meterKey{sid, resiEpoch}]; ok && a.bytes == v && now.Sub(a.at) < meterRefreshEvery {
			continue
		}
		out = append(out, meterRecord{SandboxID: sid, Epoch: resiEpoch, ResidentialBytes: v})
	}
	return out
}

func residentialCounterLive(sandboxID string) bool {
	resiCounters.Lock()
	defer resiCounters.Unlock()
	return resiCounters.m[sandboxID] != nil
}

// finalizeResidential spools the sandbox's last count when its proxy entry goes
// away, so a sandbox stopped between two reports is still billed in full.
func finalizeResidential(sandboxID string) {
	forgetUpstreamURL(sandboxID)
	resiCounters.Lock()
	n := resiCounters.m[sandboxID]
	delete(resiCounters.m, sandboxID)
	resiCounters.Unlock()
	if n == nil || n.Load() == 0 {
		return
	}
	r := meterRecord{SandboxID: sandboxID, Epoch: resiEpoch, ResidentialBytes: n.Load(), Final: true, At: time.Now().Unix()}
	if err := meterSpoolAppend(r); err != nil {
		log.Printf("[residential] WARN spool final for %s: %v", sandboxID, err)
	}
}
