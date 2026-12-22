package main

// The per-sandbox egress proxy: domain-level filtering and per-host request
// transforms for sandbox traffic on :80 and :443.
//
// ── When it is in the path ──────────────────────────────────────────────────
// Only for sandboxes whose policy needs it (a domain allow-list, or a transform
// rule). A pure-CIDR policy — which is every sandbox today — stays entirely in
// nftables: no proxy, no termination, no added latency, no new attack surface.
// applyEgressPolicy installs the redirect rule only when Policy.Proxy is set.
//
// ── How a connection gets here ──────────────────────────────────────────────
// nft `redirect` in table ip platinum_egress rewrites the destination of the
// sandbox's :80/:443 TCP to the bridge address, where this listener sits. The
// original destination survives in the conntrack entry and is read back with
// SO_ORIGINAL_DST. The source address identifies the sandbox — it is the IP the
// host allocator handed that TAP, and the anti-spoof sets in table bridge
// pt_l2_v1 are what stop a guest from claiming a neighbour's (see l2iso.go).
//
// ── What it does NOT decrypt ────────────────────────────────────────────────
// TLS is terminated ONLY for a host that has a transform rule, because
// injecting a header into an encrypted stream is impossible otherwise. Domain
// filtering alone never terminates: the SNI is plaintext in the ClientHello, so
// those connections are inspected and then spliced through byte-for-byte. This
// is the difference between "the platform can see which host you called" and
// "the platform can see what you sent", and it is worth keeping sharp.
//
// A sandbox holding an org-secret binding (egresssecrets.go) is no exception,
// and the exception it used to be is worth writing down. That design terminated
// EVERY :443 connection such a sandbox opened — including hosts with no rule of
// their own — on the reasoning that a credential written to one allow-listed
// host can be read back from wherever that host chooses to serve it, and the
// response scrubber cannot see through a splice. The reasoning is correct. The
// conclusion was still wrong, for the reason in the next paragraph, and the
// price was steep: binding one credential downgraded the sandbox's HTTPS to
// EVERY host. Certificate-pinning clients broke, HTTP/2 and gRPC became
// impossible (the MITM leg offers only http/1.1), mTLS became impossible,
// WebSocket upgrades were refused, Range and conditional requests were stripped
// so resumable downloads and registry digest checks broke, Accept-Encoding was
// forced to identity, and every byte of every response was copied through the
// scrubber. That collateral is the single best reason a tenant would unbind the
// credential and paste the raw key back into an environment variable, which is
// a strictly worse outcome than anything it was buying.
//
// ── The scrubber is a tripwire, not a boundary ──────────────────────────────
// Response scrubbing cannot be a boundary against an origin that COOPERATES
// with the guest: the guest asks for the credential back re-encoded, split
// across two bodies, in a field the scrubber does not model, or simply reads it
// from that origin off-box — and every one of those works no matter how many
// connections are terminated. What scrubbing genuinely catches is the ACCIDENTAL
// echo: a debug endpoint reflecting the request headers, an error page quoting
// the Authorization it rejected. That is worth having and it is worth exactly
// what it is worth. Buying it at the cost above, for a guarantee we never had,
// was the wrong trade.
//
// So termination is decided PER DESTINATION: a connection is terminated when
// the applied policy's transform rule for THAT SNI carries a credential
// placeholder (or an armed binding names that SNI). A sandbox holding a
// credential for api.stripe.com splices github.com exactly as an unbound
// sandbox does — no MITM, no hygiene, no scrubber, h2 and pinning and
// WebSocket intact. See credentialDest.
//
// ── The two properties that make it safe ────────────────────────────────────
//  1. A hostile guest controls BOTH the address it dials and the name it
//     claims, so an SNI is a request, not evidence. For a domain-allowed
//     connection the proxy RESOLVES the name itself and dials that — claiming
//     google.com gets you google.com, not whatever address you pointed at it.
//  2. The proxy's upstream sockets are host-originated, so they traverse OUTPUT
//     and are seen by NONE of the forward-hook rules that contain a sandbox.
//     egresspolicy.CheckDialable is what replaces them, and it runs both on the
//     resolved address and inside the dialer's Control hook on the real
//     sockaddr — which is what closes the rebinding window between the two.

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// proxyPort is where redirected sandbox traffic lands. Fixed rather than
// configurable: it is an implementation detail of a rule this same binary
// writes, and a mismatch between the two would silently blackhole egress.
const proxyPort = 18050

const (
	// helloTimeout bounds how long a connection may sit without telling us what
	// it wants. A guest that opens sockets and says nothing must not pin memory.
	helloTimeout = 10 * time.Second
	// dialTimeout bounds the upstream connect.
	dialTimeout = 15 * time.Second
	// idleTimeout closes a kept-alive client connection that goes quiet.
	idleTimeout = 120 * time.Second
)

// ── bounds on a proxied connection ──────────────────────────────────────────
//
// Every connection here is paid for by the HOST: two file descriptors, two
// goroutines, and on a terminated connection a reader and a writer besides.
// The listener is SHARED by every sandbox on the box, so an unbounded version
// of any of these is not a per-tenant problem — the tenant that exhausts the
// process's descriptors takes every other tenant's egress down with it.
//
// Before these existed the only deadline in the datapath was helloTimeout, and
// it was explicitly CLEARED (twice) the moment the hello had been read. A guest
// that opened a connection, sent a request head and then dribbled its body one
// byte at a time held a host goroutine and an upstream socket for as long as it
// cared to; a guest that asked for a large object and then stopped reading held
// both AND blocked the proxy inside a write, where no read deadline can reach
// it. Neither needed a hostile origin, and neither ever ended on its own.
//
// These are `var` rather than `const` for ONE reason: the tests shrink them so
// a timeout is observable inside a test's own deadline. Nothing outside a
// _test.go file assigns them — the same seam discipline as dialUpstreamFn.
var (
	// exchangeTimeout is the absolute ceiling on ONE request/response exchange.
	// Applied to both legs and re-armed per request, so a kept-alive connection
	// never inherits an expired deadline from the request before it. Generous
	// on purpose: it is the bound on a legitimately large transfer, and the
	// cheap failures are caught by upstreamIdleTimeout long before it.
	exchangeTimeout = 30 * time.Minute
	// upstreamIdleTimeout is how long the origin may go completely silent
	// mid-exchange. "No progress at all" is a different and far cheaper failure
	// than "a long transfer", and it is the one an origin can inflict for free.
	upstreamIdleTimeout = 120 * time.Second
	// spliceIdleTimeout and spliceMaxLifetime bound a connection that is passed
	// through byte for byte. A splice parses nothing, so there is no message
	// boundary at which anything can be re-decided about it — how long it may
	// exist is the only control left over one.
	//
	// The idle bound is enforced by re-arming a read deadline around io.Copy,
	// so detection lands somewhere between one and two idle windows after the
	// last byte. That imprecision buys the kernel-side splice(2) fast path,
	// which a per-read copy loop would give up.
	spliceIdleTimeout = 10 * time.Minute
	spliceMaxLifetime = 6 * time.Hour
)

const (
	// maxConnsPerSandbox caps how many connections one sandbox may have in
	// flight through the proxy at once. Two descriptors each, against a
	// process-wide limit shared with every other tenant and with the host
	// agent's own work (CH supervision, CP polling, S3), so the cap is what
	// turns "a guest opened 60k sockets" from a host outage into that guest's
	// own problem. 256 is far above any real workload's concurrency — a package
	// install or a container pull runs tens — and far below anything that
	// threatens the process.
	maxConnsPerSandbox = 256
	// proxyConnLogEvery throttles the over-cap log line. Without it a guest
	// sitting at the cap writes one line per connect attempt, which is a log
	// flood it gets for free.
	proxyConnLogEvery = 30 * time.Second
)

// maxInformationalResponses bounds how many 1xx responses the proxy will read
// past while waiting for the final response to one request.
//
// Real traffic sends at most a couple: a 100 Continue answering an Expect:,
// and/or one or two 103 Early Hints from a CDN. Eight is several times that,
// and it is the difference between "an origin that never sends a final
// response ties up one request" and "it ties up the connection for as long as
// it cares to keep talking". Nothing is retained across an iteration, so the
// bound is on time, not memory.
const maxInformationalResponses = 8

// ── policy registry ─────────────────────────────────────────────────────────

// proxyReg maps a sandbox's guest IP to the policy in force for it. Written by
// applyEgressPolicy, read on every connection.
//
// Keyed by IP rather than sandbox id because the source address is all a
// redirected socket carries. Entries are removed at teardown; a connection that
// arrives with no entry is REFUSED, never defaulted to open — the redirect rule
// and the registry entry are installed together, so their disagreement means
// something is wrong and the safe reading of "wrong" is closed.
// byTap is a second index over the same entries. Teardown happens in
// teardownTAP, which knows only the interface name — and there are 22 call
// sites of it, so an index is cheaper and far less error-prone than threading
// the address through every one of them.
var proxyReg = struct {
	sync.RWMutex
	byIP  map[string]*proxyEntry
	byTap map[string]string // tap → ip
}{byIP: map[string]*proxyEntry{}, byTap: map[string]string{}}

type proxyEntry struct {
	sandboxID string
	tap       string
	policy    *egresspolicy.Policy
	// ca is the per-sandbox MITM authority, non-nil only when the policy has a
	// transform rule. See egressca.go.
	ca *sandboxCA
	// caPending records that the guest was unreachable when the authority was
	// installed (a create-time apply runs before the in-VM agent answers), so
	// syncGuestCA finishes the job at guest-ready.
	caPending bool
	// caSyncing coalesces the recovery/ready callbacks that may both notice a
	// pending authority. caPending deliberately remains true while this is
	// true: clearing it before the guest operation succeeds would let the
	// lease loop arm credentials against trust the guest has not acknowledged.
	caSyncing bool
	// carriesPlaceholder reports that this sandbox's APPLIED POLICY would put a
	// credential placeholder on the wire for SOME host. It is a STATIC property
	// of the policy, computed once here.
	//
	// It is deliberately whole-sandbox. Since termination became a
	// per-destination decision (credentialDest), it primarily marks the pre-arm
	// window in which a rule already carries a placeholder but the lease has not
	// arrived. An unnamed TLS destination cannot match a transform and therefore
	// cannot receive a credential; its address policy is authoritative.
	//
	// ── Why a STATIC flag, and not a live armed reading ─────────────────────
	// This is the property the pre-arm window rests on, and it is the one thing
	// here not to weaken. armedFor() is a LIVE reading taken once, at connect
	// time, and a spliced connection has no message boundary at which to take it
	// again. Every sandbox is unarmed at boot and re-enters unarmed on any lease
	// hiccup (the <30s condition in secretsHealthy, an anti-spoof flap, the
	// window secretSweep opens ahead of leaseOnce), so a gate keyed on the live
	// reading enforces nothing during exactly the window a guest can arrange to
	// be in: connect early, hold the socket, wait for the lease.
	//
	// The ORDERING is what makes the static form airtight. The policy is applied
	// before the guest has a network at all, and arming REQUIRES a policy that
	// already carries the binding's placeholder in a transform rule for every
	// host on its allow-list (secretsPolicySupportsArming, which the lease path
	// and secretsHealthy both gate on). A destination therefore becomes a
	// credential destination in the POLICY strictly before it can become one in
	// the lease — so there is no window in which a connection is spliced and
	// only later has to be scrubbed. The single exception is a policy RE-APPLY
	// that introduces a placeholder where the previous policy had none, which is
	// why proxyRegister tears down whatever the previous entry left open.
	carriesPlaceholder bool
	// policyGen/spliceGen are the generations of the shared connection trackers
	// when this immutable entry was published. A policy re-apply bumps both
	// before publishing its replacement, so a handler that raced the re-apply
	// cannot register a connection against stale policy after the sweep.
	policyGen uint64
	// spliceGen also advances after the pre-arm splice sweep. Atomic publication
	// lets connections begun before that sweep fail while connections begun
	// afterwards use the same policy normally.
	spliceGen atomic.Uint64
	// active tracks parsed/terminated HTTP connections. Unlike the live lease,
	// the *policy* is fixed in proxyEntry and pumpHTTP historically kept using it
	// for the whole keepalive lifetime. Every re-apply closes these connections;
	// the guest reconnects and is dispatched against the replacement entry.
	active *liveSplices
	// retired is set when the entry leaves the registry: proxyUnregister (before
	// it finalizes the residential counter) or a proxyRegister that replaces it.
	// A handler holding it may still be dialing; dialForEntry refuses it.
	retired atomic.Bool
	// live tracks the connections this sandbox currently holds OPAQUE, so a
	// re-apply has something to tear down. Only spliced connections are in it —
	// plus a :443 connection that upgraded to 101, which is a splice by another
	// route. Parsed connections live in active: they re-read the LEASE on every
	// request, but retain this immutable policy and therefore must reconnect on
	// every policy generation.
	live *liveSplices
}

// liveSplices is a generation-checked set of connection teardowns. `live` uses
// it for opaque streams and `active` uses it for parsed HTTP connections.
//
// Keyed by a serial rather than by net.Conn so a handler removes exactly its
// own entry, and holding a closure rather than a conn so both ends of a splice
// go down together — closing only the guest side leaves the upstream copy
// goroutine parked until its idle deadline.
type liveSplices struct {
	mu sync.Mutex
	m  map[uint64]func()
	n  uint64
	// Bumped by every closeAll. A caller decides to splice, then DIALS — DNS
	// plus connect(2), up to dialTimeout, and the guest picks the destination —
	// and only registers afterwards. A sweep inside that window would find an
	// empty set and the handler would go on to splice a connection nothing can
	// reach. Capturing the generation before the dial and refusing the add if
	// it moved closes that hole without holding a lock across the dial.
	gen uint64
}

// gen reports the current sweep generation, to be captured BEFORE a dial and
// handed back to add.
func (l *liveSplices) gen0() uint64 {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.gen
}

// add registers a splice teardown. It reports false when a sweep ran since
// atGen was taken, in which case the caller must close rather than splice: the
// sweep was the signal that this connection is no longer allowed to be raw.
func (l *liveSplices) add(closeBoth func(), atGen uint64) (uint64, bool) {
	// A nil set cannot be swept, so nothing can have invalidated atGen; admit
	// the connection rather than refusing traffic over a missing field.
	if l == nil {
		return 0, true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.gen != atGen {
		return 0, false
	}
	if l.m == nil {
		l.m = map[uint64]func(){}
	}
	l.n++
	l.m[l.n] = closeBoth
	return l.n, true
}

func (l *liveSplices) remove(id uint64) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.m, id)
}

func (l *liveSplices) count() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.m)
}

// closeAll tears down every registered connection and returns how many there
// were. The closures run OUTSIDE the lock: a handler removing itself as it
// unwinds would otherwise deadlock against the caller that just closed it.
func (l *liveSplices) closeAll() int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	l.gen++
	fns := make([]func(), 0, len(l.m))
	for id, fn := range l.m {
		fns = append(fns, fn)
		delete(l.m, id)
	}
	l.mu.Unlock()
	for _, fn := range fns {
		fn()
	}
	return len(fns)
}

// liveSet returns the entry's splice set, or a fresh one when there is no
// previous entry. Nil-safe so proxyRegister can carry the set forward without
// branching on first registration.
func (e *proxyEntry) liveSet() *liveSplices {
	if e == nil || e.live == nil {
		return &liveSplices{}
	}
	return e.live
}

func (e *proxyEntry) activeSet() *liveSplices {
	if e == nil || e.active == nil {
		return &liveSplices{}
	}
	return e.active
}

func proxyRegister(ip, tap, sandboxID string, p *egresspolicy.Policy, ca *sandboxCA, caReady bool) {
	proxyReg.Lock()
	prev := proxyReg.byIP[ip]
	// The set is CARRIED FORWARD, not rebuilt. It used to be a value field, so
	// each apply started empty and only `prev` was ever swept — one generation
	// of lookback. A sandbox that is applied twice before it gains a
	// placeholder (create, resume, restore and boot rehydrate all apply) left
	// the older generation's splices running with nothing holding a handle to
	// them.
	live := prev.liveSet()
	active := prev.activeSet()
	// EVERY policy generation invalidates every connection decided under the
	// previous one. Opaque splices cannot be re-decided at all, while parsed
	// keepalives re-read leases but retain this immutable *proxyEntry and their
	// upstream socket. Closing both classes is the only atomic interpretation of
	// a newly added deny or removed allow.
	var closedSplices, closedParsed int
	if prev != nil {
		closedSplices = live.closeAll()
		closedParsed = active.closeAll()
	}
	ent := &proxyEntry{sandboxID: sandboxID, tap: tap, policy: p, ca: ca,
		caPending:          ca != nil && !caReady,
		carriesPlaceholder: policyCarriesPlaceholder(p),
		policyGen:          active.gen0(),
		active:             active, live: live}
	ent.spliceGen.Store(live.gen0())
	proxyReg.byIP[ip] = ent
	proxyReg.byTap[tap] = ip
	if prev != nil {
		prev.retired.Store(true)
	}
	proxyReg.Unlock()
	if closedSplices+closedParsed > 0 {
		secretLog("closed %d spliced and %d parsed connection(s) for %s: egress policy generation changed",
			closedSplices, closedParsed, sandboxID)
	}
	// The residential grant (its URL carries the exit country) was issued for
	// the previous policy. Drop it so the next connection fetches one for this
	// policy, instead of exiting with the old settings until the cache expires.
	forgetUpstreamURL(sandboxID)
	// A policy re-apply can narrow the domain list or drop a transform rule out
	// from under a credential that is already armed. Re-validate here rather
	// than at the next request: an armed binding whose host no longer forces
	// TLS termination would be spliced through unsubstituted AND unscrubbed,
	// which is silent in the datapath and loud only here.
	reviewArmedSecrets(sandboxID, ent)
}

// ── per-sandbox connection cap ──────────────────────────────────────────────

// proxyConns counts each sandbox's in-flight proxied connections.
//
// Deliberately NOT a field on proxyEntry: a policy re-apply replaces the entry
// while its connections are still running, and a counter that moved with the
// entry would leak one slot per connection that outlived one — which an
// attacker reaches by doing nothing at all, since the leak is in the accounting
// rather than in the traffic.
var proxyConns = struct {
	sync.Mutex
	n       map[string]int
	lastLog map[string]time.Time
}{n: map[string]int{}, lastLog: map[string]time.Time{}}

// proxyConnAcquire takes one of the sandbox's slots. The second return value is
// the log throttle: report is true at most once per proxyConnLogEvery, so a
// guest parked at the cap cannot turn the refusal into a log flood.
func proxyConnAcquire(sandboxID string) (ok, report bool) {
	now := time.Now()
	proxyConns.Lock()
	defer proxyConns.Unlock()
	if proxyConns.n[sandboxID] < maxConnsPerSandbox {
		proxyConns.n[sandboxID]++
		return true, false
	}
	if now.Sub(proxyConns.lastLog[sandboxID]) < proxyConnLogEvery {
		return false, false
	}
	proxyConns.lastLog[sandboxID] = now
	return false, true
}

func proxyConnRelease(sandboxID string) {
	proxyConns.Lock()
	defer proxyConns.Unlock()
	if k := proxyConns.n[sandboxID] - 1; k > 0 {
		proxyConns.n[sandboxID] = k
		return
	}
	// Deleted rather than left at zero: sandbox ids are unbounded over the life
	// of the process.
	delete(proxyConns.n, sandboxID)
	delete(proxyConns.lastLog, sandboxID)
}

func proxyUnregister(ip string) {
	proxyReg.Lock()
	sandboxID := ""
	var ent *proxyEntry
	if e := proxyReg.byIP[ip]; e != nil {
		ent = e
		delete(proxyReg.byTap, e.tap)
		sandboxID = e.sandboxID
		// Before finalizeResidential below: see residentialCounterFor.
		e.retired.Store(true)
	}
	delete(proxyReg.byIP, ip)
	proxyReg.Unlock()
	if ent != nil {
		ent.live.closeAll()
		ent.active.closeAll()
	}
	// No proxy entry means no termination, so nothing could be substituted or
	// scrubbed. Leaving a credential armed past that point is a credential with
	// no datapath to protect it. (secretsHealthy would also catch this on the
	// next sweep; doing it here makes the window zero.)
	if sandboxID != "" {
		zeroizeSandbox(sandboxID, "egress proxy registry entry removed")
		finalizeResidential(sandboxID)
		keyFailoverForget(sandboxID)
		proxyNoisyLogForget(sandboxID)
	}
}

func proxyLookup(ip string) *proxyEntry {
	proxyReg.RLock()
	defer proxyReg.RUnlock()
	return proxyReg.byIP[ip]
}

// proxyIPForTap resolves the teardown path's interface name back to the address
// the registry and the nft rules are keyed on.
func proxyIPForTap(tap string) (ip, sandboxID string) {
	proxyReg.RLock()
	defer proxyReg.RUnlock()
	ip = proxyReg.byTap[tap]
	if e := proxyReg.byIP[ip]; e != nil {
		sandboxID = e.sandboxID
	}
	return ip, sandboxID
}

// ── listener ────────────────────────────────────────────────────────────────

var (
	proxyStartMu sync.Mutex
	proxyLn      net.Listener
)

// startEgressProxy brings the listener up once, lazily — the first time a
// policy needs it. A host whose sandboxes never use domain filtering or
// transforms never opens the socket at all.
//
// Bound to the bridge address specifically, not 0.0.0.0: combined with the
// input rule ensureProxyInput installs (which is itself scoped to the bridge
// interface and the sandbox subnet), that is two independent reasons the port
// is unreachable from anywhere but a sandbox.
// Deliberately NOT a sync.Once. A Once consumed by a FAILED bind would never
// retry, and — far worse — every later call would return nil while no listener
// existed. The policy apply would then report success and install the redirect,
// silently blackholing that sandbox's :80/:443 for the life of the process.
// Only a successful listen is recorded.
func startEgressProxy() error {
	proxyStartMu.Lock()
	defer proxyStartMu.Unlock()
	if proxyLn != nil {
		return nil
	}
	addr := net.JoinHostPort(hostGwIP, strconv.Itoa(proxyPort))
	ln, err := net.Listen("tcp4", addr)
	if err != nil {
		return fmt.Errorf("egress proxy listen %s: %w", addr, err)
	}
	proxyLn = ln
	log.Printf("[egress-proxy] listening on %s", addr)
	go acceptLoop(ln)
	return nil
}

func acceptLoop(ln net.Listener) {
	for {
		c, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			// A transient accept error must not kill the loop and take every
			// sandbox's egress with it.
			log.Printf("[egress-proxy] accept: %v", err)
			time.Sleep(50 * time.Millisecond)
			continue
		}
		go func() {
			defer func() {
				// One malformed connection must never take the host-agent down.
				if r := recover(); r != nil {
					log.Printf("[egress-proxy] PANIC recovered: %v", r)
				}
			}()
			handleProxyConn(c)
		}()
	}
}

func handleProxyConn(c net.Conn) {
	defer c.Close()

	src, ok := c.RemoteAddr().(*net.TCPAddr)
	if !ok {
		return
	}
	srcIP := src.IP.String()
	ent := proxyLookup(srcIP)
	if ent == nil {
		// Redirected here with no policy on file. Fail closed and say so: this
		// means the redirect rule outlived its registry entry, which is a bug
		// worth seeing rather than a condition to paper over.
		log.Printf("[egress-proxy] refusing %s: no policy registered", srcIP)
		return
	}
	// The cap is taken here, before anything is read or dialed, because every
	// step below costs the host something. Refused by closing the socket: there
	// is no HTTP response yet to carry a status, and the guest is meant to
	// experience its own cap as connection pressure rather than as a message it
	// can distinguish from the origin's.
	if ok, report := proxyConnAcquire(ent.sandboxID); !ok {
		if report {
			log.Printf("[egress-proxy] %s: refusing connection, %d already in flight", ent.sandboxID, maxConnsPerSandbox)
		}
		return
	}
	defer proxyConnRelease(ent.sandboxID)

	dst, err := originalDst(c)
	if err != nil {
		log.Printf("[egress-proxy] %s: original dst: %v", ent.sandboxID, err)
		return
	}
	// The redirect rule excludes the bridge subnet so neighbour traffic stays on
	// the forward path where the cross-tenant drops live. Re-check anyway: this
	// is the one place a rule ordering mistake would turn into cross-tenant
	// reachability, and the check costs nothing.
	if err := egresspolicy.CheckDialable(dst.Addr()); err != nil {
		log.Printf("[egress-proxy] %s: refusing original dst: %v", ent.sandboxID, err)
		return
	}

	switch dst.Port() {
	case 443:
		handleTLS(c, ent, dst)
	case 80:
		handleHTTP(c, ent, dst)
	default:
		// Only :80 and :443 are redirected, so this is unreachable unless the
		// nft rule was edited by hand.
		log.Printf("[egress-proxy] %s: unexpected port %d", ent.sandboxID, dst.Port())
	}
}

// ── which destinations carry a credential ───────────────────────────────────

// credentialDest reports whether a credential can be written on a connection to
// THIS destination. It is the single predicate behind two decisions that have
// to agree exactly — handleTLS terminating, and pumpHTTP applying request and
// response hygiene — because termination without hygiene protects nothing and
// hygiene without termination is unreachable.
//
// ── the static half ─────────────────────────────────────────────────────────
// ruleCarriesPlaceholder comes from the APPLIED POLICY's transform rule for
// this host, not from the live lease. That is what covers the pre-arm window:
// every sandbox is unarmed at boot and re-enters unarmed on any lease hiccup,
// and a gate that went quiet there would terminate nothing, strip no Upgrade
// and refuse no 101 — and a 101 taken in that window is handed to splice() for
// its whole lifetime, so it outlives the arming that was meant to protect it.
// The static reading is true before the guest has a network at all. Do not
// replace it with an armed check; that regression has been made once already.
//
// ── the live half ───────────────────────────────────────────────────────────
// armedCoversHost is belt and braces. secretsPolicySupportsArming refuses to
// arm a binding unless the policy already carries that binding's placeholder in
// a transform rule for every host on its allow-list, so a host this returns
// true for has already returned true from the static half. It is kept so that
// if that arm-time check is ever loosened, the datapath does not silently
// splice a host it is actively writing a credential to.
//
// ── port ────────────────────────────────────────────────────────────────────
// Only :443. substituteRequest refuses to resolve a placeholder on any other
// port, and pumpHTTP answers a PLACEHOLDER-CARRYING transform on :80 with a 426
// before it applies anything, so no credential can reach a plaintext
// destination — which makes hygiene there pure collateral damage. (A transform
// of ordinary static values on :80 still applies, as it always has; it carries
// no credential, so it is none of this predicate's business.) host == "" is the
// unnamed destination handleTLS refuses outright.
func credentialDest(ruleCarriesPlaceholder bool, armed *armedSet, host string, port int) bool {
	if port != 443 || host == "" {
		return false
	}
	return ruleCarriesPlaceholder || armedCoversHost(armed, host)
}

// armedCoversHost reports whether any binding in the armed set names host on
// its OWN allow-list — which is the list that decides where that credential may
// go, and is narrower than the sandbox's domain allow-list.
//
// A free function rather than a method so this file owns the predicate it gates
// on; armedBinding.matches is the shared definition of "on that list" and is
// reused rather than re-implemented.
func armedCoversHost(armed *armedSet, host string) bool {
	if armed == nil {
		return false
	}
	h := egresspolicy.NormalizeHost(host)
	if h == "" {
		return false
	}
	for _, b := range armed.byPlaceholder {
		if b.matches(h) {
			return true
		}
	}
	return false
}

// ── :443 ────────────────────────────────────────────────────────────────────

func handleTLS(c net.Conn, ent *proxyEntry, dst netip.AddrPort) {
	_ = c.SetReadDeadline(time.Now().Add(helloTimeout))
	hello, sni, err := peekClientHello(c)
	if err != nil {
		// Not TLS (or a hello we cannot read). We have no hostname, so the
		// decision falls back to the address alone.
		if len(hello) == 0 {
			return
		}
		sni = ""
	}
	_ = c.SetReadDeadline(time.Time{})

	// dst is replaced only when a refused name resolves to an allowed address;
	// everything below then dials that address (decideConn).
	var verdict egresspolicy.Verdict
	verdict, dst = decideConn(ent, sni, dst)
	if verdict == egresspolicy.VerdictDeny {
		proxyLog(ent, "deny", sni, dst, "")
		return
	}

	headers := map[string]string(nil)
	var substitute []string
	if sni != "" {
		headers = ent.policy.RuleFor(sni)
		substitute = ent.policy.ExactSubstituteFor(sni)
	}

	armed := armedFor(ent.sandboxID)

	// An unnamed TLS connection has no transform key and therefore cannot carry
	// a credential. It follows the address verdict above: default-open (or an
	// explicit CIDR allow under default-deny) splices it normally; a denied
	// address returned before this point. substituteRequest independently
	// requires a non-empty pinnedHost, so no later HTTP path can widen this.

	// ── Termination, decided per destination ────────────────────────────────
	//
	// `headers` is the applied policy's transform rule for THIS SNI, so this
	// asks the narrow question: would a request to this host carry a credential?
	// A host with no rule of its own is spliced even on a sandbox that holds a
	// credential for some other host — that is the whole point, and the header
	// of this file has the reasoning and the residual it accepts.
	//
	// Not knowable from a splice, and therefore not defended here: a response
	// from a NON-credential host that echoes the credential. Getting one
	// requires an origin cooperating with the guest, against which scrubbing was
	// never a boundary anyway (it can be re-encoded, split across two bodies, or
	// simply read off-box), so terminating every host bought a guarantee we did
	// not have at a cost the header spells out. This is deliberate. Do not
	// "fix" it by widening the gate back to the sandbox.
	mustTerminate := credentialDest(hostCarriesCredential(headers, substitute), armed, sni, 443)
	// Fail closed: with no authority there is no leaf, so there is nothing to
	// terminate a credential destination with, and splicing it is precisely what
	// must not happen.
	if mustTerminate && ent.ca == nil {
		proxyLog(ent, "armed-refuse-no-ca", sni, dst, "this destination carries a credential for this sandbox, which has no egress certificate authority")
		return
	}

	// No transform for this host → splice. The bytes we already read are
	// replayed first; nothing is decrypted, the guest's TLS session is with the
	// real origin and is verified by the guest's own trust store, and whatever
	// the two of them negotiate — h2, mTLS, a pinned certificate, a WebSocket —
	// is between them. This is the branch a sandbox holding a credential now
	// reaches for every host that is not a destination for it.
	if !mustTerminate && (len(headers) == 0 || ent.ca == nil) {
		// Worth a line when this sandbox HAS headers for this destination and we
		// are nevertheless not terminating: the armed set and the policy
		// disagree, and the only other symptom is a request that quietly
		// carries no credential.
		if len(headers) > 0 {
			proxyLog(ent, "splice-with-headers", sni, dst, fmt.Sprintf("%d header(s), armed=%t ca=%t", len(headers), armed != nil, ent.ca != nil))
		}
		// Through the same seam pumpHTTP uses. It defaults to dialUpstream and
		// only a test reassigns it; the splice branch calling the function
		// directly meant this path — the one the whole invariant above is about
		// — was the one path a test could not stand in front of.
		// Captured BEFORE the dial. The dial is DNS plus connect(2) to a
		// destination the guest chose, so it is long and attacker-influenceable;
		// a sweep landing inside it would find an empty set and this handler
		// would splice anyway. add() refuses if the generation moved.
		spliceGen := ent.spliceGen.Load()
		up, err := dialForEntry(ent, verdict, sni, dst, 443)
		if err != nil {
			proxyLog(ent, "dial-fail", sni, dst, err.Error())
			return
		}
		defer up.Close()
		// The hello is host-originated bytes on a socket that has never had a
		// deadline; splice arms its own below, but this write precedes it.
		_ = up.SetWriteDeadline(time.Now().Add(dialTimeout))
		if _, err := up.Write(hello); err != nil {
			// Logged, because a silent return here is indistinguishable from a hung
			// destination: the guest sees a TCP close with no bytes ("Empty reply
			// from server", curl 52) and nothing on the host says why.
			proxyLog(ent, "splice-hello-write-fail", sni, dst, err.Error())
			return
		}
		proxyLog(ent, "splice", sni, dst, "")
		// Registered so a policy re-apply that starts carrying a placeholder
		// can tear this down; see proxyRegister. Both ends, because closing one
		// leaves the other copy direction parked until its idle deadline.
		id, ok := ent.live.add(func() { _ = c.Close(); _ = up.Close() }, spliceGen)
		if !ok {
			// Swept mid-dial: the policy or the lease changed under us and this
			// connection is no longer allowed to be raw. Drop it; the guest
			// reconnects and re-decides against the current policy.
			proxyLog(ent, "splice-refused", sni, dst, "policy changed during dial")
			return
		}
		splice(c, up)
		ent.live.remove(id)
		return
	}

	// Transform on HTTPS: the only path that terminates TLS. Reached for a host
	// with a transform rule of any kind, and for a credential destination
	// whatever its rule looks like.
	leaf, err := ent.ca.leafFor(sni)
	if err != nil {
		proxyLog(ent, "cert-fail", sni, dst, err.Error())
		return
	}
	client := tls.Server(&replayConn{Conn: c, pending: hello}, &tls.Config{
		Certificates: []tls.Certificate{*leaf},
		MinVersion:   tls.VersionTLS12,
		// Offer only HTTP/1.1. The transform is applied by parsing HTTP/1.1
		// messages; negotiating h2 and then speaking 1.1 would be a protocol
		// error, so the honest move is to not offer it.
		NextProtos: []string{"http/1.1"},
	})
	_ = client.SetDeadline(time.Now().Add(helloTimeout))
	if err := client.Handshake(); err != nil {
		proxyLog(ent, "mitm-handshake-fail", sni, dst, err.Error())
		return
	}
	_ = client.SetDeadline(time.Time{})
	defer client.Close()

	proxyLog(ent, "transform", sni, dst, fmt.Sprintf("%d header(s) %d substitute credential=%v", len(headers), len(substitute), mustTerminate))
	pumpHTTP(client, ent, verdict, sni, dst, 443, headers)
}

// peekClientHello reads until a full ClientHello is buffered and returns those
// bytes alongside the SNI. The bytes are returned so a spliced connection can
// replay them verbatim to the origin.
func peekClientHello(c net.Conn) ([]byte, string, error) {
	buf := make([]byte, 0, 1024)
	tmp := make([]byte, 1024)
	for len(buf) < egresspolicy.MaxClientHello {
		n, err := c.Read(tmp)
		buf = append(buf, tmp[:n]...)
		if n > 0 {
			sni, perr := egresspolicy.ParseSNI(buf)
			if perr == nil {
				return buf, sni, nil
			}
			if !errors.Is(perr, egresspolicy.ErrNeedMore) {
				return buf, "", perr
			}
		}
		if err != nil {
			return buf, "", err
		}
	}
	return buf, "", egresspolicy.ErrNotClientHello
}

// replayConn re-serves already-consumed bytes before reading from the socket.
type replayConn struct {
	net.Conn
	pending []byte
}

func (r *replayConn) Read(p []byte) (int, error) {
	if len(r.pending) > 0 {
		n := copy(p, r.pending)
		r.pending = r.pending[n:]
		return n, nil
	}
	return r.Conn.Read(p)
}

// ── :80 ─────────────────────────────────────────────────────────────────────

func handleHTTP(c net.Conn, ent *proxyEntry, dst netip.AddrPort) {
	pumpHTTP(c, ent, egresspolicy.VerdictDeny /* re-decided per request */, "", dst, 80, nil)
}

// pumpHTTP proxies HTTP/1.1 messages between a client stream and upstream,
// injecting headers where a rule matches.
//
// The policy decision is re-made for EVERY request. On a kept-alive connection
// the Host header can change between requests, and a decision made once at
// connect time would let the first allowed host escort every later one through.
//
// On the :443 path the hostname is pinned to the SNI the certificate was issued
// for: a request whose Host disagrees with the SNI is refused rather than
// followed, so a transform (or an allow) can never be obtained for one host and
// spent on another.
func pumpHTTP(client net.Conn, ent *proxyEntry, sniVerdict egresspolicy.Verdict,
	pinnedHost string, dst netip.AddrPort, port int, sniHeaders map[string]string) {
	active := ent.activeSet()
	activeID, ok := active.add(func() { _ = client.Close() }, ent.policyGen)
	if !ok {
		return
	}
	defer active.remove(activeID)

	// Request heads are bounded (egresshead.go); bodies are not.
	clientHead := newHeadCapReader(client)
	br := bufio.NewReader(clientHead)
	bw := bufio.NewWriter(client)

	var (
		up net.Conn
		// upDL is the same connection as `up`, kept separately because on :443
		// `up` is the TLS client wrapped AROUND it. Everything that reads the
		// upstream — the response head, the body streaming through the
		// scrubber, the drain inside resp.Body.Close() — goes through it, which
		// is why one wrapper is used instead of a SetDeadline at each of those
		// call sites (three of which are inside net/http, where there is no
		// call site to reach).
		upDL *deadlineConn
		upBr *bufio.Reader
		// upHead bounds each response head read through upBr (egresshead.go).
		upHead *headCapReader
		upKey  string
		// sticky is every armed credential set seen on this connection, merged
		// (keepScrubbing). It is never cleared and never loses a value:
		// revoking or rotating a lease mid-connection must stop INJECTION
		// (which reads the registry fresh, below) without ever turning the
		// response scrubber off for what was already injected, because the
		// responses still in flight are exactly the ones that might carry it.
		sticky *armedSet
		// forcedByName pins this connection to resolve-the-name dialing once
		// any request on it has substituted a credential. Monotonic on purpose:
		// a key that flipped with each request would tear down and re-handshake
		// the upstream TLS session on every alternation.
		forcedByName bool
		// basicScrub collects the exact encoded Basic credentials written on
		// this connection (substituteGuestRequest), so a verbatim echo of the
		// Authorization header is redacted like a raw value would be.
		basicScrub []scrubExtra
		// replay is the copy of the current request's body kept for a second
		// key (egressfailover.go). nil when the request has only one.
		replay *replayBody
	)
	defer func() { replay.release() }()
	closeUp := func() {
		if up != nil {
			up.Close()
			up, upDL, upBr, upHead, upKey = nil, nil, nil, nil, ""
		}
	}
	defer closeUp()

	for {
		_ = client.SetReadDeadline(time.Now().Add(idleTimeout))
		clientHead.arm(maxProxyRequestHead)
		req, err := http.ReadRequest(br)
		clientHead.disarm()
		if err != nil {
			return // EOF, idle timeout, a malformed request head, or one over maxProxyRequestHead
		}
		// The head is in. Everything left in this iteration is bounded from
		// here: req.Write below READS the guest's body, and resp.Write WRITES
		// the response back to it. This used to clear the deadline outright,
		// which left both unbounded — a body dribbled a byte at a time, or a
		// guest that requests a large object and then stops reading, pinned a
		// goroutine and two descriptors indefinitely, and the second of those
		// blocks the proxy inside a write where no read deadline can reach it.
		// Re-armed per request so a kept-alive connection never inherits an
		// already-expired deadline from the exchange before it.
		exchangeDeadline := time.Now().Add(exchangeTimeout)
		_ = client.SetReadDeadline(exchangeDeadline)
		_ = client.SetWriteDeadline(exchangeDeadline)
		// Captured HERE, at the top of the exchange, for the 101 handoff at the
		// bottom of it. A terminated connection needs no teardown entry while it
		// is still HTTP — it re-reads the lease every request — but a 101 turns
		// it into an opaque tunnel that nothing re-decides, so it joins the
		// splice set. Reading the generation at the point of the add() would
		// make the check vacuous: everything between this request going out and
		// the upgrade coming back (an exchange bounded only by exchangeTimeout)
		// is exactly the window in which a sweep must win. add() refuses if the
		// generation moved, and the connection is dropped instead of tunnelled.
		spliceGen := ent.spliceGen.Load()

		// CONNECT is refused explicitly. Nothing routes one here today — guest
		// traffic is REDIRECTED, so it addresses the origin rather than a proxy
		// — but RequestHost normalizes `CONNECT host:443` perfectly happily,
		// and what a CONNECT asks for is precisely the shape this file cannot
		// substitute into or scrub: an opaque tunnel, chosen by the guest,
		// carrying whatever it likes. The refusal is written down rather than
		// left resting on the absence of a caller.
		if req.Method == http.MethodConnect {
			proxyLog(ent, "connect-refused", req.Host, dst, "")
			writeProxyError(bw, http.StatusMethodNotAllowed, "this proxy does not accept CONNECT")
			return
		}

		host := egresspolicy.RequestHost(req)
		// label names the destination in log lines and refusal text: the
		// hostname, or the address of a request made by IP. For the latter,
		// host stays "". An address names nothing a domain grant or transform
		// rule could match, so the request is decided by the address the guest
		// dialed, the same as a TLS connection with no server name. This used
		// to be a 400 "missing Host header", which refused `curl
		// http://<allowed address>/` on every sandbox whose policy arms this
		// proxy.
		label := host
		if host == "" {
			addr, ok := egresspolicy.RequestAddress(req)
			if !ok {
				writeProxyError(bw, http.StatusBadRequest, "missing Host header")
				return
			}
			label = addr.String()
		}
		if pinnedHost != "" && host != pinnedHost {
			// TLS said one host, HTTP says another. Refuse: the certificate and
			// the allow decision were both for the SNI.
			proxyLog(ent, "host-sni-mismatch", label, dst, "sni="+pinnedHost)
			writeProxyError(bw, http.StatusMisdirectedRequest,
				fmt.Sprintf("Host %q does not match the TLS server name %q", label, pinnedHost))
			return
		}

		// reqDst is the address THIS request dials. A parsed :80 connection can
		// carry a different Host on every request, so the rescue in decideConn
		// is per request and must not leak into the next one through dst.
		verdict, reqDst := sniVerdict, dst
		if pinnedHost == "" {
			verdict, reqDst = decideConn(ent, host, dst)
		}
		if verdict == egresspolicy.VerdictDeny {
			proxyLog(ent, "deny", label, dst, proxyLogRequest(req))
			writeProxyError(bw, http.StatusForbidden,
				fmt.Sprintf("egress to %q is blocked by this sandbox's network policy", label))
			// Keep the connection open: the next request may target an allowed
			// host, and E2B's contract is that a blocked destination still looks
			// like a working socket from inside the sandbox.
			if !drainAndContinue(req) {
				return
			}
			continue
		}

		headers := sniHeaders
		if pinnedHost == "" {
			headers = ent.policy.RuleFor(host)
		}
		// Placeholder mode's grant for this host: header names in which a
		// placeholder the GUEST wrote may be resolved. Read per request, like
		// `headers` on :80; on a terminated :443 connection host is pinned to
		// the SNI, so it is fixed for the connection exactly as `headers` is.
		var substitute []string
		if host != "" {
			substitute = ent.policy.ExactSubstituteFor(host)
		}
		// headerCarries is the marker for "a credential would go out on this
		// request". Hoisted above the plaintext guard because that guard is the
		// first of the three decisions taken off it — the 426 here, the health
		// gate below, and hygiene — and all three have to read the same bit from
		// the same rule.
		headerCarries := transformCarriesPlaceholder(headers)
		// credentialHost is the static bit the plaintext guard and hygiene read:
		// a transform that writes a placeholder, OR a substitution grant. Both
		// are properties of the applied policy, so both hold before arming.
		credentialHost := headerCarries || len(substitute) > 0
		// A transform rule is written onto the connection to the ORIGIN, and on
		// :80 that connection is plaintext: anything Set here leaves the header
		// value in the clear. What must not leave that way is a CREDENTIAL, and
		// the data model now says which values are one — a placeholder in the
		// rule is the control plane's own statement that this header resolves to
		// a secret. So the test is the marker, not "is there a rule at all".
		//
		// Refusing EVERY rule on :80 was the wrong shape of caution. Applying a
		// tenant's transform of ordinary static header values on a plaintext
		// connection is a feature this proxy has always had; those values are
		// already readable back from GET /v1/sandboxes/$ID/network, the tenant
		// chose both the value and the port, and org secrets arriving is no
		// reason to withdraw it from the rules that carry none. A blanket refusal
		// broke working sandboxes to protect a credential that, by the marker,
		// was not there.
		//
		// The direction that must not soften: a PLACEHOLDER-carrying rule on :80
		// stays refused. That is a real credential and a cleartext wire, and the
		// guest gets a coherent 426 instead of a request delivered bare to an
		// origin that will log the credential-less failure. Note this is defence
		// in depth and not the only gate — substituteRequest independently
		// returns (0,0) on `port != 443` (and again on the empty pinnedHost that
		// every non-443 caller passes), so no credential can be resolved onto a
		// plaintext request even if this branch were deleted. What the 426 adds
		// is keeping the placeholder itself off the clear wire and refusing
		// rather than silently sending a request that cannot work. handleTLS is
		// the only caller that ever passes port 443, so this can never fire on a
		// connection that actually terminated TLS.
		//
		// The status code now distinguishes "this host has a secret" from "this
		// host has a plain rule", and the message says so in as many words. That
		// is not a new disclosure: the guest's own `sandbox:<id>` key may list
		// what is attached, and on :443 a credential destination is terminated
		// while every other host is spliced — a far louder signal than a 426.
		// Naming it is worth more to the tenant debugging a rule than the bit is
		// worth to a guest that already has it.
		//
		// A substitution grant is refused on :80 the same way, and statically
		// rather than only when this request happens to carry a placeholder: the
		// grant says a credential may go to this host, a credential never goes
		// out in the clear, and an answer that varied with the request's bytes
		// would be one more thing for a tenant to puzzle over. The guest's
		// placeholder stays off the clear wire as a side effect.
		if credentialHost && port != 443 {
			proxyLog(ent, "transform-refused-plaintext", host, dst, proxyLogRequest(req))
			writeProxyError(bw, http.StatusUpgradeRequired,
				fmt.Sprintf("egress to %q is blocked: this sandbox's policy puts a secret in a request header for this host, and that requires HTTPS", host))
			// Keep the connection open, same as a policy deny: a later request on
			// this connection may target a host with no transform at all.
			if !drainAndContinue(req) {
				return
			}
			continue
		}
		egresspolicy.ApplyTransform(req.Header, headers)

		// ── org secrets ─────────────────────────────────────────────────────
		// The transform above wrote the PLACEHOLDER into the header. This is
		// where it becomes the credential.
		//
		// The health gate runs first and fails CLOSED. It covers three states:
		// a sandbox recovered from disk whose lease has not arrived yet; an
		// armed sandbox where one of the six conditions in secretsHealthy has
		// stopped holding (an expired lease, a superseded epoch, anti-spoof
		// gone — the last of which means proxyLookup(srcIP) can no longer tell
		// tenants apart at all); and a policy that still carries a placeholder
		// with NOTHING armed, which is where an expired lease lands the moment
		// secretSweep deletes it. The alternative to refusing is forwarding the
		// request bare, i.e. sending everything about it to a destination that
		// will log the credential-less failure.
		//
		// headerCarries (computed above the plaintext guard, which reads the same
		// bit) is passed IN rather than re-derived inside secretsBlocked: it is a
		// property of the rule for THIS request, and the store knows nothing
		// about it.
		//
		// `why` is for THIS host's log only. "your lease expired" and "your host
		// is still rehydrating" are different facts about the platform, and a
		// guest that can tell them apart can time an attack against the window.
		//
		// In placeholder mode "this request would carry a credential" is a fact
		// about the REQUEST, not the rule: the guest decides whether to send its
		// placeholder. guestCarriesPlaceholder reads only the shape of the
		// guest's own headers, never the lease, so the gate it opens is not an
		// oracle for whether any particular token is live.
		guestCarries := len(substitute) > 0 && guestCarriesPlaceholder(req.Header, substitute)
		if headerCarries || guestCarries || secretsArmed(ent.sandboxID) {
			if blocked, why := secretsBlocked(ent.sandboxID, headerCarries || guestCarries); blocked {
				secretLog("refusing %s %s: %s", ent.sandboxID, label, why)
				proxyLog(ent, "secret-unavailable", label, dst, proxyLogRequest(req))
				writeProxyError(bw, http.StatusServiceUnavailable,
					fmt.Sprintf("egress to %q is temporarily unavailable for this sandbox", label))
				if !drainAndContinue(req) {
					return
				}
				continue
			}
		}
		cur := armedFor(ent.sandboxID)
		if cur != nil {
			// basicScrub: the encoded Basic credentials this connection has
			// written so far, carried into every later exchange on it, the same
			// way sticky itself never turns scrubbing off mid-connection. It was
			// replaced by this request's set, so a value injected before a
			// rotation stopped being scrubbed on the same connection.
			sticky = cur.withExtra(basicScrub).keepScrubbing(sticky)
		}
		// ── request/response hygiene ────────────────────────────────────────
		//
		// The SAME predicate handleTLS terminated on, evaluated against this
		// request's host. The two have to agree exactly in both directions:
		// termination without hygiene protects nothing, and hygiene on a
		// destination that carries no credential is pure collateral damage —
		// a refused WebSocket, a stripped Range, a lost content coding, and a
		// whole response copied through the scrubber, for a host the credential
		// never goes to.
		//
		// `headerCarries` is the STATIC half and it is load-bearing. Gating on
		// `sticky != nil` left a window on every boot, every rotation and every
		// anti-spoof flap in which a credential destination ran with Upgrade
		// un-stripped, 1xx/101 un-refused and the response guard off — and a 101
		// taken there is handed to splice() for its whole lifetime, so it
		// outlives the arming that was supposed to start protecting it. The
		// refusals further down happen to close that same window a second time
		// today (a placeholder with nothing armed is a 503 before the request is
		// written), which is a reason to keep both, not a reason to drop this.
		//
		// Monotonic per connection by construction: `headers` is fixed for a
		// terminated :443 connection, `host` is pinned to the SNI, and `sticky`
		// is never cleared. So hygiene can only ever turn ON mid-connection,
		// never off — which matters because the responses still in flight when a
		// lease is revoked are exactly the ones that may carry what was injected.
		hygiene := credentialDest(credentialHost, sticky, host, port)
		wantsContinue := false
		// Read before sanitizeArmedRequest removes the headers that say so.
		wantsWebsocket := hygiene && cur.refusesWebsocket(host) && isWebsocketHandshake(req)
		if hygiene {
			wantsContinue = sanitizeArmedRequest(req)
		}
		// The headers before any credential, for a second key to start from.
		var bareHeader http.Header
		if cur.hasFallbacks() {
			bareHeader = req.Header.Clone()
		}
		substituted, unresolved := cur.substituteRequest(req, headers, host, port, pinnedHost)
		noteBasic := func(extra []scrubExtra) {
			if len(extra) == 0 {
				return
			}
			if room := maxBasicScrubPerConn - len(basicScrub); room > 0 {
				basicScrub = append(basicScrub, extra[:min(room, len(extra))]...)
			}
			sticky = sticky.withExtra(extra)
		}
		guestSubstituted, extra := cur.substituteGuestRequest(req, substitute, headers, host, port, pinnedHost)
		substituted += guestSubstituted
		noteBasic(extra)
		if guestCarries && guestSubstituted == 0 {
			// Forwarded verbatim (see substituteGuestRequest for why it is not
			// refused). Logged on the HOST only, by shape: the most common cause
			// is a client that read the variable before the binding existed, or a
			// fork running a process restored from its parent's memory, and the
			// guest's own symptom — a 401 from the origin — names neither.
			proxyLog(ent, "secret-placeholder-unresolved", host, dst, proxyLogRequest(req))
		}
		if substituted > 0 {
			// Dial the NAME from here on, whatever verdict admitted this
			// connection. A guest that points an allow-listed hostname at an
			// address it controls gets in on a CIDR allow — and then the
			// credential is written onto a request delivered to the attacker.
			// The name is what the allow-list and the binding were granted to,
			// so the name is what must be contacted.
			forcedByName = true
			proxyLog(ent, "secret-substituted", host, dst, fmt.Sprintf("%d header(s)", substituted))
		}
		// The BACKSTOP. The gate above covers the whole-sandbox states; this
		// covers the per-request ones it cannot see, which are reachable with the
		// sandbox armed AND healthy — a rule carrying a placeholder for a host
		// that is not on that binding's allow-list, a rule putting it in a header
		// the binding never named, an occurrence past the per-request cap. Every
		// one of them left a literal pt_secret_… on the wire to the origin.
		//
		// `unresolved` is the pass's own count of tokens it declined, not a
		// re-scan of the finished header: a credential whose bytes spell a
		// placeholder must not be mistaken for one that was never substituted.
		// `cur == nil` with a placeholder in the rule is the same failure reached
		// by a different route — nothing armed to resolve it — and the gate above
		// catches all but the sliver where a lease exists whose bindings all fail
		// validation. See the note above substituteRequest in egresssecrets.go.
		if unresolved > 0 || (headerCarries && cur == nil) {
			secretLog("refusing %s %s: %d placeholder(s) in the transform rule could not be resolved",
				ent.sandboxID, host, unresolved)
			proxyLog(ent, "secret-unsubstituted", host, dst, proxyLogRequest(req))
			writeProxyError(bw, http.StatusServiceUnavailable,
				fmt.Sprintf("egress to %q is temporarily unavailable for this sandbox", host))
			if !drainAndContinue(req) {
				return
			}
			continue
		}

		if wantsWebsocket {
			// A credential destination never switches protocols (nothing after a
			// 101 can be scrubbed), so the handshake cannot succeed. Say so here
			// instead of sending the origin a bare GET: its 404 or 405 reads as a
			// fault worth retrying, and 426 reads as "use plain HTTP". Codex
			// falls back at once on 426 and retries about 6 s on a 405.
			// For a ChatGPT login only: with any other secret a handshake goes on as
			// the bare GET it always was, and the guest sees the origin's answer.
			proxyLog(ent, "websocket-refused", host, dst, "")
			writeProxyError(bw, http.StatusUpgradeRequired,
				fmt.Sprintf("websocket to %q is not available: this sandbox's policy sends a secret to this host, use HTTPS requests", host))
			if !drainAndContinue(req) {
				return
			}
			continue
		}

		dialVerdict := verdict
		if forcedByName {
			dialVerdict = egresspolicy.VerdictAllowByDomain
		}
		// ── what the guest is told about an upstream failure ────────────────
		//
		// The SHAPE, and nothing else. Every error below is built partly out of
		// bytes somebody other than this proxy chose — a resolver's answer, an
		// origin's certificate, an origin's status line — and relaying one into
		// the 502 body hands an armed sandbox's guest a reflector: an origin
		// that echoes the credential it was just sent into any field these
		// errors quote gets it back through a body that is written INSTEAD OF
		// the response, and so never passes the scrubber. The host log keeps
		// the detail, run through the armed set first for the same reason.
		key := fmt.Sprintf("%d|%s|%s", dialVerdict, host, reqDst)
		// connect makes `up` the connection for key, and returns the status and
		// text to refuse the guest with when it cannot (0 when it did).
		connect := func() (int, string) {
			if upKey == key {
				return 0, ""
			}
			closeUp()
			nc, err := dialForEntry(ent, dialVerdict, host, reqDst, port)
			if err != nil {
				detail, _, _ := sticky.scrubString(err.Error())
				if errors.Is(err, errEgressPolicyBlocked) {
					proxyLog(ent, "deny-resolved", label, dst, detail)
					return http.StatusForbidden,
						fmt.Sprintf("egress to %q is blocked by this sandbox's network policy", label)
				}
				proxyLog(ent, "dial-fail", label, reqDst, detail)
				return http.StatusBadGateway, "upstream connect failed"
			}
			dl := &deadlineConn{Conn: nc, idle: upstreamIdleTimeout}
			nc = dl
			if port == 443 {
				tc, err := reoriginateTLSFn(nc, host)
				if err != nil {
					nc.Close()
					// x509 error text quotes the names in the certificate the
					// ORIGIN served, which is the origin's choice of bytes.
					detail, _, _ := sticky.scrubString(err.Error())
					proxyLog(ent, "upstream-tls-fail", host, dst, detail)
					return http.StatusBadGateway, "upstream TLS failed"
				}
				nc = tc
			}
			hc := newHeadCapReader(nc)
			up, upDL, upBr, upHead, upKey = nc, dl, bufio.NewReader(hc), hc, key
			return 0, ""
		}
		if code, msg := connect(); code != 0 {
			writeProxyError(bw, code, msg)
			return
		}
		// Re-armed for every exchange, on a fresh connection and a reused one
		// alike: the ceiling is per request/response, not per connection, so a
		// kept-alive upstream does not accumulate one request's spent budget.
		if upDL != nil {
			upDL.renew(exchangeTimeout)
		}

		// Hop-by-hop headers are ours to manage, not the guest's to forward.
		req.Header.Del("Proxy-Connection")
		req.RequestURI = ""
		if wantsContinue && req.ProtoAtLeast(1, 1) {
			// sanitizeArmedRequest removed the guest's Expect, because a 1xx on
			// an armed connection is a hard failure. RFC 9110 §10.1.1 lets a
			// proxy generate the 100 itself in exactly that case; without it a
			// guest that sent Expect: 100-continue would stall on its own
			// timeout before sending a body we are perfectly willing to relay.
			if _, err := bw.WriteString("HTTP/1.1 100 Continue\r\n\r\n"); err != nil {
				closeUp()
				return
			}
			if err := bw.Flush(); err != nil {
				closeUp()
				return
			}
		}
		spent, canSwitch := cur.failoverKey(req)
		if canSwitch {
			replay = keepForReplay(ent.sandboxID, req)
		}
		if err := req.Write(up); err != nil {
			closeUp()
			// Say so. A silent return here looks exactly like a hung origin from
			// inside the guest — TLS completes, the request goes out, the
			// connection closes with no bytes (curl 52) — and nothing on the
			// host explains it. The error is scrubbed for the same reason the
			// response-read failure below is: it can quote bytes we just put a
			// credential into.
			detail, _, _ := sticky.scrubString(err.Error())
			proxyLog(ent, "upstream-write-fail", host, dst, detail)
			return
		}
		upHead.arm(maxProxyResponseHead)
		resp, err := readFinalResponse(bw, upBr, req, hygiene)
		upHead.disarm()
		if err != nil {
			closeUp()
			// Fixed text, for the reason above the dial: http.ReadResponse
			// quotes the origin's own bytes into its error — a status line, a
			// Content-Length, a Transfer-Encoding token — and an origin that
			// puts the credential in one of those fields would otherwise have
			// it copied verbatim into a body the scrubber never sees.
			//
			// If the failure was writing to the GUEST, this 502 goes nowhere —
			// bw's error is sticky and the flush is a no-op. Harmless, and worth
			// not branching for.
			detail, _, _ := sticky.scrubString(err.Error())
			proxyLog(ent, "upstream-read-fail", host, dst, detail)
			msg := "upstream response was unreadable"
			if safe := guestSafeText(err); safe != "" {
				msg = safe
			}
			writeProxyError(bw, http.StatusBadGateway, msg)
			return
		}
		if canSwitch {
			// The key's account is out: the same request again, with the next key.
			resp = failOver(ent, host, resp, spent, func(tried map[string]bool) (*http.Response, spentKey, error) {
				// The lease is read again, as for any request: a key revoked
				// since the first attempt must not be spent by the second.
				if blocked, why := secretsBlocked(ent.sandboxID, true); blocked {
					return nil, spentKey{}, noReplay(why)
				}
				next := armedFor(ent.sandboxID)
				if next == nil {
					return nil, spentKey{}, noReplay("nothing is armed any more")
				}
				next.tried = tried
				req.Header = bareHeader.Clone()
				req.Header.Del("Proxy-Connection")
				if _, unresolved := next.substituteRequest(req, headers, host, port, pinnedHost); unresolved > 0 {
					return nil, spentKey{}, noReplay("another credential on the request is no longer armed")
				}
				_, extra := next.substituteGuestRequest(req, substitute, headers, host, port, pinnedHost)
				key, ok := next.failoverKey(req)
				if !ok {
					return nil, spentKey{}, noReplay("no other key is available")
				}
				if !replay.rewind(req) {
					return nil, spentKey{}, noReplay("the request body was too large to keep; the next request uses the next key")
				}
				sticky = next.withExtra(basicScrub).keepScrubbing(sticky)
				noteBasic(extra)
				// Always a new connection: the old one may be closing, and its
				// answer is already in memory.
				closeUp()
				if code, msg := connect(); code != 0 {
					return nil, spentKey{}, errors.New(msg)
				}
				upDL.renew(exchangeTimeout)
				if err := req.Write(up); err != nil {
					closeUp()
					return nil, spentKey{}, err
				}
				upHead.arm(maxProxyResponseHead)
				r, err := readFinalResponse(bw, upBr, req, hygiene)
				upHead.disarm()
				if err != nil {
					closeUp()
					return nil, spentKey{}, err
				}
				return r, key, nil
			})
			replay.release()
			replay = nil
			req.Body = http.NoBody // sent; do not hold its copy while the answer streams
		}
		if hygiene {
			if gerr := armedResponseGuard(resp); gerr != nil {
				// The body may be arbitrarily large and we are refusing before
				// reading it, so this connection cannot be reused in either
				// direction: close upstream and let the deferred close take the
				// guest side. Continuing the loop over an undrained body is a
				// guaranteed desync.
				//
				// closeUp() runs FIRST, and the order is load-bearing.
				// resp.Body.Close() DRAINS the body to the end (net/http does
				// that so a connection can be reused), so on the one path where
				// the proxy has already decided the response is undeliverable,
				// closing the other way round let an origin claiming a 1 TiB
				// body make the host read a 1 TiB body. Closing the socket
				// first makes the drain fail immediately.
				closeUp()
				resp.Body.Close()
				proxyLog(ent, "armed-response-refused", host, dst, gerr.Error())
				msg := "this sandbox carries a platform-injected credential, so the response was refused"
				if safe := guestSafeText(gerr); safe != "" {
					msg += ": " + safe
				}
				writeProxyError(bw, http.StatusBadGateway, msg)
				return
			}
			// Guarded on `sticky`, unlike the checks above: scrubbing needs
			// values to scrub, and pre-arm there are none. The guard and the
			// request sanitiser are refusals and apply either way.
			if serr := scrubIfArmed(sticky, resp, req); serr != nil {
				// onEcho=block, caught in a header. Nothing has been written to
				// the guest yet, so this can still be a clean refusal. Same
				// close order, same reason.
				closeUp()
				resp.Body.Close()
				proxyLog(ent, "armed-response-blocked", host, dst, "")
				writeProxyError(bw, http.StatusBadGateway,
					"this sandbox carries a platform-injected credential and the response echoed it")
				return
			}
		}
		if err := resp.Write(bw); err != nil {
			resp.Body.Close()
			// The guest gets nothing and sees a bare close; without this line the
			// host says nothing either. Scrubbed: the error can quote response
			// bytes, and on an armed exchange those can carry the credential.
			detail, _, _ := sticky.scrubString(err.Error())
			proxyLog(ent, "guest-write-fail", host, dst, detail)
			return
		}
		if err := bw.Flush(); err != nil {
			resp.Body.Close()
			detail, _, _ := sticky.scrubString(err.Error())
			proxyLog(ent, "guest-flush-fail", host, dst, detail)
			return
		}
		resp.Body.Close()

		// A protocol switch (websocket) leaves HTTP framing behind entirely;
		// everything after it is an opaque byte stream in both directions.
		// Unreachable on a CREDENTIAL DESTINATION: armedResponseGuard refuses a
		// 101, and it is gated on the static policy property rather than on the
		// live lease, so the pre-arm window is covered too. Every other
		// destination still upgrades — including on a sandbox that holds a
		// credential for somewhere else, which is the point of deciding this per
		// destination — and is registered for teardown exactly as a spliced :443
		// connection is, so that a later apply which starts carrying a
		// placeholder takes this connection with it.
		if resp.StatusCode == http.StatusSwitchingProtocols {
			u := up
			id, ok := ent.live.add(func() { _ = client.Close(); _ = u.Close() }, spliceGen)
			if !ok {
				return
			}
			splice(client, u)
			ent.live.remove(id)
			return
		}
		if resp.Close || req.Close {
			return
		}
	}
}

// readFinalResponse reads the response to req, reading PAST any 1xx
// informational responses that precede the final one.
//
// ── Why this loop has to exist here ─────────────────────────────────────────
// http.ReadResponse returns whatever message is next on the wire, 1xx
// included: the loop that hides informational responses from ordinary Go
// clients lives in net/http.Transport, not in ReadResponse. Without this, a
// `100 Continue` (an origin answering a guest's Expect:) or a `103 Early
// Hints` (ordinary CDN traffic) would be handed back as THE response while
// the real one stayed queued on upBr — and every later response on this
// kept-alive connection would be off by one, answering request N with the
// response to request N-1. Both requests belong to the same guest, so today
// that is a correctness bug rather than a leak; it stops being only that the
// moment responses are handled differently from one another.
//
// ── Forwarded, not swallowed ────────────────────────────────────────────────
// Each 1xx is written through to the guest. Three reasons, in order of weight:
//
//  1. It is what the guest would see anyway. handleTLS splices a connection
//     with no transform rule, byte for byte, with nothing parsed — so the same
//     guest talking to the same origin gets the raw 1xx on that path. A guest
//     cannot tell which path it is on, so the two must not disagree.
//  2. 100-continue means something. A guest that sent Expect: 100-continue is
//     waiting for the 100 before it sends its body; swallowing it strands that
//     request until the client's own expect timeout fires.
//  3. RFC 9110 §15.2: a proxy MUST forward a 1xx unless it generated the
//     Expect itself. This proxy never adds one — it only relays the guest's.
//
// Two things are deliberately NOT relayed verbatim. The framing headers are
// stripped, because a 1xx carries no body and this loop consumes none, so
// passing on a Content-Length or Transfer-Encoding from one would hand the
// guest's parser exactly the desync this function exists to prevent. And
// nothing is forwarded to an HTTP/1.0 guest, which has no way to parse a
// non-final response (§15.2 again).
//
// 101 is NOT skipped: it is 1xx by number only. It is terminal, it hands the
// connection to another protocol, and pumpHTTP splices on it.
//
// ── armed ───────────────────────────────────────────────────────────────────
// On a connection to a CREDENTIAL DESTINATION the loop does not run at all: any
// 1xx is a hard failure. Relaying one is a correctness bug on an ordinary
// connection (both messages belong to the same guest) but there it is a leak —
// an off-by-one hands the response to a substituting request back as the answer
// to a non-substituting one, past the guard and past the scrubber. The guest
// cannot provoke it either way, because sanitizeArmedRequest strips the Expect
// that would draw a 100 out of an origin, and pumpHTTP answers the guest's
// 100-continue itself.
func readFinalResponse(bw *bufio.Writer, upBr *bufio.Reader, req *http.Request, armed bool) (*http.Response, error) {
	for n := 0; ; n++ {
		resp, err := http.ReadResponse(upBr, req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode/100 != 1 || resp.StatusCode == http.StatusSwitchingProtocols {
			return resp, nil
		}
		// A 1xx has no body; ReadResponse gives it http.NoBody regardless of
		// what the origin claimed, so upBr is already positioned at the start of
		// the next message.
		resp.Body.Close()
		if armed {
			return nil, safeErrf("upstream sent an informational (%d) response on a connection carrying an injected credential", resp.StatusCode)
		}
		if n >= maxInformationalResponses {
			return nil, safeErrf("upstream sent more than %d informational (1xx) responses", maxInformationalResponses)
		}
		if !req.ProtoAtLeast(1, 1) {
			continue
		}
		if err := writeInformational(bw, resp); err != nil {
			return nil, err
		}
	}
}

// writeInformational relays one 1xx to the guest.
//
// Written by hand rather than through resp.Write, which is built for final
// responses: on a request whose method was POST/PUT/PATCH it synthesises a
// `Content-Length: 0` onto the message, which is precisely the framing claim
// a 1xx must not carry. Flushed immediately — an early hint or a continue that
// arrives batched behind the final response is worth nothing.
func writeInformational(bw *bufio.Writer, resp *http.Response) error {
	status := resp.Status // ReadResponse keeps the code in it: "103 Early Hints"
	if strings.TrimSpace(status) == "" {
		status = strconv.Itoa(resp.StatusCode)
	}
	if !strings.Contains(status, " ") {
		// ReadResponse accepts a status line with no reason phrase; RFC 9112 §4
		// makes the phrase optional but not the space before it. Relaying what
		// arrived would hand a stricter guest a malformed status line.
		status += " "
	}
	if _, err := fmt.Fprintf(bw, "HTTP/1.1 %s\r\n", status); err != nil {
		return err
	}
	h := resp.Header.Clone()
	if h == nil {
		h = http.Header{}
	}
	h.Del("Content-Length")
	h.Del("Transfer-Encoding")
	// Hop-by-hop, and it is this proxy — not the origin — that owns the guest
	// socket's lifetime.
	h.Del("Connection")
	// Header.Write collapses CR/LF in values, so a hostile origin cannot inject
	// a second message into the guest's stream through an early hint.
	if err := h.Write(bw); err != nil {
		return err
	}
	if _, err := bw.WriteString("\r\n"); err != nil {
		return err
	}
	return bw.Flush()
}

// drainAndContinue consumes a rejected request's body so the next request on
// the connection starts at a message boundary. A body we cannot bound is not
// worth draining — close instead.
func drainAndContinue(req *http.Request) bool {
	if req.Body == nil {
		return true
	}
	defer req.Body.Close()
	if req.ContentLength < 0 || req.ContentLength > 1<<20 {
		return false
	}
	_, err := io.Copy(io.Discard, io.LimitReader(req.Body, 1<<20))
	return err == nil
}

// ── which failures may be described to the guest ────────────────────────────
//
// A refusal the guest cannot attribute is a bad refusal: "the platform blocked
// this" and "the origin returned 403" are different facts, and a tenant
// debugging its own sandbox needs to tell them apart. So the proxy explains
// itself — and that is exactly how origin-chosen bytes got a free ride out.
//
// Both 502 bodies on the response path were built as prefix + err.Error(), and
// both are written INSTEAD OF the response, so neither passes through
// scrubResponse (which only ever sees a response the proxy decided to
// deliver). http.ReadResponse quotes the origin's status line, Content-Length
// and Transfer-Encoding into its error verbatim; armedResponseGuard quoted the
// origin's Content-Encoding token. An origin that reflects a request header
// back in any of those fields — which is all it takes — got the injected
// credential returned to the guest through a 502 body.
//
// guestSafeError is the distinction made checkable. It marks an error whose
// text THIS PROXY authored out of shape alone: a status class, a count, a
// protocol condition. Only those are relayed; anything else is logged here and
// answered with a fixed string. It is a type rather than a convention because
// at the call site the difference is invisible — the err from http.ReadResponse
// and the err from the loop above it have the same static type, and one of them
// is the origin's bytes.
type guestSafeError struct{ msg string }

func (e guestSafeError) Error() string { return e.msg }

// safeErrf builds an error the guest may be shown. Every call site owes the
// same check: nothing in `format` OR in `args` may come from the origin, the
// resolver, or a certificate. Counts, status codes and fixed prose only.
func safeErrf(format string, args ...any) error {
	return guestSafeError{msg: fmt.Sprintf(format, args...)}
}

// guestSafeText returns the relayable text of err, or "" when err is anything
// this proxy did not author. Fail-closed by construction: an error that grows
// an origin-derived detail later stops being a guestSafeError and silently
// degrades to the fixed string rather than silently starting to leak.
func guestSafeText(err error) string {
	var g guestSafeError
	if errors.As(err, &g) {
		return g.msg
	}
	return ""
}

func writeProxyError(bw *bufio.Writer, code int, msg string) {
	body := msg + "\n"
	fmt.Fprintf(bw, "HTTP/1.1 %d %s\r\n", code, http.StatusText(code))
	fmt.Fprintf(bw, "Content-Type: text/plain; charset=utf-8\r\n")
	fmt.Fprintf(bw, "Content-Length: %d\r\n", len(body))
	// A machine-readable marker so a caller can tell "the platform blocked this"
	// apart from "the origin returned 403".
	fmt.Fprintf(bw, "X-Platinum-Egress: blocked\r\n")
	fmt.Fprintf(bw, "Connection: keep-alive\r\n\r\n")
	bw.WriteString(body)
	bw.Flush()
}

// ── dialing ─────────────────────────────────────────────────────────────────

// dialUpstreamFn and reoriginateTLSFn exist so pumpHTTP's tests can run
// entirely off-network: they substitute a fake upstream and a TLS config that
// trusts a test certificate, without either seam being reachable from the
// production configuration below (both vars default to the real functions
// and nothing outside a _test.go file ever reassigns them).
var (
	dialUpstreamFn      = dialUpstream
	reoriginateTLSFn    = reoriginateTLS
	lookupUpstreamIPsFn = lookupUpstreamIPs
)

var errEgressPolicyBlocked = errors.New("egress blocked by sandbox policy")

// decideConn applies the policy to one proxied destination, a :443 connection
// (handleTLS) or one request on a parsed connection (pumpHTTP), and returns the
// verdict with the address a CIDR verdict dials.
//
// Policy.Decide judges the address the guest dialed. A refused NAMED
// destination gets one more chance when the policy lists an address allow: the
// name is resolved here, and when an answer falls inside an allow, the
// connection is dialed at that literal address instead. Policy.AllowedAddress
// has the failure this ends (dns.google under allow ["8.8.8.8"] refused
// whenever the guest's resolver put 8.8.4.4 first) and why it widens nothing.
//
// The lookup uses the same seam and FilterDialable as every other proxy dial,
// and the dial still passes controlDialable on the real sockaddr. It runs only
// when Policy.ResolvesRefusedNames: there is an address allow to match, and
// the guest already has DNS of its own, so the host's lookup is no new channel.
func decideConn(ent *proxyEntry, host string, dst netip.AddrPort) (egresspolicy.Verdict, netip.AddrPort) {
	p := ent.policy
	v := p.Decide(host, dst.Addr())
	if v != egresspolicy.VerdictDeny || host == "" || !p.ResolvesRefusedNames() {
		return v, dst
	}
	ips, err := lookupUpstreamIPsFn(host)
	if err != nil {
		return v, dst
	}
	a, ok := p.AllowedAddress(egresspolicy.FilterDialable(ips))
	if !ok {
		return v, dst
	}
	to := netip.AddrPortFrom(a, dst.Port())
	proxyLog(ent, "allow-resolved-address", host, dst, "dialing "+to.String())
	return egresspolicy.VerdictAllowByCIDR, to
}

// lookupUpstreamIPs resolves through the cache the host resolver answers
// guests from (egressdns.go), so a name's answer and its dial agree.
func lookupUpstreamIPs(host string) ([]netip.Addr, error) {
	return cachedLookup(egresspolicy.NormalizeHost(host), func(h string) ([]netip.Addr, error) {
		ctx, cancel := context.WithTimeout(context.Background(), dialTimeout)
		defer cancel()
		return net.DefaultResolver.LookupNetIP(ctx, "ip4", h)
	})
}

// dialUpstreamForPolicy closes the second half of explicit-deny precedence for
// proxied names. Policy.Decide checks the guest's original destination, but a
// VerdictAllowByDomain deliberately ignores that address and resolves the name
// itself. Without checking the resolved address too, a guest could dial an
// allowed decoy IP, claim an allowed SNI, and make the host connect to an IP the
// tenant explicitly denied.
//
// Policies with no explicit deny retain the ordinary dial path (and its single
// resolution). When an explicit deny exists, resolve exactly once here, filter
// the results through both the always-on confused-deputy guard and the tenant
// policy, then hand the selected literal address to dialUpstreamFn. The real
// dialer's Control hook still rechecks the always-on guard immediately before
// connect(2), while using a literal address removes a DNS-rebinding window.
func dialUpstreamForPolicy(p *egresspolicy.Policy, v egresspolicy.Verdict, host string, dst netip.AddrPort, port int) (net.Conn, error) {
	if v != egresspolicy.VerdictAllowByDomain || host == "" || p == nil || !p.HasExplicitDeny() {
		return dialUpstreamFn(v, host, dst, port)
	}
	ips, err := lookupUpstreamIPsFn(host)
	if err != nil {
		return nil, fmt.Errorf("resolve %s: %w", host, err)
	}
	ips = egresspolicy.FilterDialable(ips)
	var lastErr error
	for _, ip := range ips {
		if !p.DomainAddressOK(ip) || (!p.DefaultDeny() && !egresspolicy.IsPublicAddr(ip)) {
			continue
		}
		candidate := netip.AddrPortFrom(ip, uint16(port))
		c, err := dialUpstreamFn(egresspolicy.VerdictAllowByCIDR, "", candidate, port)
		if err == nil {
			return c, nil
		}
		lastErr = err
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, fmt.Errorf("%w: %s resolves only to denied addresses", errEgressPolicyBlocked, host)
}

// dialUpstream connects to the real destination.
//
// VerdictAllowByDomain re-resolves the hostname and dials THAT, deliberately
// ignoring the address the guest chose: the allow was granted to a name, so the
// name is what must be contacted. VerdictAllowByCIDR was granted to an address,
// so the original destination is used as-is.
func dialUpstream(v egresspolicy.Verdict, host string, dst netip.AddrPort, port int) (net.Conn, error) {
	d := &net.Dialer{
		Timeout: dialTimeout,
		// Last line of defence, evaluated on the real sockaddr after resolution
		// and immediately before connect(2). This is what makes a DNS record
		// that flips to 127.0.0.1 between our check and the kernel's connect
		// a failure rather than a host-loopback connection.
		Control: controlDialable,
	}
	if v == egresspolicy.VerdictAllowByDomain && host != "" {
		ips, err := lookupUpstreamIPs(host)
		if err != nil {
			return nil, fmt.Errorf("resolve %s: %w", host, err)
		}
		// A domain verdict exists only under default-deny (Parse refuses
		// domains without it), where the guest reaches no private address it
		// was not explicitly allowed. An allow-listed name whose DNS points at
		// private, CGNAT, loopback or link-local space is a rebinding attempt:
		// only public answers are dialed, the same ones the host resolver gives
		// the guest (Policy.DomainAddressOK). A private address the tenant
		// allowed by CIDR is reached by that address, which Decide admits.
		ips = egresspolicy.FilterDialable(ips)
		pub := ips[:0:0]
		for _, ip := range ips {
			if egresspolicy.IsPublicAddr(ip) {
				pub = append(pub, ip)
			}
		}
		ips = pub
		if len(ips) == 0 {
			return nil, fmt.Errorf("%s resolves only to addresses a sandbox may not reach", host)
		}
		var lastErr error
		for _, ip := range ips {
			c, err := d.Dial("tcp4", netip.AddrPortFrom(ip, uint16(port)).String())
			if err == nil {
				return c, nil
			}
			lastErr = err
		}
		return nil, lastErr
	}
	if err := egresspolicy.CheckDialable(dst.Addr()); err != nil {
		return nil, err
	}
	return d.Dial("tcp4", dst.String())
}

// reoriginateTLS wraps an already-dialed upstream connection in a fresh TLS
// client handshake toward host. Used for :443 once a transform has terminated
// the guest's own TLS: the origin's certificate is verified against the
// host's system roots, because terminating the guest's TLS must not become an
// excuse to stop checking the far end.
func reoriginateTLS(nc net.Conn, host string) (net.Conn, error) {
	tc := tls.Client(nc, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
	if err := tc.Handshake(); err != nil {
		return nil, err
	}
	return tc, nil
}

// deadlineConn re-arms the socket deadline before every read and write, so a
// connection is bounded by an idle timeout and an absolute per-exchange ceiling
// without any caller having to remember to set one.
//
// A wrapper rather than a SetDeadline at each call site because most of the
// call sites are not ours: the response head, every read of the body as it
// streams through the scrubber, and the drain net/http performs inside
// resp.Body.Close() all read this connection from inside net/http, long after
// the function that dialed it has moved on.
type deadlineConn struct {
	net.Conn
	idle time.Duration
	// hardStop is written only by renew, between exchanges, on the same
	// goroutine that drives them; the splice goroutines that read it afterwards
	// are started after the last write.
	hardStop time.Time
}

func (c *deadlineConn) renew(d time.Duration) { c.hardStop = time.Now().Add(d) }

func (c *deadlineConn) deadline() time.Time {
	t := time.Now().Add(c.idle)
	if !c.hardStop.IsZero() && c.hardStop.Before(t) {
		return c.hardStop
	}
	return t
}

func (c *deadlineConn) Read(p []byte) (int, error) {
	_ = c.Conn.SetReadDeadline(c.deadline())
	return c.Conn.Read(p)
}

func (c *deadlineConn) Write(p []byte) (int, error) {
	_ = c.Conn.SetWriteDeadline(c.deadline())
	return c.Conn.Write(p)
}

// CloseWrite keeps the half-close splice performs reachable through the
// wrapper. Without it the type assertion there misses and the peer waits out a
// timeout instead of seeing EOF.
func (c *deadlineConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return c.Conn.Close()
}

// splice copies in both directions until either side is done, until neither
// side has moved a byte for spliceIdleTimeout, or until spliceMaxLifetime has
// elapsed.
//
// The bounds are the whole reason this is not a bare io.Copy pair. A spliced
// connection is opaque — nothing is parsed, so there is no message boundary at
// which anything about it can be re-decided — and without a deadline it lives
// as long as the process does. handleTLS refusing to splice a CREDENTIAL
// DESTINATION is what makes that safe rather than merely bounded, and the
// liveSplices entry is what lets a policy change reach one; these bounds are
// what keep an ordinary domain-filtered connection from being a free, permanent
// host resource for a guest that opens thousands.
func splice(a, b net.Conn) {
	spliceWithin(a, b, spliceIdleTimeout, time.Now().Add(spliceMaxLifetime))
}

// spliceWithin is splice with its bounds passed in, so a test can observe them
// inside its own deadline.
//
// io.Copy is kept in the loop deliberately: on two TCP connections it reaches
// the kernel's splice(2), and a hand-rolled read/write loop would give that up
// on exactly the path where throughput is the point. The cost is that progress
// is only observable when io.Copy RETURNS, so the read deadline is re-armed
// each time it comes back having moved bytes, and an idle connection is
// detected somewhere between one and two idle windows after its last byte.
//
// Only the READ deadline moves. The write deadline is set once, to the hard
// stop: re-arming it would mean retrying io.Copy after a write that may have
// partially completed, which loses bytes out of the middle of a stream that
// nothing here can re-frame.
func spliceWithin(a, b net.Conn, idle time.Duration, hardStop time.Time) {
	var wg sync.WaitGroup
	wg.Add(2)
	cp := func(dst, src net.Conn) {
		defer wg.Done()
		_ = dst.SetWriteDeadline(hardStop)
		for {
			d := time.Now().Add(idle)
			if d.After(hardStop) {
				d = hardStop
			}
			_ = src.SetReadDeadline(d)
			n, err := io.Copy(dst, src)
			if err == nil {
				break // clean EOF from src
			}
			var ne net.Error
			if n == 0 || !errors.As(err, &ne) || !ne.Timeout() || !time.Now().Before(hardStop) {
				break
			}
			// Bytes moved before the deadline fired, so this direction is alive
			// and the deadline was a checkpoint rather than a verdict.
		}
		// Half-close so the peer sees EOF instead of waiting out a timeout.
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		} else {
			dst.Close()
		}
	}
	go cp(a, b)
	go cp(b, a)
	wg.Wait()
}

// ── logging ─────────────────────────────────────────────────────────────────

// proxyVerbose gates the per-connection allow log. Denials, dial failures and
// mismatches always log: they are the ones an operator needs to see, and they
// are rare by construction.
var proxyVerbose = strings.EqualFold(strings.TrimSpace(os.Getenv("PT_EGRESS_PROXY_LOG")), "all")

// closeSplicesFor drops every connection this sandbox currently holds open
// through splice(), returning how many. Used by the arming path: a connection
// admitted before the sandbox had a credential was never HTTP-parsed, so it can
// neither be scrubbed nor upgraded in place — the only way to bring it under
// the armed rules is to end it.
//
// Under per-destination termination this is a blunter instrument than it was:
// an armed sandbox holds ordinary splices to every host that is NOT a
// credential destination, and this ends those too. It is kept blunt because a
// splice carries no record of the destination it was opened for, and because
// arming is rare. The invariant it backstops is narrow — a destination cannot
// become a credential destination without the POLICY saying so first
// (secretsPolicySupportsArming), and a policy change already sweeps through
// proxyRegister — so this is defence in depth rather than the primary control.
func closeSplicesFor(sandboxID string) int {
	proxyReg.RLock()
	var ent *proxyEntry
	for _, e := range proxyReg.byIP {
		if e.sandboxID == sandboxID {
			ent = e
			break
		}
	}
	if ent == nil {
		proxyReg.RUnlock()
		return 0
	}
	// Keep registration excluded until the new generation is published. Dials
	// that captured the old generation fail add(); new dials load this value and
	// are admitted under the unchanged policy after the lease is armed.
	n := ent.live.closeAll()
	ent.spliceGen.Store(ent.live.gen0())
	proxyReg.RUnlock()
	return n
}

// scrubIfArmed applies response scrubbing when a lease is actually armed. Its
// caller has already established that this is a credential destination; a
// sandbox whose policy carries a placeholder but whose lease has not arrived
// still gets every REFUSAL there (Upgrade stripped, 1xx/101/206/304 and
// non-identity encodings refused) — there is simply no credential in memory to
// scrub for yet, and calling through a nil armed set would panic.
func scrubIfArmed(a *armedSet, resp *http.Response, req *http.Request) error {
	if a == nil {
		return nil
	}
	return a.scrubResponse(resp, req)
}

func proxyLog(ent *proxyEntry, event, host string, dst netip.AddrPort, detail string) {
	// A refusal by name is a blocked-log entry, recorded before the line
	// itself is rate-limited: the log aggregates, it cannot flood.
	switch event {
	case "deny", "deny-resolved", "connect-refused", "host-sni-mismatch":
		dest := egresspolicy.NormalizeHost(host)
		if h, _, err := net.SplitHostPort(dest); err == nil {
			dest = h // a CONNECT names host:port
		}
		if dest == "" {
			dest = dst.Addr().String()
		}
		recordBlocked(ent.sandboxID, dest, int(dst.Port()), "tcp", egresspolicy.ViaProxy)
	}
	suppressed := 0
	switch event {
	case "splice", "transform", "secret-substituted", "allow-resolved-address":
		if !proxyVerbose {
			return
		}
	case "deny", "deny-resolved", "dial-fail",
		"transform-refused-plaintext", "secret-unavailable", "secret-unsubstituted",
		"secret-placeholder-unresolved":
		// The guest chooses how often these happen: a denied or refused request
		// keeps its connection alive for the next one, and a dial to a dead
		// address fails as fast as it can be retried.
		var ok bool
		if ok, suppressed = proxyNoisyLogAdmit(ent.sandboxID); !ok {
			return
		}
	}
	// detail is a SHAPE — a count, a reason, a host — never anything derived
	// from a credential. armedResponseGuard and the secret code paths are
	// written to that rule; see egresssecrets.go.
	if detail != "" {
		detail = " " + proxyLogClip(detail, proxyLogDetailMax)
	}
	if suppressed > 0 {
		detail += fmt.Sprintf(" (%d deny/dial-fail lines suppressed before this one)", suppressed)
	}
	log.Printf("[egress-proxy] %s %s host=%q dst=%s%s", ent.sandboxID, event, proxyLogClip(host, proxyLogFieldMax), dst, detail)
}

// proxyLogFieldMax bounds the host and the path a log line quotes, and
// proxyLogDetailMax the whole detail (an error can quote the host again). Both
// are the guest's to choose, up to the 64 KiB request head.
const (
	proxyLogFieldMax  = 256
	proxyLogDetailMax = 1024
)

func proxyLogClip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return fmt.Sprintf("%s...(+%d bytes)", s[:n], len(s)-n)
}

// proxyLogRequest is a request's method and path as a log line quotes them.
func proxyLogRequest(req *http.Request) string {
	return proxyLogClip(req.Method, proxyLogFieldMax) + " " + proxyLogClip(req.URL.Path, proxyLogFieldMax)
}

// proxyNoisyLogBurst and proxyNoisyLogEvery are each sandbox's token bucket for
// the deny and dial-fail lines (proxyConnLogEvery's job, for the lines a guest
// can repeat at will): a burst of proxyNoisyLogBurst, then one line per
// proxyNoisyLogEvery. The first line after a dry spell says how many it
// dropped.
const (
	proxyNoisyLogBurst = 20
	proxyNoisyLogEvery = time.Second
)

type proxyLogBucket struct {
	tokens     float64
	at         time.Time
	suppressed int
}

// proxyNoisyLog is keyed by sandbox, like proxyConns, so a policy re-apply does
// not refill it; proxyUnregister drops the sandbox's bucket.
var proxyNoisyLog = struct {
	sync.Mutex
	b map[string]*proxyLogBucket
}{b: map[string]*proxyLogBucket{}}

// proxyLogNow is time.Now; a test moves it.
var proxyLogNow = time.Now

// proxyNoisyLogAdmit takes one token from sandboxID's bucket. ok false means
// the line is dropped (and counted); a line that is admitted after drops gets
// their count.
func proxyNoisyLogAdmit(sandboxID string) (ok bool, suppressed int) {
	now := proxyLogNow()
	proxyNoisyLog.Lock()
	defer proxyNoisyLog.Unlock()
	b := proxyNoisyLog.b[sandboxID]
	if b == nil {
		b = &proxyLogBucket{tokens: proxyNoisyLogBurst, at: now}
		proxyNoisyLog.b[sandboxID] = b
	}
	if el := now.Sub(b.at); el > 0 {
		// Not the builtin min: a test file in this package defines its own.
		if b.tokens += float64(el) / float64(proxyNoisyLogEvery); b.tokens > proxyNoisyLogBurst {
			b.tokens = proxyNoisyLogBurst
		}
	}
	b.at = now
	if b.tokens < 1 {
		b.suppressed++
		return false, 0
	}
	b.tokens--
	suppressed, b.suppressed = b.suppressed, 0
	return true, suppressed
}

// proxyNoisyLogForget drops sandboxID's bucket, saying what it still held.
func proxyNoisyLogForget(sandboxID string) {
	proxyNoisyLog.Lock()
	b := proxyNoisyLog.b[sandboxID]
	delete(proxyNoisyLog.b, sandboxID)
	proxyNoisyLog.Unlock()
	if b != nil && b.suppressed > 0 {
		log.Printf("[egress-proxy] %s %d deny/dial-fail lines suppressed before the proxy entry was removed", sandboxID, b.suppressed)
	}
}
