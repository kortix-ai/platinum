package main

import (
	"bufio"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// fakeConnectProxy is an HTTP CONNECT proxy on loopback. It answers each
// CONNECT with the next status in statuses (200 after the list runs out) and,
// on 200, tunnels to origin whatever authority was asked for.
type fakeConnectProxy struct {
	url      *url.URL
	mu       sync.Mutex
	targets  []string
	auths    []string
	statuses []int
}

func newFakeConnectProxy(t *testing.T, origin string, statuses ...int) *fakeConnectProxy {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	p := &fakeConnectProxy{statuses: statuses}
	p.url, _ = url.Parse("http://resi-user:resi-pass_session-abcd1234@" + ln.Addr().String())
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go p.serve(c, origin)
		}
	}()
	return p
}

func (p *fakeConnectProxy) serve(c net.Conn, origin string) {
	defer c.Close()
	br := bufio.NewReader(c)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	p.mu.Lock()
	p.targets = append(p.targets, req.Host)
	p.auths = append(p.auths, req.Header.Get("Proxy-Authorization"))
	code := http.StatusOK
	if len(p.statuses) > 0 {
		code, p.statuses = p.statuses[0], p.statuses[1:]
	}
	p.mu.Unlock()
	if code != http.StatusOK {
		fmt.Fprintf(c, "HTTP/1.1 %d %s\r\nContent-Length: 0\r\n\r\n", code, http.StatusText(code))
		return
	}
	up, err := net.Dial("tcp", origin)
	if err != nil {
		return
	}
	defer up.Close()
	io.WriteString(c, "HTTP/1.1 200 Connection established\r\n\r\n")
	go io.Copy(up, br)
	io.Copy(c, up)
}

func (p *fakeConnectProxy) seen() (targets, auths []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.targets...), append([]string(nil), p.auths...)
}

func upstreamPolicy(t *testing.T, bypass ...string) *egresspolicy.Policy {
	t.Helper()
	pol, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Proxy: true, Upstream: true, Bypass: bypass})
	if err != nil {
		t.Fatalf("parse upstream policy: %v", err)
	}
	return pol
}

// useFakeUpstream points the sandbox's grant at proxy and lets the dial reach
// loopback. It also resets the counters and cached grants the test touches.
func useFakeUpstream(t *testing.T, sandboxID string, proxy *fakeConnectProxy, fetches *int) {
	t.Helper()
	prevFetch, prevControl := upstreamFetchFn, upstreamControl
	upstreamControl = func(string, string, syscall.RawConn) error { return nil }
	upstreamFetchFn = func(id string) (*url.URL, error) {
		if fetches != nil {
			*fetches++
		}
		if id != sandboxID {
			return nil, errUpstreamRefused
		}
		return proxy.url, nil
	}
	t.Cleanup(func() {
		upstreamFetchFn, upstreamControl = prevFetch, prevControl
		forgetUpstreamURL(sandboxID)
		resiCounters.Lock()
		delete(resiCounters.m, sandboxID)
		resiCounters.Unlock()
	})
}

func TestUpstreamSplicesTLSThroughConnectWithTheSNIAsAuthority(t *testing.T) {
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, "via-residential")
	}))
	t.Cleanup(origin.Close)
	proxy := newFakeConnectProxy(t, origin.Listener.Addr().String())
	const sbx = "sbx_resi_tls"
	useFakeUpstream(t, sbx, proxy, nil)
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		t.Error("a residential sandbox dialed the origin directly")
		return nil, errors.New("direct dial")
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	ent := &proxyEntry{sandboxID: sbx, policy: upstreamPolicy(t), live: &liveSplices{}, active: &liveSplices{}}
	guestSide, proxySide := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, netip.AddrPortFrom(netip.MustParseAddr("203.0.113.20"), 443))
	}()
	hc := &http.Client{Transport: &http.Transport{
		DialTLS: func(string, string) (net.Conn, error) {
			tc := tls.Client(guestSide, &tls.Config{ServerName: "shop.example", InsecureSkipVerify: true})
			return tc, tc.Handshake()
		},
	}}
	resp, err := hc.Get("https://shop.example/")
	if err != nil {
		t.Fatalf("guest request through the residential upstream: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "via-residential" {
		t.Fatalf("guest got %q, want the origin's body", body)
	}
	hc.CloseIdleConnections()
	guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream splice did not close")
	}

	targets, auths := proxy.seen()
	if len(targets) != 1 || targets[0] != "shop.example:443" {
		t.Fatalf("CONNECT authorities = %v, want the SNI shop.example:443 so the exit resolves it", targets)
	}
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte("resi-user:resi-pass_session-abcd1234"))
	if auths[0] != want {
		t.Fatalf("Proxy-Authorization = %q, want the granted credential", auths[0])
	}
	if n := residentialCounter(sbx).Load(); n < 500 {
		t.Fatalf("residential counter = %d bytes after a TLS exchange, want both directions counted", n)
	}
}

func TestUpstreamBypassHostDialsDirectWithoutAGrant(t *testing.T) {
	const sbx = "sbx_resi_bypass"
	fetches := 0
	useFakeUpstream(t, sbx, &fakeConnectProxy{}, &fetches)
	direct := 0
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		direct++
		a, b := net.Pipe()
		b.Close()
		return a, nil
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	ent := &proxyEntry{sandboxID: sbx, policy: upstreamPolicy(t, "registry.npmjs.org", "*.pythonhosted.org")}
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.21"), 443)
	for _, host := range []string{"registry.npmjs.org", "files.pythonhosted.org"} {
		c, err := dialForEntry(ent, egresspolicy.VerdictAllowByCIDR, host, dst, 443)
		if err != nil {
			t.Fatalf("bypass host %s: %v", host, err)
		}
		c.Close()
	}
	if direct != 2 || fetches != 0 {
		t.Fatalf("direct dials = %d, grant fetches = %d; want 2 direct and no grant for bypass hosts", direct, fetches)
	}
}

func TestUpstreamFailsClosedAndRetriesOnlyProviderExitErrors(t *testing.T) {
	origin, _ := net.Listen("tcp4", "127.0.0.1:0")
	t.Cleanup(func() { origin.Close() })
	go func() {
		for {
			c, err := origin.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	const sbx = "sbx_resi_fail"
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		t.Error("a failed residential connection fell back to a direct dial")
		return nil, errors.New("direct dial")
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })
	ent := &proxyEntry{sandboxID: sbx, policy: upstreamPolicy(t)}
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.22"), 443)

	// 503 "no exits" once, then success: retried.
	retry := newFakeConnectProxy(t, origin.Addr().String(), http.StatusServiceUnavailable)
	useFakeUpstream(t, sbx, retry, nil)
	c, err := dialForEntry(ent, egresspolicy.VerdictAllowByCIDR, "shop.example", dst, 443)
	if err != nil {
		t.Fatalf("503 then 200: %v", err)
	}
	c.Close()
	if targets, _ := retry.seen(); len(targets) != 2 {
		t.Fatalf("CONNECT attempts = %d, want one retry after 503", len(targets))
	}

	// 407 (bad credential or exhausted traffic): not retried, no fallback.
	forgetUpstreamURL(sbx)
	auth := newFakeConnectProxy(t, origin.Addr().String(), http.StatusProxyAuthRequired)
	useFakeUpstream(t, sbx, auth, nil)
	if _, err := dialForEntry(ent, egresspolicy.VerdictAllowByCIDR, "shop.example", dst, 443); err == nil {
		t.Fatal("407 from the provider was treated as a connection")
	}
	if targets, _ := auth.seen(); len(targets) != 1 {
		t.Fatalf("CONNECT attempts after 407 = %d, want exactly 1", len(targets))
	}

	// The control plane refuses the grant: no dial at all.
	forgetUpstreamURL(sbx)
	upstreamFetchFn = func(string) (*url.URL, error) { return nil, errUpstreamRefused }
	if _, err := dialForEntry(ent, egresspolicy.VerdictAllowByCIDR, "shop.example", dst, 443); !errors.Is(err, errUpstreamRefused) {
		t.Fatalf("refused grant: err = %v, want errUpstreamRefused", err)
	}
}

func TestUpstreamGrantCacheRidesOutOutagesButNotRefusals(t *testing.T) {
	const sbx = "sbx_resi_cache"
	t.Cleanup(func() { forgetUpstreamURL(sbx) })
	prev := upstreamFetchFn
	t.Cleanup(func() { upstreamFetchFn = prev })
	u, _ := url.Parse("http://u:p@203.0.113.30:12321")
	calls := 0
	upstreamFetchFn = func(string) (*url.URL, error) { calls++; return u, nil }
	for i := 0; i < 3; i++ {
		if got, err := upstreamURLFor(sbx); err != nil || got != u {
			t.Fatalf("lookup %d: %v %v", i, got, err)
		}
	}
	if calls != 1 {
		t.Fatalf("fetches within the TTL = %d, want 1", calls)
	}

	// Expired and the control plane is down: the stale grant is still used.
	upstreamCreds.m[sbx].at = time.Now().Add(-upstreamCredTTL - time.Second)
	upstreamFetchFn = func(string) (*url.URL, error) { return nil, errors.New("connection refused") }
	if got, err := upstreamURLFor(sbx); err != nil || got != u {
		t.Fatalf("outage with a stale grant: %v %v, want the stale grant", got, err)
	}

	// Expired and the control plane refuses: dropped at once.
	upstreamFetchFn = func(string) (*url.URL, error) { return nil, errUpstreamRefused }
	if _, err := upstreamURLFor(sbx); !errors.Is(err, errUpstreamRefused) {
		t.Fatalf("refusal: err = %v", err)
	}
	upstreamFetchFn = func(string) (*url.URL, error) { return nil, errors.New("connection refused") }
	if _, err := upstreamURLFor(sbx); err == nil {
		t.Fatal("a refused sandbox kept its grant through a later outage")
	}
}

func TestResidentialCountersReportUnderTheirOwnEpochAndSpoolAFinal(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	const sbx = "sbx_resi_meter"
	residentialCounter(sbx).Add(4096)
	epoch := residentialCounter(sbx).epoch
	now := time.Now()
	var got *meterRecord
	for _, r := range residentialLiveRecords(map[meterKey]meterAck{}, now) {
		if r.SandboxID == sbx {
			r := r
			got = &r
		}
	}
	if got == nil || got.Epoch != epoch || got.ResidentialBytes != 4096 || got.EgressBytes != 0 {
		t.Fatalf("live record = %+v, want 4096 residential bytes under %s", got, epoch)
	}
	acked := map[meterKey]meterAck{{sbx, epoch}: {bytes: 4096, at: now}}
	for _, r := range residentialLiveRecords(acked, now) {
		if r.SandboxID == sbx {
			t.Fatal("an acked, unchanged counter was resent")
		}
	}
	if !isResiEpoch(epoch) || meterEpochRe.MatchString(epoch) || isResiEpoch(newMeterEpoch()) {
		t.Fatalf("residential epoch %q could collide with an nft counter epoch", epoch)
	}
	if len(epoch) > 64 {
		t.Fatalf("residential epoch %q is longer than the control plane accepts (64)", epoch)
	}
	if !residentialEpochLive(sbx, epoch) || residentialEpochLive(sbx, "rp0000000000000000") {
		t.Fatal("residentialEpochLive does not name exactly the live counter's epoch")
	}

	finalizeResidential(sbx)
	if residentialCounterLive(sbx) || residentialEpochLive(sbx, epoch) {
		t.Fatal("counter survived finalize")
	}
	var final *meterRecord
	for _, r := range meterSpoolPending(now) {
		if r.SandboxID == sbx {
			r := r
			final = &r
		}
	}
	if final == nil || !final.Final || final.ResidentialBytes != 4096 || final.Epoch != epoch {
		t.Fatalf("spooled final = %+v, want the last count", final)
	}
	// The next life is a new counter under a new epoch.
	if next := residentialCounter(sbx); next.Load() != 0 || next.epoch == epoch {
		t.Fatalf("counter after finalize = %d bytes under %s, want 0 under a new epoch", next.Load(), next.epoch)
	}
	finalizeResidential(sbx)
}

func TestPolicyReapplyDropsTheCachedGrant(t *testing.T) {
	const sbx = "sbx_resi_reapply"
	prev := upstreamFetchFn
	t.Cleanup(func() { upstreamFetchFn = prev; proxyUnregister("10.42.200.7") })
	us, _ := url.Parse("http://u:p_country-us@203.0.113.30:12321")
	de, _ := url.Parse("http://u:p_country-de@203.0.113.30:12321")
	grant := us
	upstreamFetchFn = func(string) (*url.URL, error) { return grant, nil }

	proxyRegister("10.42.200.7", "tap-resi-reapply", sbx, upstreamPolicy(t), nil, false)
	if got, _ := upstreamURLFor(sbx); got != us {
		t.Fatalf("first grant = %v, want the us grant", got)
	}
	// The tenant switches the exit country: the control plane now grants de,
	// and the host re-applies the policy.
	grant = de
	proxyRegister("10.42.200.7", "tap-resi-reapply", sbx, upstreamPolicy(t), nil, false)
	if got, _ := upstreamURLFor(sbx); got != de {
		t.Fatalf("grant after a policy re-apply = %v, want the new de grant at once, not after the cache TTL", got)
	}
}

// residentialCounterLive is whether the sandbox holds a counter at all.
func residentialCounterLive(sandboxID string) bool {
	resiCounters.Lock()
	defer resiCounters.Unlock()
	return resiCounters.m[sandboxID] != nil
}

// cpResidentialCursor applies meter records the way the control plane does
// (apps/api/src/egressMetering.ts, ingestNetUsage): per (sandbox, epoch) it
// keeps the highest residential count seen and bills only the increase past it.
type cpResidentialCursor struct {
	last   map[meterKey]uint64
	billed uint64
}

func (c *cpResidentialCursor) apply(recs []meterRecord, sandboxID string) {
	for _, r := range recs {
		if r.SandboxID != sandboxID {
			continue
		}
		k := meterKey{r.SandboxID, r.Epoch}
		if r.ResidentialBytes > c.last[k] {
			c.billed += r.ResidentialBytes - c.last[k]
			c.last[k] = r.ResidentialBytes
		}
	}
}

// A browser stopped and resumed on the same host, under the same agent
// process, starts a new residential counter at 0. Reported under the epoch its
// earlier life already raised, nothing it moves is billed until it passes that
// life's total. Every life must be billed in full.
func TestResidentialBytesOfEveryLifeOnOneHostAreBilled(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	const sbx, ip, tap = "sbx_resi_lives", "10.42.200.9", "tap-resi-lives"
	const resiMiB = 1 << 20
	t.Cleanup(func() { proxyUnregister(ip) })
	cp := &cpResidentialCursor{last: map[meterKey]uint64{}}
	now := time.Now()
	var spent uint64
	epochs := map[string]bool{}
	// One life: the create or resume applies the policy, the guest moves bytes
	// with a 30 s report after each burst, and the stop's teardownTAP drops the
	// proxy entry.
	life := func(bursts ...uint64) {
		proxyRegister(ip, tap, sbx, upstreamPolicy(t), nil, false)
		for i, b := range bursts {
			if i == 1 {
				// A policy re-push mid-life is the same life: nothing is
				// lost or billed twice.
				proxyRegister(ip, tap, sbx, upstreamPolicy(t), nil, false)
			}
			residentialCounter(sbx).Add(b)
			spent += b
			recs := residentialLiveRecords(map[meterKey]meterAck{}, now)
			for _, r := range recs {
				if r.SandboxID == sbx {
					epochs[r.Epoch] = true
				}
			}
			cp.apply(recs, sbx)
		}
		proxyUnregister(ip)
	}
	life(30*resiMiB, 10*resiMiB) // first life: 40 MiB
	life(25 * resiMiB)           // resumed on the same host: 25 MiB
	life(5*resiMiB, 20*resiMiB)  // and again: 25 MiB
	cp.apply(meterSpoolPending(now), sbx)
	if cp.billed != spent {
		t.Fatalf("billed %d MiB of the %d MiB three lives moved: %d MiB never billed (epochs used: %d)",
			cp.billed/resiMiB, spent/resiMiB, (spent-cp.billed)/resiMiB, len(epochs))
	}
	if len(epochs) != 3 {
		t.Fatalf("three lives reported under %d epoch(s), want one each", len(epochs))
	}
}

// The agent's residential counters live in its memory. A graceful shutdown
// spools them, so the bytes since the last 30 s report are billed by the next
// process instead of dying with this one.
func TestResidentialCountersAreSpooledOnShutdown(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	const a, b = "sbx_resi_shut_a", "sbx_resi_shut_b"
	t.Cleanup(func() {
		resiCounters.Lock()
		delete(resiCounters.m, a)
		delete(resiCounters.m, b)
		resiCounters.Unlock()
	})
	residentialCounter(a).Add(7000)
	residentialCounter(b).Add(9000)
	finalizeAllResidential()
	got := map[string]uint64{}
	for _, r := range meterSpoolPending(time.Now()) {
		if r.Final && (r.SandboxID == a || r.SandboxID == b) {
			got[r.SandboxID] = r.ResidentialBytes
		}
	}
	if got[a] != 7000 || got[b] != 9000 {
		t.Fatalf("spooled finals after shutdown = %v, want every live counter's count", got)
	}
	if residentialCounterLive(a) || residentialCounterLive(b) {
		t.Fatal("a counter survived the shutdown flush")
	}
}

// The spool keeps one record per key, the largest. A residential record's
// EgressBytes is always 0, so comparing that kept whichever line came first.
func TestMeterSpoolKeepsTheLargestResidentialFinal(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	at := time.Now().Unix()
	for _, n := range []uint64{4096, 9000, 5000} {
		if err := meterSpoolAppend(meterRecord{SandboxID: "sbx_resi_spool", Epoch: "rpfeedface00", ResidentialBytes: n, Final: true, At: at}); err != nil {
			t.Fatal(err)
		}
	}
	recs := meterSpoolPending(time.Now())
	if len(recs) != 1 || recs[0].ResidentialBytes != 9000 {
		t.Fatalf("spool = %+v, want the one 9000-byte final", recs)
	}
}

// tcpEchoOrigin is a TCP server that writes back whatever it reads.
func tcpEchoOrigin(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); io.Copy(c, c) }()
		}
	}()
	return ln.Addr().String()
}

// echoThrough sends n bytes on c and reads them back.
func echoThrough(t *testing.T, c net.Conn, n int) {
	t.Helper()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Write(make([]byte, n)); err != nil {
		t.Fatalf("write through the residential tunnel: %v", err)
	}
	if _, err := io.ReadFull(c, make([]byte, n)); err != nil {
		t.Fatalf("read back through the residential tunnel: %v", err)
	}
}

var resiTestDst = netip.MustParseAddrPort("203.0.113.40:443")

// A handler holds the proxy entry it looked up. Its dial can finish after the
// stop removed that entry and finalized the counter (a restore can follow on
// another host). It must not open a new counter: that epoch would never get a
// final, the control plane refuses a live record of a new epoch for a sandbox
// placed elsewhere, and the host would resend it every report. The connection
// is refused afterwards anyway, so it must not reach the provider either.
func TestADialFinishingAfterTheStopOpensNoCounter(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	proxy := newFakeConnectProxy(t, tcpEchoOrigin(t))
	for _, superseded := range []bool{false, true} {
		sbx, ip, tap := "sbx_resi_straggler", "10.42.200.12", "tap-resi-straggler"
		if superseded {
			sbx, ip, tap = "sbx_resi_straggler2", "10.42.200.13", "tap-resi-straggler2"
		}
		useFakeUpstream(t, sbx, proxy, nil)
		proxyRegister(ip, tap, sbx, upstreamPolicy(t), nil, false)
		held := proxyLookup(ip)
		if superseded {
			// The handler's entry was replaced by a policy re-push before the stop.
			proxyRegister(ip, tap, sbx, upstreamPolicy(t), nil, false)
		}
		before, _ := proxy.seen()
		proxyUnregister(ip)
		c, err := dialForEntry(held, egresspolicy.VerdictAllowByDomain, "echo.example", resiTestDst, 443)
		if err == nil {
			c.Close()
			t.Fatalf("superseded=%v: a dial on the stopped sandbox's entry succeeded", superseded)
		}
		if residentialCounterLive(sbx) {
			t.Fatalf("superseded=%v: a dial after the stop opened a counter no stop will finalize", superseded)
		}
		if after, _ := proxy.seen(); len(after) != len(before) {
			t.Fatalf("superseded=%v: a dial after the stop reached the provider", superseded)
		}
	}
}

// Bytes a connection moves after the stop's final (a splice draining after
// closeAll, a dial that held the counter) are counted on the finalized counter.
// When its last connection closes, a larger final for the same epoch is spooled;
// the control plane bills only past what it already applied.
func TestBytesMovedAfterTheFinalAreSpooledWhenTheLastConnectionCloses(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	proxy := newFakeConnectProxy(t, tcpEchoOrigin(t))
	const sbx, ip, tap = "sbx_resi_late", "10.42.200.14", "tap-resi-late"
	useFakeUpstream(t, sbx, proxy, nil)
	proxyRegister(ip, tap, sbx, upstreamPolicy(t), nil, false)
	t.Cleanup(func() { proxyUnregister(ip) })
	up, err := dialForEntry(proxyLookup(ip), egresspolicy.VerdictAllowByDomain, "echo.example", resiTestDst, 443)
	if err != nil {
		t.Fatalf("dial through the residential upstream: %v", err)
	}
	echoThrough(t, up, 1000)
	resiCounters.Lock()
	rc := resiCounters.m[sbx]
	resiCounters.Unlock()
	proxyUnregister(ip) // the stop: spools what was counted so far
	echoThrough(t, up, 5000)
	up.Close()

	cp := &cpResidentialCursor{last: map[meterKey]uint64{}}
	var finals []uint64
	for _, r := range meterSpoolPending(time.Now()) {
		if r.SandboxID == sbx && r.Final {
			finals = append(finals, r.ResidentialBytes)
		}
	}
	cp.apply(meterSpoolPending(time.Now()), sbx)
	if total := rc.Load(); total < 12000 || cp.billed != total {
		t.Fatalf("spooled finals %v bill %d of the %d bytes counted: %d moved after the stop's final never billed",
			finals, cp.billed, total, total-cp.billed)
	}
}

// A larger final for a key can be spooled while the report carrying the
// smaller one is in flight. The ack of the smaller value must not delete it.
func TestMeterSpoolAckKeepsALargerFinalSpooledDuringTheReport(t *testing.T) {
	prevData, prevURL, prevHost, prevNft := dataRoot, cpURL, hostID, meterNft
	dataRoot = t.TempDir()
	hostID = "host_test"
	t.Cleanup(func() { dataRoot, cpURL, hostID, meterNft = prevData, prevURL, prevHost, prevNft })
	meterNft = func(stdin string, args ...string) ([]byte, error) { return []byte(`{"nftables":[]}`), nil }
	meterLastAcked = map[meterKey]meterAck{}
	const sbx, epoch = "sbx_resi_ackrace", "rp00000000000000c1"
	now := time.Now()
	if err := meterSpoolAppend(meterRecord{SandboxID: sbx, Epoch: epoch, ResidentialBytes: 1000, Final: true, At: now.Unix()}); err != nil {
		t.Fatal(err)
	}
	var sent []uint64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Records []meterRecord `json:"records"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		var acked []map[string]string
		for _, rec := range body.Records {
			if rec.SandboxID != sbx {
				continue
			}
			sent = append(sent, rec.ResidentialBytes)
			if len(sent) == 1 {
				// The last connection closed while this report was in flight.
				if err := meterSpoolAppend(meterRecord{SandboxID: sbx, Epoch: epoch, ResidentialBytes: 2500, Final: true, At: now.Unix()}); err != nil {
					t.Error(err)
				}
			}
			acked = append(acked, map[string]string{"sandboxId": rec.SandboxID, "epoch": rec.Epoch})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"acked": acked})
	}))
	defer srv.Close()
	cpURL = srv.URL

	meterReportOnce(now)
	meterReportOnce(now)
	if len(sent) != 2 || sent[0] != 1000 || sent[1] != 2500 {
		t.Fatalf("finals sent = %v, want 1000 then the larger 2500", sent)
	}
	for _, r := range meterSpoolPending(now) {
		if r.SandboxID == sbx {
			t.Fatalf("spool still holds %+v after both were acked", r)
		}
	}
}

// The stop's final can come before the last byte; the last connection to close
// spools a larger final for the same epoch. The counter has left resiCounters
// by then, so when the spool cannot take that final nothing else carries it:
// it is tried again, a bounded number of times (adversarial review of #4063).
func TestResidentialLateFinalIsRetriedWhenTheSpoolFails(t *testing.T) {
	prevRoot, prevRetry, prevAppend := dataRoot, resiFinalRetry, resiSpoolAppend
	dataRoot = t.TempDir()
	resiFinalRetry = []time.Duration{5 * time.Millisecond, 5 * time.Millisecond, 5 * time.Millisecond}
	// Every write the counters ask for, and how many of the next ones fail.
	var mu sync.Mutex
	var tries []uint64
	failNext := 0
	resiSpoolAppend = func(r meterRecord) error {
		mu.Lock()
		defer mu.Unlock()
		tries = append(tries, r.ResidentialBytes)
		if failNext > 0 {
			failNext--
			return errors.New("no space left on device")
		}
		return meterSpoolAppend(r)
	}
	// Waits until n writes were asked for, then a little longer for any that should not come.
	settle := func(n int) []uint64 {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
			mu.Lock()
			k := len(tries)
			mu.Unlock()
			if k >= n {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
		mu.Lock()
		defer mu.Unlock()
		return append([]uint64(nil), tries...)
	}
	t.Cleanup(func() {
		settle(0)
		dataRoot, resiFinalRetry, resiSpoolAppend = prevRoot, prevRetry, prevAppend
	})
	finals := func(sbx, epoch string) (got uint64) {
		for _, r := range meterSpoolPending(time.Now()) {
			if r.SandboxID == sbx && r.Epoch == epoch && r.Final && r.ResidentialBytes > got {
				got = r.ResidentialBytes
			}
		}
		return got
	}

	// One connection held across the stop: 1000 bytes before it, 500 after.
	const sbx = "sbx_resi_late_retry"
	ent := &proxyEntry{sandboxID: sbx}
	rc := residentialCounterFor(ent)
	rc.Add(1000)
	finalizeResidential(sbx)
	if got := finals(sbx, rc.epoch); got != 1000 {
		t.Fatalf("the stop's final = %d, want 1000", got)
	}
	rc.Add(500)
	// The late final fails twice, then the spool takes it.
	mu.Lock()
	tries, failNext = nil, 2
	mu.Unlock()
	rc.release()
	if got := settle(3); len(got) != 3 || got[2] != 1500 {
		t.Fatalf("writes of the late final = %v, want three tries of 1500", got)
	}
	if got := finals(sbx, rc.epoch); got != 1500 {
		t.Fatalf("spooled final = %d, want 1500: the bytes after the stop were lost", got)
	}

	// A spool that never takes it: the first write and len(resiFinalRetry) more, then given up.
	const sbx2 = "sbx_resi_late_given_up"
	ent2 := &proxyEntry{sandboxID: sbx2}
	rc2 := residentialCounterFor(ent2)
	rc2.Add(700)
	finalizeResidential(sbx2)
	rc2.Add(300)
	mu.Lock()
	tries, failNext = nil, 1<<30
	mu.Unlock()
	rc2.release()
	if got := settle(1 + len(resiFinalRetry)); len(got) != 1+len(resiFinalRetry) {
		t.Fatalf("writes of a final the spool never takes = %v, want %d", got, 1+len(resiFinalRetry))
	}
	rc2.mu.Lock()
	armed := rc2.retryArmed
	rc2.mu.Unlock()
	if armed {
		t.Fatal("a try is still armed after the tries were spent")
	}
	mu.Lock()
	failNext = 0
	mu.Unlock()
}
