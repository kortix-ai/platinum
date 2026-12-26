package main

// The host resolver for default-deny sandboxes.
//
// A default-deny policy grants names only through its domain allow-list. Its
// DNS used to be an open :53 to 1.1.1.1 and 8.8.8.8 with no name filtering, so
// any name resolved and a TXT query to <data>.attacker.example carried data out
// (DNS tunnelling). Now every :53 packet such a sandbox sends, to any address,
// is redirected here (egresspolicy.DNSRedirectRules), and this resolver:
//
//   - answers an A query for a name the allow-list admits (exact, or "*.x" for
//     the names under x) with the addresses the host resolves it to, keeping
//     only those Policy.DomainAddressOK admits (public, or inside an explicit
//     address allow): no rebinding to private, loopback or link-local space;
//   - answers any other query type for an admitted name with no records (the
//     sandbox's IPv6 is refused under such a policy, and TXT, MX or SRV data
//     is not needed to connect);
//   - REFUSES every other name, and records it in the blocked log.
//
// Answers come from the same cached lookup the egress proxy dials with
// (lookupUpstreamIPs), with a TTL no longer than that cache's, so the address
// the guest is given and the address the proxy connects to agree.
//
// A policy with only address allows admits no name: everything is REFUSED and
// the guest reaches its allowed addresses by IP. A policy that is not
// default-deny restricts no name, so its DNS is not redirected.

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"strconv"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"golang.org/x/net/dns/dnsmessage"
)

// dnsPort is where the host resolver listens, on the bridge gateway address.
// Guests never dial it: their :53 is REDIRECTed here.
const dnsPort = 18053

// dnsAnswerTTL is the TTL of every answer, and of the lookup cache behind it.
const dnsAnswerTTL = 30 * time.Second

type dnsEntry struct {
	sandboxID string
	tap       string
	pol       *egresspolicy.Policy
}

var dnsReg = struct {
	sync.RWMutex
	byIP map[string]dnsEntry
}{byIP: map[string]dnsEntry{}}

func dnsRegister(ip, tap, sandboxID string, p *egresspolicy.Policy) {
	dnsReg.Lock()
	dnsReg.byIP[ip] = dnsEntry{sandboxID: sandboxID, tap: tap, pol: p}
	dnsReg.Unlock()
}

func dnsUnregister(ip string) {
	dnsReg.Lock()
	delete(dnsReg.byIP, ip)
	dnsReg.Unlock()
}

// dnsUnregisterTap drops the entry of the address a TAP was registered with.
func dnsUnregisterTap(tap string) {
	dnsReg.Lock()
	for ip, e := range dnsReg.byIP {
		if e.tap == tap {
			delete(dnsReg.byIP, ip)
		}
	}
	dnsReg.Unlock()
}

func dnsLookup(ip string) (dnsEntry, bool) {
	dnsReg.RLock()
	defer dnsReg.RUnlock()
	e, ok := dnsReg.byIP[ip]
	return e, ok
}

var (
	dnsStartMu sync.Mutex
	dnsUDP     net.PacketConn
	dnsTCP     net.Listener
	// dnsInflight bounds concurrent upstream lookups host-wide: a guest that
	// floods queries for admitted names must not take the host resolver with it.
	dnsInflight = make(chan struct{}, 64)
)

// startEgressDNS binds the resolver once. A failure fails the policy apply:
// a default-deny sandbox whose DNS is redirected to nothing resolves no name,
// which is closed, but the caller must hear that its policy is not whole.
func startEgressDNS() error {
	dnsStartMu.Lock()
	defer dnsStartMu.Unlock()
	if dnsUDP != nil {
		return nil
	}
	addr := net.JoinHostPort(hostGwIP, strconv.Itoa(dnsPort))
	pc, err := net.ListenPacket("udp4", addr)
	if err != nil {
		return fmt.Errorf("egress dns listen udp %s: %w", addr, err)
	}
	ln, err := net.Listen("tcp4", addr)
	if err != nil {
		pc.Close()
		return fmt.Errorf("egress dns listen tcp %s: %w", addr, err)
	}
	dnsUDP, dnsTCP = pc, ln
	log.Printf("[egress-dns] listening on %s (udp, tcp)", addr)
	go func() {
		defer guard("egressDNSUDP")
		serveDNSUDP(pc)
	}()
	go func() {
		defer guard("egressDNSTCP")
		serveDNSTCP(ln)
	}()
	return nil
}

const (
	dnsUDPWorkers     = 64
	dnsUDPQueueSize   = 512
	dnsTCPMaxGlobal   = 256
	dnsTCPMaxPerIP    = 16
	dnsTCPMaxQueryLen = 4096
)

type dnsUDPJob struct {
	entry dnsEntry
	query []byte
	from  net.Addr
}

func serveDNSUDP(pc net.PacketConn) {
	jobs := make(chan dnsUDPJob, dnsUDPQueueSize)
	for i := 0; i < dnsUDPWorkers; i++ {
		go func() {
			defer guard("egressDNSUDPWorker")
			for job := range jobs {
				if resp := answerDNS(job.entry, job.query, 512); resp != nil {
					_, _ = pc.WriteTo(resp, job.from)
				}
			}
		}()
	}
	defer close(jobs)

	buf := make([]byte, 1500)
	for {
		n, from, err := pc.ReadFrom(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		ua, ok := from.(*net.UDPAddr)
		if !ok {
			continue
		}
		e, ok := dnsLookup(ua.IP.String())
		if !ok {
			continue // no policy on file: say nothing (fail closed)
		}
		q := append([]byte(nil), buf[:n]...)
		select {
		case jobs <- dnsUDPJob{entry: e, query: q, from: from}:
		default:
			// Standard UDP backpressure: drop overflow datagram instead of
			// spawning unbounded goroutines under flood.
		}
	}
}

func serveDNSTCP(ln net.Listener) {
	var (
		mu     sync.Mutex
		total  int
		byPeer = make(map[string]int)
	)
	admit := func(ip string) bool {
		mu.Lock()
		defer mu.Unlock()
		if total >= dnsTCPMaxGlobal || byPeer[ip] >= dnsTCPMaxPerIP {
			return false
		}
		total++
		byPeer[ip]++
		return true
	}
	release := func(ip string) {
		mu.Lock()
		total--
		if n := byPeer[ip] - 1; n <= 0 {
			delete(byPeer, ip)
		} else {
			byPeer[ip] = n
		}
		mu.Unlock()
	}

	for {
		c, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			time.Sleep(50 * time.Millisecond)
			continue
		}
		ta, ok := c.RemoteAddr().(*net.TCPAddr)
		if !ok {
			_ = c.Close()
			continue
		}
		peerIP := ta.IP.String()
		e, ok := dnsLookup(peerIP)
		if !ok || !admit(peerIP) {
			_ = c.Close()
			continue
		}
		go func() {
			defer release(peerIP)
			defer c.Close()
			// A handful of queries per connection, then close: a guest must
			// not pin a connection here.
			for i := 0; i < 8; i++ {
				_ = c.SetDeadline(time.Now().Add(5 * time.Second))
				var l [2]byte
				if _, err := io.ReadFull(c, l[:]); err != nil {
					return
				}
				qlen := int(binary.BigEndian.Uint16(l[:]))
				if qlen == 0 || qlen > dnsTCPMaxQueryLen {
					return
				}
				q := make([]byte, qlen)
				if _, err := io.ReadFull(c, q); err != nil {
					return
				}
				resp := answerDNS(e, q, 65535)
				if resp == nil {
					return
				}
				binary.BigEndian.PutUint16(l[:], uint16(len(resp)))
				if _, err := c.Write(append(l[:], resp...)); err != nil {
					return
				}
			}
		}()
	}
}

// answerDNS builds the reply to one query, or nil for a packet that is not a
// query. limit is the transport's message size (512 for UDP without EDNS).
func answerDNS(e dnsEntry, q []byte, limit int) []byte {
	var p dnsmessage.Parser
	h, err := p.Start(q)
	if err != nil || h.Response {
		return nil
	}
	qs, err := p.AllQuestions()
	if err != nil {
		return nil
	}
	reply := func(rc dnsmessage.RCode, qn []dnsmessage.Question, ans []dnsmessage.Resource) []byte {
		rh := dnsmessage.Header{ID: h.ID, Response: true, OpCode: h.OpCode, RecursionDesired: h.RecursionDesired,
			RecursionAvailable: true, RCode: rc}
		out, err := (&dnsmessage.Message{Header: rh, Questions: qn, Answers: ans}).Pack()
		if err != nil {
			return nil
		}
		if len(out) > limit {
			rh.Truncated = true
			out, _ = (&dnsmessage.Message{Header: rh, Questions: qn}).Pack()
		}
		return out
	}
	if h.OpCode != 0 || len(qs) != 1 {
		return reply(dnsmessage.RCodeRefused, qs, nil)
	}
	qq := qs[0]
	name := egresspolicy.NormalizeHost(qq.Name.String())
	if qq.Class != dnsmessage.ClassINET || !e.pol.MatchDomain(name) {
		recordBlocked(e.sandboxID, name, 53, "dns", egresspolicy.ViaDNS)
		return reply(dnsmessage.RCodeRefused, qs, nil)
	}
	if qq.Type != dnsmessage.TypeA {
		return reply(dnsmessage.RCodeSuccess, qs, nil)
	}
	select {
	case dnsInflight <- struct{}{}:
	default:
		return reply(dnsmessage.RCodeServerFailure, qs, nil)
	}
	ips, err := lookupUpstreamIPsFn(name)
	<-dnsInflight
	if err != nil {
		var de *net.DNSError
		if errors.As(err, &de) && de.IsNotFound {
			return reply(dnsmessage.RCodeNameError, qs, nil)
		}
		return reply(dnsmessage.RCodeServerFailure, qs, nil)
	}
	var ans []dnsmessage.Resource
	for _, a := range dnsAnswerAddrs(e.pol, ips) {
		ans = append(ans, dnsmessage.Resource{
			Header: dnsmessage.ResourceHeader{Name: qq.Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET,
				TTL: uint32(dnsAnswerTTL / time.Second)},
			Body: &dnsmessage.AResource{A: a.As4()},
		})
	}
	return reply(dnsmessage.RCodeSuccess, qs, ans)
}

// dnsAnswerAddrs keeps the IPv4 answers the policy admits for a name.
func dnsAnswerAddrs(p *egresspolicy.Policy, ips []netip.Addr) []netip.Addr {
	var out []netip.Addr
	for _, a := range ips {
		a = a.Unmap()
		if a.Is4() && p.DomainAddressOK(a) {
			out = append(out, a)
		}
	}
	return out
}

// ── the lookup both the resolver and the proxy use ──────────────────────────

const resolveCacheMax = 4096

var resolveCache = struct {
	sync.Mutex
	m map[string]resolveCached
}{m: map[string]resolveCached{}}

type resolveCached struct {
	ips []netip.Addr
	at  time.Time
}

// cachedLookup returns a name's IPv4 addresses, from a dnsAnswerTTL cache, so
// the answer a guest received and the address the proxy dials for the same
// name agree. Failures are not cached.
func cachedLookup(host string, resolve func(string) ([]netip.Addr, error)) ([]netip.Addr, error) {
	now := time.Now()
	resolveCache.Lock()
	if c, ok := resolveCache.m[host]; ok && now.Sub(c.at) < dnsAnswerTTL {
		ips := append([]netip.Addr(nil), c.ips...)
		resolveCache.Unlock()
		return ips, nil
	}
	resolveCache.Unlock()
	ips, err := resolve(host)
	if err != nil || len(ips) == 0 {
		return ips, err
	}
	resolveCache.Lock()
	if len(resolveCache.m) >= resolveCacheMax {
		for k, c := range resolveCache.m {
			if now.Sub(c.at) >= dnsAnswerTTL {
				delete(resolveCache.m, k)
			}
		}
		if len(resolveCache.m) >= resolveCacheMax {
			resolveCache.m = map[string]resolveCached{}
		}
	}
	resolveCache.m[host] = resolveCached{ips: append([]netip.Addr(nil), ips...), at: now}
	resolveCache.Unlock()
	return ips, nil
}
