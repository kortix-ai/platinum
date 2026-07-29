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
}

func proxyRegister(ip, tap, sandboxID string, p *egresspolicy.Policy, ca *sandboxCA) {
	proxyReg.Lock()
	defer proxyReg.Unlock()
	proxyReg.byIP[ip] = &proxyEntry{sandboxID: sandboxID, tap: tap, policy: p, ca: ca}
	proxyReg.byTap[tap] = ip
}

func proxyUnregister(ip string) {
	proxyReg.Lock()
	defer proxyReg.Unlock()
	if e := proxyReg.byIP[ip]; e != nil {
		delete(proxyReg.byTap, e.tap)
	}
	delete(proxyReg.byIP, ip)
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

	verdict := ent.policy.Decide(sni, dst.Addr())
	if verdict == egresspolicy.VerdictDeny {
		proxyLog(ent, "deny", sni, dst, "")
		return
	}

	headers := map[string]string(nil)
	if sni != "" {
		headers = ent.policy.RuleFor(sni)
	}

	// No transform for this host → splice. The bytes we already read are
	// replayed first; nothing is decrypted, and the guest's TLS session is with
	// the real origin, verified by the guest's own trust store.
	if len(headers) == 0 || ent.ca == nil {
		up, err := dialUpstream(verdict, sni, dst, 443)
		if err != nil {
			proxyLog(ent, "dial-fail", sni, dst, err.Error())
			return
		}
		defer up.Close()
		if _, err := up.Write(hello); err != nil {
			return
		}
		proxyLog(ent, "splice", sni, dst, "")
		splice(c, up)
		return
	}

	// Transform on HTTPS: the only path that terminates TLS.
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

	proxyLog(ent, "transform", sni, dst, fmt.Sprintf("%d header(s)", len(headers)))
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

	br := bufio.NewReader(client)
	bw := bufio.NewWriter(client)

	var (
		up    net.Conn
		upBr  *bufio.Reader
		upKey string
	)
	closeUp := func() {
		if up != nil {
			up.Close()
			up, upBr, upKey = nil, nil, ""
		}
	}
	defer closeUp()

	for {
		_ = client.SetReadDeadline(time.Now().Add(idleTimeout))
		req, err := http.ReadRequest(br)
		if err != nil {
			return // EOF, idle timeout, or a malformed request head
		}
		_ = client.SetReadDeadline(time.Time{})

		host := egresspolicy.RequestHost(req)
		if host == "" {
			writeProxyError(bw, http.StatusBadRequest, "missing Host header")
			return
		}
		if pinnedHost != "" && host != pinnedHost {
			// TLS said one host, HTTP says another. Refuse: the certificate and
			// the allow decision were both for the SNI.
			proxyLog(ent, "host-sni-mismatch", host, dst, "sni="+pinnedHost)
			writeProxyError(bw, http.StatusMisdirectedRequest,
				fmt.Sprintf("Host %q does not match the TLS server name %q", host, pinnedHost))
			return
		}

		verdict := sniVerdict
		if pinnedHost == "" {
			verdict = ent.policy.Decide(host, dst.Addr())
		}
		if verdict == egresspolicy.VerdictDeny {
			proxyLog(ent, "deny", host, dst, req.Method+" "+req.URL.Path)
			writeProxyError(bw, http.StatusForbidden,
				fmt.Sprintf("egress to %q is blocked by this sandbox's network policy", host))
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
		egresspolicy.ApplyTransform(req.Header, headers)

		key := fmt.Sprintf("%d|%s|%s", verdict, host, dst)
		if upKey != key {
			closeUp()
			nc, err := dialUpstream(verdict, host, dst, port)
			if err != nil {
				proxyLog(ent, "dial-fail", host, dst, err.Error())
				writeProxyError(bw, http.StatusBadGateway, "upstream connect failed: "+err.Error())
				return
			}
			if port == 443 {
				// Re-originate TLS. The origin's certificate is verified against
				// the host's system roots — terminating the guest's TLS must not
				// become an excuse to stop checking the far end.
				tc := tls.Client(nc, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
				if err := tc.Handshake(); err != nil {
					nc.Close()
					proxyLog(ent, "upstream-tls-fail", host, dst, err.Error())
					writeProxyError(bw, http.StatusBadGateway, "upstream TLS failed: "+err.Error())
					return
				}
				nc = tc
			}
			up, upBr, upKey = nc, bufio.NewReader(nc), key
		}

		// Hop-by-hop headers are ours to manage, not the guest's to forward.
		req.Header.Del("Proxy-Connection")
		req.RequestURI = ""
		if err := req.Write(up); err != nil {
			closeUp()
			return
		}
		resp, err := http.ReadResponse(upBr, req)
		if err != nil {
			closeUp()
			writeProxyError(bw, http.StatusBadGateway, "upstream read failed: "+err.Error())
			return
		}
		if err := resp.Write(bw); err != nil {
			resp.Body.Close()
			return
		}
		if err := bw.Flush(); err != nil {
			resp.Body.Close()
			return
		}
		resp.Body.Close()

		// A protocol switch (websocket) leaves HTTP framing behind entirely;
		// everything after it is an opaque byte stream in both directions.
		if resp.StatusCode == http.StatusSwitchingProtocols {
			splice(client, up)
			return
		}
		if resp.Close || req.Close {
			return
		}
	}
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
		ctx, cancel := context.WithTimeout(context.Background(), dialTimeout)
		defer cancel()
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip4", host)
		if err != nil {
			return nil, fmt.Errorf("resolve %s: %w", host, err)
		}
		ips = egresspolicy.FilterDialable(ips)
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

// splice copies in both directions until either side is done.
func splice(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	cp := func(dst, src net.Conn) {
		defer wg.Done()
		_, _ = io.Copy(dst, src)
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

func proxyLog(ent *proxyEntry, event, host string, dst netip.AddrPort, detail string) {
	switch event {
	case "splice", "transform":
		if !proxyVerbose {
			return
		}
	}
	if detail != "" {
		detail = " " + detail
	}
	log.Printf("[egress-proxy] %s %s host=%q dst=%s%s", ent.sandboxID, event, host, dst, detail)
}
