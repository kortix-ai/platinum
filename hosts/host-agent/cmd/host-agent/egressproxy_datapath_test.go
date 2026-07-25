//go:build linux && hostint

package main

// Real datapath test for the egress proxy.
//
// Everything else in this feature's test suite is pure logic. This is the one
// that puts actual packets through actual nftables rules into the actual
// listener: nft redirect → SO_ORIGINAL_DST → ClientHello/Host parse → policy
// decision → upstream dial → splice or transform.
//
// It stands in for a microVM with a network namespace on the same bridge. From
// the proxy's point of view the two are indistinguishable — a source address in
// 10.42.0.0/16 arriving over pt-br0 — which is the point: it exercises the code
// a guest would exercise without depending on a working guest template.
//
// Build-tagged `hostint` so it never runs in ordinary CI. It needs root, a
// Linux host with pt-br0 already up, and outbound internet.
//
// The host-agent SERVICE must be stopped first: this test runs the proxy
// in-process and the two cannot both own 10.42.0.1:18050.
//
//	systemctl stop platinum-host-agent
//	go test -tags hostint -run TestEgressProxyDatapath -v ./cmd/host-agent/
//	systemctl start platinum-host-agent
//
// Cleans up its namespace, veth and nft rules even on failure.

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

const (
	nsName   = "ptxtest"
	vethHost = "ptx-h0"
	vethNS   = "ptx-n0"
	fakeIP   = "10.42.9.9"
	fakeSbx  = "sbx_datapath_test"
)

func run(t *testing.T, name string, args ...string) (string, error) {
	t.Helper()
	out, err := exec.Command(name, args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func must(t *testing.T, name string, args ...string) {
	t.Helper()
	if out, err := run(t, name, args...); err != nil {
		t.Fatalf("%s %v: %v: %s", name, args, err, out)
	}
}

// inNS runs a command inside the stand-in "sandbox" namespace.
func inNS(t *testing.T, timeout time.Duration, argv ...string) string {
	t.Helper()
	args := append([]string{"netns", "exec", nsName}, argv...)
	cmd := exec.Command("ip", args...)
	done := make(chan struct{})
	var out []byte
	var err error
	go func() { out, err = cmd.CombinedOutput(); close(done) }()
	select {
	case <-done:
	case <-time.After(timeout):
		_ = cmd.Process.Kill()
		<-done
		return "TIMEOUT"
	}
	_ = err // a non-zero exit is a legitimate result here; the caller reads stdout
	return strings.TrimSpace(string(out))
}

// pyGet is a probe that reports an HTTP status or a failure reason, and echoes
// the body so a transform can be observed on the wire.
const pyGet = `import sys,urllib.request,urllib.error
try:
    r=urllib.request.urlopen(sys.argv[1],timeout=int(sys.argv[2]))
    sys.stdout.write(str(r.status)+"|"+r.read(3000).decode("utf8","replace"))
except urllib.error.HTTPError as e:
    sys.stdout.write(str(e.code)+"|"+dict(e.headers).get("X-Platinum-Egress","")+"|"+e.read(300).decode("utf8","replace"))
except Exception as e:
    sys.stdout.write("ERR:"+type(e).__name__+":"+str(e)[:150])`

func setupNS(t *testing.T) {
	t.Helper()
	teardownNS()
	must(t, "ip", "netns", "add", nsName)
	must(t, "ip", "link", "add", vethHost, "type", "veth", "peer", "name", vethNS)
	must(t, "ip", "link", "set", vethNS, "netns", nsName)
	// The host end joins the sandbox bridge, so traffic from the namespace takes
	// exactly the path a guest's TAP traffic takes.
	must(t, "ip", "link", "set", vethHost, "master", bridgeName)
	must(t, "ip", "link", "set", vethHost, "up")
	must(t, "ip", "netns", "exec", nsName, "ip", "addr", "add", fakeIP+"/16", "dev", vethNS)
	must(t, "ip", "netns", "exec", nsName, "ip", "link", "set", vethNS, "up")
	must(t, "ip", "netns", "exec", nsName, "ip", "link", "set", "lo", "up")
	must(t, "ip", "netns", "exec", nsName, "ip", "route", "add", "default", "via", hostGwIP)
	// Same resolvers the guest images bake in.
	_ = os.MkdirAll("/etc/netns/"+nsName, 0o755)
	_ = os.WriteFile("/etc/netns/"+nsName+"/resolv.conf", []byte("nameserver 1.1.1.1\nnameserver 8.8.8.8\n"), 0o644)
}

func teardownNS() {
	exec.Command("ip", "netns", "del", nsName).Run()
	exec.Command("ip", "link", "del", vethHost).Run()
	os.RemoveAll("/etc/netns/" + nsName)
	removeRedirectRules(fakeIP)
	proxyUnregister(fakeIP)
	chain := egressChainName(vethHost)
	removeEgressJumps(chain)
	exec.Command("nft", "delete", "chain", "inet", "platinum_filter", chain).Run()
}

func apply(t *testing.T, w egresspolicy.Wire) {
	t.Helper()
	if err := applyEgressPolicyToTap(fakeSbx, vethHost, fakeIP, w); err != nil {
		t.Fatalf("apply policy: %v", err)
	}
}

func TestEgressProxyDatapath(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root")
	}
	if out, err := run(t, "ip", "link", "show", bridgeName); err != nil {
		t.Skipf("no %s on this host: %s", bridgeName, out)
	}
	// Fail loudly rather than confusingly if the service still holds the port:
	// the redirect would send traffic to the SERVICE's proxy, which has no policy
	// for this namespace and correctly refuses it — presenting as a connection
	// reset that looks like a proxy bug.
	if err := startEgressProxy(); err != nil {
		t.Fatalf("%v\n(stop the platinum-host-agent service first — it owns this port)", err)
	}
	// applyEgressPolicyToTap writes the per-sandbox CA under dataRoot.
	dataRoot = t.TempDir()

	setupNS(t)
	t.Cleanup(teardownNS)

	// Baseline: with no policy the namespace must reach the internet, otherwise
	// every "blocked" assertion below would pass for the wrong reason. This is
	// exactly the trap the guest-side run fell into.
	t.Run("00-baseline-reachability", func(t *testing.T) {
		got := inNS(t, 30*time.Second, "python3", "-c", pyGet, "https://example.com", "20")
		if !strings.HasPrefix(got, "200|") {
			t.Fatalf("baseline egress is broken, the rest of this test would be meaningless: %s", got)
		}
	})

	t.Run("01-deny-all", func(t *testing.T) {
		apply(t, egresspolicy.Wire{V: 2, Deny: []string{egresspolicy.AllTraffic}})
		got := inNS(t, 25*time.Second, "python3", "-c", pyGet, "https://example.com", "10")
		if !strings.HasPrefix(got, "ERR:") {
			t.Fatalf("deny-all did not block: %s", got)
		}
	})

	t.Run("02-allow-cidr-beats-deny", func(t *testing.T) {
		// 1.1.1.1 serves HTTPS, so an allow for it must produce a real response
		// while everything else stays blocked.
		apply(t, egresspolicy.Wire{V: 2,
			Deny:  []string{egresspolicy.AllTraffic},
			Allow: []string{"1.1.1.1/32"},
		})
		got := inNS(t, 25*time.Second, "python3", "-c", pyGet, "https://1.1.1.1/", "12")
		if strings.HasPrefix(got, "ERR:") {
			t.Fatalf("allow-listed CIDR was blocked: %s", got)
		}
		if got := inNS(t, 25*time.Second, "python3", "-c", pyGet, "https://example.com", "10"); !strings.HasPrefix(got, "ERR:") {
			t.Fatalf("unlisted destination reachable: %s", got)
		}
	})

	t.Run("03-domain-allowlist", func(t *testing.T) {
		apply(t, egresspolicy.Wire{V: 2, Proxy: true,
			Deny:     []string{egresspolicy.AllTraffic},
			Domains:  []string{"example.com", "*.github.com"},
			AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"},
		})
		// DNS must survive: the policy is default-deny and the resolver carve-out
		// is the only reason a name can be looked up at all.
		if got := inNS(t, 20*time.Second, "getent", "hosts", "example.com"); got == "" || got == "TIMEOUT" {
			t.Fatalf("resolver carve-out failed, getent said %q", got)
		}
		for _, u := range []string{"https://example.com", "http://example.com", "https://api.github.com"} {
			got := inNS(t, 40*time.Second, "python3", "-c", pyGet, u, "25")
			if !strings.HasPrefix(got, "200|") && !strings.HasPrefix(got, "30") {
				t.Fatalf("allow-listed %s was blocked: %s", u, got)
			}
		}
		// HTTPS to an unlisted host: refused at the SNI, no response.
		if got := inNS(t, 25*time.Second, "python3", "-c", pyGet, "https://www.wikipedia.org", "12"); !strings.HasPrefix(got, "ERR:") {
			t.Fatalf("unlisted HTTPS host reachable: %s", got)
		}
		// HTTP to an unlisted host: an explicit, attributable 403.
		got := inNS(t, 25*time.Second, "python3", "-c", pyGet, "http://www.wikipedia.org", "12")
		if !strings.HasPrefix(got, "403|") || !strings.Contains(got, "blocked") {
			t.Fatalf("unlisted HTTP host should be a 403 marked X-Platinum-Egress: got %s", got)
		}
		// A port outside 80/443 is never redirected, so it stays on the pure-nft
		// path and the deny-all applies.
		out := inNS(t, 20*time.Second, "python3", "-c",
			`import socket
try:
    socket.create_connection(("1.1.1.1",22),6); print("OPEN")
except Exception: print("BLOCKED")`)
		if out != "BLOCKED" {
			t.Fatalf("non-80/443 should stay CIDR-filtered, got %s", out)
		}
	})

	t.Run("04-sni-lie-gets-the-name-not-the-address", func(t *testing.T) {
		// A hostile guest controls both the address it dials and the name it
		// claims. Claim an allow-listed name while dialling an unlisted host's
		// address: the proxy re-resolves the NAME, so the connection lands on
		// example.com and the peer certificate proves it.
		apply(t, egresspolicy.Wire{V: 2, Proxy: true,
			Deny:     []string{egresspolicy.AllTraffic},
			Domains:  []string{"example.com"},
			AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"},
		})
		out := inNS(t, 40*time.Second, "python3", "-c",
			`import socket,ssl
ip=socket.gethostbyname("www.wikipedia.org")
c=ssl.create_default_context()
try:
    s=c.wrap_socket(socket.create_connection((ip,443),10),server_hostname="example.com")
    names=[v for (k,v) in sum(s.getpeercert()["subject"],()) if k=="commonName"]
    san=[v for (t,v) in s.getpeercert().get("subjectAltName",()) if t=="DNS"]
    print("CERT:"+",".join(names+san))
except Exception as e:
    print("ERR:"+type(e).__name__+":"+str(e)[:120])`)
		if !strings.Contains(out, "example.com") {
			t.Fatalf("SNI lie should have been re-resolved to example.com, got %s", out)
		}
		if strings.Contains(out, "wikipedia") {
			t.Fatalf("the guest reached the address it dialled, not the name it claimed: %s", out)
		}
	})

	t.Run("05-http-transform-on-the-wire", func(t *testing.T) {
		apply(t, egresspolicy.Wire{V: 2, Proxy: true, Rules: []egresspolicy.Rule{
			{Host: "httpbun.com", Headers: map[string]string{"X-Platinum-Test": "injected-by-proxy"}},
		}})
		got := inNS(t, 60*time.Second, "python3", "-c", pyGet, "http://httpbun.com/headers", "40")
		if !strings.Contains(got, "injected-by-proxy") {
			t.Fatalf("transform header not observed at the origin: %s", got)
		}
		// A rule grants no egress by itself, and a host without one is untouched.
		if got := inNS(t, 40*time.Second, "python3", "-c", pyGet, "https://example.com", "25"); !strings.HasPrefix(got, "200|") {
			t.Fatalf("a transform policy must not restrict other hosts: %s", got)
		}
	})

	t.Run("06-https-transform-needs-the-guest-to-trust-the-CA", func(t *testing.T) {
		apply(t, egresspolicy.Wire{V: 2, Proxy: true, Rules: []egresspolicy.Rule{
			{Host: "httpbun.com", Headers: map[string]string{"X-Platinum-Test": "injected-by-proxy"}},
		}})
		caPath := fmt.Sprintf("%s/vms/%s/%s", dataRoot, fakeSbx, caCertFile)
		if _, err := os.Stat(caPath); err != nil {
			t.Fatalf("per-sandbox CA was not generated: %v", err)
		}
		// Without the CA the handshake MUST fail — that is the proof the proxy is
		// really terminating TLS rather than passing it through.
		bare := inNS(t, 50*time.Second, "python3", "-c", pyGet, "https://httpbun.com/headers", "30")
		if !strings.HasPrefix(bare, "ERR:") {
			t.Fatalf("an untrusting client should fail the MITM handshake, got %s", bare)
		}
		// With the CA trusted, the request succeeds AND carries the header.
		withCA := inNS(t, 60*time.Second, "python3", "-c",
			`import sys,ssl,urllib.request
ctx=ssl.create_default_context(cafile=sys.argv[2])
try:
    r=urllib.request.urlopen(sys.argv[1],timeout=35,context=ctx)
    sys.stdout.write(str(r.status)+"|"+r.read(3000).decode("utf8","replace"))
except Exception as e:
    sys.stdout.write("ERR:"+type(e).__name__+":"+str(e)[:150])`,
			"https://httpbun.com/headers", caPath)
		if !strings.Contains(withCA, "injected-by-proxy") {
			t.Fatalf("HTTPS transform not observed at the origin: %s", withCA)
		}
	})

	t.Run("07-proxy-refuses-the-confused-deputy-targets", func(t *testing.T) {
		// The proxy's upstream sockets are host-originated, so nothing in the
		// forward chain protects them. Point an allow-listed name at loopback and
		// at cloud metadata via /etc/hosts and confirm both are refused.
		apply(t, egresspolicy.Wire{V: 2, Proxy: true,
			Deny:     []string{egresspolicy.AllTraffic},
			Domains:  []string{"metadata.test.internal"},
			AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"},
		})
		hosts := "/etc/netns/" + nsName + "/hosts"
		_ = os.WriteFile(hosts, []byte("169.254.169.254 metadata.test.internal\n127.0.0.1 metadata.test.internal\n"), 0o644)
		defer os.Remove(hosts)
		got := inNS(t, 30*time.Second, "python3", "-c", pyGet, "http://metadata.test.internal/", "12")
		if !strings.HasPrefix(got, "ERR:") && !strings.HasPrefix(got, "502") {
			t.Fatalf("proxy dialled a non-public address on the tenant's behalf: %s", got)
		}
	})

	t.Run("08-clearing-the-policy-removes-the-redirect", func(t *testing.T) {
		apply(t, egresspolicy.Wire{V: 2})
		out, _ := run(t, "nft", "list", "table", "ip", egressNatTable)
		if strings.Contains(out, fakeIP) {
			t.Fatalf("redirect rule survived a policy that needs no proxy:\n%s", out)
		}
		got := inNS(t, 30*time.Second, "python3", "-c", pyGet, "https://example.com", "20")
		if !strings.HasPrefix(got, "200|") {
			t.Fatalf("clearing the policy should restore open egress: %s", got)
		}
	})

	t.Run("09-teardown-leaves-no-rules-behind", func(t *testing.T) {
		apply(t, egresspolicy.Wire{V: 2, Proxy: true,
			Deny: []string{egresspolicy.AllTraffic}, Domains: []string{"example.com"},
			AllowDNS: []string{"1.1.1.1/32"},
		})
		teardownTAP(vethHost)
		nat, _ := run(t, "nft", "list", "table", "ip", egressNatTable)
		if strings.Contains(nat, fakeIP) {
			t.Fatalf("teardown left a redirect rule — a recycled IP would inherit it:\n%s", nat)
		}
		fwd, _ := run(t, "nft", "list", "chain", "inet", "platinum_filter", "forward")
		if strings.Contains(fwd, fakeIP) {
			t.Fatalf("teardown left a forward jump:\n%s", fwd)
		}
		if proxyLookup(fakeIP) != nil {
			t.Fatal("teardown left the proxy registry entry behind")
		}
	})
}
