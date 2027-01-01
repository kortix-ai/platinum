package main

import (
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"golang.org/x/net/dns/dnsmessage"
)

func dnsQuery(t *testing.T, name string, typ dnsmessage.Type) []byte {
	t.Helper()
	q, err := (&dnsmessage.Message{
		Header:    dnsmessage.Header{ID: 0x4242, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name), Type: typ, Class: dnsmessage.ClassINET}},
	}).Pack()
	if err != nil {
		t.Fatal(err)
	}
	return q
}

func dnsReply(t *testing.T, b []byte) dnsmessage.Message {
	t.Helper()
	var m dnsmessage.Message
	if err := m.Unpack(b); err != nil {
		t.Fatalf("unpack reply: %v", err)
	}
	return m
}

// The bypass-matrix policy: one exact domain, one wildcard, one CIDR, and the
// implicit default deny.
func dnsTestEntry(t *testing.T, sandboxID string) dnsEntry {
	t.Helper()
	p, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Proxy: true,
		Allow: []string{"1.1.1.1/32"}, Deny: []string{egresspolicy.AllTraffic},
		Domains: []string{"postman-echo.com", "*.wikipedia.org"}, AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"}})
	if err != nil {
		t.Fatal(err)
	}
	return dnsEntry{sandboxID: sandboxID, tap: "pt-tap-1", pol: p}
}

func stubLookup(t *testing.T, answers map[string][]string) *[]string {
	t.Helper()
	var asked []string
	prev := lookupUpstreamIPsFn
	lookupUpstreamIPsFn = func(h string) ([]netip.Addr, error) {
		asked = append(asked, h)
		a, ok := answers[h]
		if !ok {
			return nil, &net.DNSError{Err: "no such host", Name: h, IsNotFound: true}
		}
		var out []netip.Addr
		for _, s := range a {
			out = append(out, netip.MustParseAddr(s))
		}
		return out, nil
	}
	t.Cleanup(func() { lookupUpstreamIPsFn = prev })
	return &asked
}

func TestHostResolverAnswersOnlyAllowListedNames(t *testing.T) {
	asked := stubLookup(t, map[string][]string{
		"postman-echo.com":     {"162.159.142.41", "10.0.0.7", "127.0.0.1"},
		"en.wikipedia.org":     {"185.15.59.224"},
		"rebind.wikipedia.org": {"169.254.169.254", "192.168.1.1"},
	})
	sid := "sbx_dns_answers"
	forgetBlocked(sid)
	e := dnsTestEntry(t, sid)

	// An exact name: only its public address is answered (no rebinding).
	m := dnsReply(t, answerDNS(e, dnsQuery(t, "postman-echo.com.", dnsmessage.TypeA), 512))
	if m.RCode != dnsmessage.RCodeSuccess || len(m.Answers) != 1 || m.ID != 0x4242 {
		t.Fatalf("exact allowed name: rcode=%v answers=%d id=%x", m.RCode, len(m.Answers), m.ID)
	}
	if a := m.Answers[0].Body.(*dnsmessage.AResource).A; netip.AddrFrom4(a) != netip.MustParseAddr("162.159.142.41") {
		t.Fatalf("answered %v, want only the public address", a)
	}
	// A wildcard covers the names under it.
	if m := dnsReply(t, answerDNS(e, dnsQuery(t, "en.wikipedia.org.", dnsmessage.TypeA), 512)); len(m.Answers) != 1 {
		t.Fatalf("wildcard name not answered: %+v", m)
	}
	// An allow-listed name that resolves only to link-local/private space gets no address.
	if m := dnsReply(t, answerDNS(e, dnsQuery(t, "rebind.wikipedia.org.", dnsmessage.TypeA), 512)); m.RCode != dnsmessage.RCodeSuccess || len(m.Answers) != 0 {
		t.Fatalf("rebinding answer leaked: rcode=%v answers=%d", m.RCode, len(m.Answers))
	}
	// "*.wikipedia.org" does not cover wikipedia.org itself.
	for _, refused := range []struct {
		name string
		typ  dnsmessage.Type
	}{
		{"wikipedia.org.", dnsmessage.TypeA},
		{"www.google.com.", dnsmessage.TypeA},
		{"x7f3a9c.tunnel.example.com.", dnsmessage.TypeTXT}, // DNS tunnelling
		{"one.one.one.one.", dnsmessage.TypeA},              // the name of an allowed CIDR: by address only
	} {
		m := dnsReply(t, answerDNS(e, dnsQuery(t, refused.name, refused.typ), 512))
		if m.RCode != dnsmessage.RCodeRefused || len(m.Answers) != 0 {
			t.Fatalf("%s %v: rcode=%v answers=%d, want REFUSED", refused.name, refused.typ, m.RCode, len(m.Answers))
		}
	}
	// A refused name never reaches the host's resolver: it carries nothing out.
	for _, h := range *asked {
		if h == "www.google.com" || h == "x7f3a9c.tunnel.example.com" || h == "wikipedia.org" {
			t.Fatalf("refused name %q was resolved upstream", h)
		}
	}
	// TXT for an allowed name: no records, no upstream data.
	if m := dnsReply(t, answerDNS(e, dnsQuery(t, "postman-echo.com.", dnsmessage.TypeTXT), 512)); m.RCode != dnsmessage.RCodeSuccess || len(m.Answers) != 0 {
		t.Fatalf("TXT of an allowed name: rcode=%v answers=%d", m.RCode, len(m.Answers))
	}
	// Each refusal is in the blocked log, by name, port 53, protocol dns.
	entries, _ := blockedSnapshotForTest(sid)
	want := map[string]bool{"wikipedia.org": true, "www.google.com": true, "x7f3a9c.tunnel.example.com": true, "one.one.one.one": true}
	for _, en := range entries {
		if en.Port != 53 || en.Protocol != "dns" || en.Via != egresspolicy.ViaDNS {
			t.Fatalf("bad DNS blocked entry: %+v", en)
		}
		delete(want, en.Destination)
	}
	if len(want) != 0 {
		t.Fatalf("refused names missing from the blocked log: %v", want)
	}
}

func TestHostResolverRefusesEveryNameForAnAddressOnlyPolicy(t *testing.T) {
	stubLookup(t, map[string][]string{"postman-echo.com": {"162.159.142.41"}})
	p, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Allow: []string{"1.1.1.1/32"}, Deny: []string{egresspolicy.AllTraffic}})
	if err != nil {
		t.Fatal(err)
	}
	e := dnsEntry{sandboxID: "sbx_dns_cidr", pol: p}
	if m := dnsReply(t, answerDNS(e, dnsQuery(t, "postman-echo.com.", dnsmessage.TypeA), 512)); m.RCode != dnsmessage.RCodeRefused {
		t.Fatalf("an address-only policy resolved a name: rcode=%v", m.RCode)
	}
	// A response packet, or garbage, gets no reply at all.
	if answerDNS(e, []byte{1, 2, 3}, 512) != nil {
		t.Fatal("a malformed packet must get no reply")
	}
}

func TestCachedLookupPinsTheAnswerTheProxyDials(t *testing.T) {
	calls := 0
	res := func(string) ([]netip.Addr, error) {
		calls++
		if calls == 1 {
			return []netip.Addr{netip.MustParseAddr("203.0.113.10")}, nil
		}
		return []netip.Addr{netip.MustParseAddr("203.0.113.99")}, nil
	}
	a, _ := cachedLookup("pin.test.invalid", res)
	b, _ := cachedLookup("pin.test.invalid", res)
	if calls != 1 || a[0] != b[0] {
		t.Fatalf("a second lookup inside the TTL re-resolved (%d calls): %v then %v", calls, a, b)
	}
}

// The proxy's dial of an allow-listed name takes only the public answers, the
// same the host resolver gives the guest: a name rebound to private or
// link-local space is not dialed.
func TestProxyDialsAnAllowListedNameOnlyAtPublicAddresses(t *testing.T) {
	resolveCache.Lock()
	resolveCache.m["rebind.test.invalid"] = resolveCached{ips: []netip.Addr{
		netip.MustParseAddr("10.0.0.1"), netip.MustParseAddr("169.254.169.254"), netip.MustParseAddr("100.64.0.1")}, at: time.Now()}
	resolveCache.Unlock()
	_, err := dialUpstream(egresspolicy.VerdictAllowByDomain, "rebind.test.invalid", netip.MustParseAddrPort("203.0.113.10:443"), 443)
	if err == nil || !strings.Contains(err.Error(), "resolves only to addresses a sandbox may not reach") {
		t.Fatalf("a rebound name was dialed: %v", err)
	}
}
