package main

// Placeholder mode, end to end through pumpHTTP: the guest holds the
// placeholder in its env, writes it into its own request, and the ORIGIN must
// see the credential — or, for every case the binding does not cover, the
// placeholder verbatim. Assertions are on what the recording origin read off
// its socket, never on a return value.

import (
	"bufio"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// secPlaceholderView is secView in placeholder mode.
func secPlaceholderView(placeholder string, allow []string, headers []string) SecretBindingView {
	v := secView(placeholder, allow, headers)
	v.Mode = secretModePlaceholder
	return v
}

// secSubstituteRules derives what the control plane emits for placeholder-mode
// bindings: one exact rule per allowed host whose `substitute` is the union of
// the header names every binding allowing that host was created with.
func secSubstituteRules(views []SecretBindingView) ([]egresspolicy.Rule, []string) {
	byHost := map[string]map[string]bool{}
	var hosts []string
	for _, v := range views {
		for _, h := range v.Allow {
			if byHost[h] == nil {
				byHost[h] = map[string]bool{}
				hosts = append(hosts, h)
			}
			for _, n := range v.Headers {
				byHost[h][n] = true
			}
		}
	}
	sort.Strings(hosts)
	rules := make([]egresspolicy.Rule, 0, len(hosts))
	for _, h := range hosts {
		var names []string
		for n := range byHost[h] {
			names = append(names, n)
		}
		sort.Strings(names)
		rules = append(rules, egresspolicy.Rule{Host: h, Substitute: names})
	}
	return rules, hosts
}

// secPlaceholderSandbox is the standard placeholder-mode fixture: healthy host,
// arena, a default-deny policy that reaches each binding host and grants
// substitution there, a registered proxy entry, and an armed lease.
func secPlaceholderSandbox(t *testing.T, sandboxID, ip string, views []SecretBindingView, values []string) *proxyEntry {
	t.Helper()
	secArena(t)
	secHealthy(t)
	rules, hosts := secSubstituteRules(views)
	pol := secPolicy(t, rules, hosts, nil)
	ent := secEntry(t, sandboxID, ip, pol)
	if err := secretsPolicySupportsArming(views, ent); err != nil {
		t.Fatalf("the fixture's own policy cannot arm its bindings: %v", err)
	}
	secArm(t, sandboxID, views, values)
	return ent
}

func basicAuth(user, pass string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))
}

// TestPlaceholderModeGuestTokenReachesTheOriginAsTheCredential is the feature:
// an unmodified client sends `Authorization: Bearer $OPENAI_API_KEY` where the
// variable holds the placeholder, and the origin receives the credential.
func TestPlaceholderModeGuestTokenReachesTheOriginAsTheCredential(t *testing.T) {
	ph := secPlaceholder("pm-happy")
	ent := secPlaceholderSandbox(t, "sbx_pm_happy", "10.42.9.1",
		[]SecretBindingView{secPlaceholderView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodPost, "/v1/chat/completions", secHostA, http.Header{
		secAuthHeader: []string{"Bearer " + ph},
	})
	resp := rig.read(t, req)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	// echoOrigin reflects Authorization into X-Saw-Auth; the scrubber must
	// have redacted the credential on the way back.
	if got := resp.Header.Get("X-Saw-Auth"); strings.Contains(got, secCred) {
		t.Fatalf("the guest was shown the credential: X-Saw-Auth = %q", got)
	}
	if got := resp.Header.Get("X-Saw-Auth"); got != "Bearer "+scrubToken {
		t.Fatalf("X-Saw-Auth = %q, want the redacted echo %q", got, "Bearer "+scrubToken)
	}
	_ = readBody(t, resp)
	if got := origin.lastAuth(); got != "Bearer "+secCred {
		t.Fatalf("origin saw Authorization = %q, want %q", got, "Bearer "+secCred)
	}
	// The name was dialed, not whatever address the guest's DNS returned.
	if d := rig.dials(); len(d) == 0 || !strings.HasSuffix(d[0], "|"+secHostA) {
		t.Fatalf("dials = %v", d)
	}
}

// TestPlaceholderModeSecondHeaderShape covers the x-api-key shape (Anthropic's
// SDK) and a placeholder in the middle of a value, with bytes on both sides.
func TestPlaceholderModeSecondHeaderShape(t *testing.T) {
	ph := secPlaceholder("pm-xapikey")
	ent := secPlaceholderSandbox(t, "sbx_pm_xapikey", "10.42.9.2",
		[]SecretBindingView{secPlaceholderView(ph, []string{secHostA}, []string{"x-api-key"})},
		[]string{secCred})

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{"X-Api-Key": []string{"pre-" + ph + "-post"}})
	resp := rig.read(t, req)
	_ = readBody(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if got := origin.lastHeader("X-Api-Key"); got != "pre-"+secCred+"-post" {
		t.Fatalf("origin saw X-Api-Key = %q, want %q", got, "pre-"+secCred+"-post")
	}
}

// TestPlaceholderModeOneSecretUnderTwoNames: the control plane may bind one key
// under two env names (GEMINI_API_KEY and GOOGLE_GENERATIVE_AI_API_KEY), so two
// placeholders carry the same value. Either one resolves, in a header that is
// neither of the default two.
func TestPlaceholderModeOneSecretUnderTwoNames(t *testing.T) {
	headers := []string{"x-goog-api-key", "authorization"}
	a, b := secPlaceholder("pm-two-a"), secPlaceholder("pm-two-b")
	ent := secPlaceholderSandbox(t, "sbx_pm_two", "10.42.9.40",
		[]SecretBindingView{
			secPlaceholderView(a, []string{secHostA}, headers),
			secPlaceholderView(b, []string{secHostA}, headers),
		},
		[]string{secCred, secCred})

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	for _, ph := range []string{a, b} {
		req := rig.send(t, http.MethodPost, "/v1beta/models/m:generateContent", secHostA, http.Header{"X-Goog-Api-Key": []string{ph}})
		resp := rig.read(t, req)
		_ = readBody(t, resp)
		if got := origin.lastHeader("X-Goog-Api-Key"); got != secCred {
			t.Fatalf("origin saw X-Goog-Api-Key = %q, want %q", got, secCred)
		}
	}
}

// TestPlaceholderModeBasicAuth is git: `git clone https://x-access-token:$TOKEN@host/…`
// sends the token inside base64. The origin must see the credential, encoded
// the same way.
func TestPlaceholderModeBasicAuth(t *testing.T) {
	ph := secPlaceholder("pm-basic")
	ent := secPlaceholderSandbox(t, "sbx_pm_basic", "10.42.9.3",
		[]SecretBindingView{secPlaceholderView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/org/repo.git/info/refs", secHostA, http.Header{
		secAuthHeader: []string{basicAuth("x-access-token", ph)},
	})
	resp := rig.read(t, req)
	_ = readBody(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if got, want := origin.lastAuth(), basicAuth("x-access-token", secCred); got != want {
		t.Fatalf("origin saw Authorization = %q, want %q", got, want)
	}

	// A Basic value that does not carry a placeholder is not rewritten: the
	// guest's own bytes go out exactly as sent.
	own := "basic   " + base64.StdEncoding.EncodeToString([]byte("me:hunter2"))
	req = rig.send(t, http.MethodGet, "/", secHostA, http.Header{secAuthHeader: []string{own}})
	resp = rig.read(t, req)
	_ = readBody(t, resp)
	if got := origin.lastAuth(); got != own {
		t.Fatalf("an unrelated Basic value was rewritten: %q, want %q", got, own)
	}
}

// TestPlaceholderModeUnresolvedTokensGoOutVerbatim is the boundary: every token
// the binding does not cover is forwarded as the guest wrote it, and the
// request still succeeds. A refusal would make the answer depend on the table.
func TestPlaceholderModeUnresolvedTokensGoOutVerbatim(t *testing.T) {
	phA := secPlaceholder("pm-a")      // allows secHostA, header authorization
	phB := secPlaceholder("pm-b")      // allows secHostB only
	phH := secPlaceholder("pm-header") // header mode: only a transform may place it
	nobody := secPlaceholder("pm-nobody")
	views := []SecretBindingView{
		secPlaceholderView(phA, []string{secHostA}, []string{"authorization"}),
		secPlaceholderView(phB, []string{secHostB}, []string{"authorization", "x-api-key"}),
	}
	secArena(t)
	secHealthy(t)
	rules, hosts := secSubstituteRules(views)
	// A header-mode binding on another host, so its placeholder is armed on
	// this sandbox and a guest copy of it is a real test of mode disjointness.
	const hostC = "c.example.com"
	rules = append(rules, egresspolicy.Rule{Host: hostC, Headers: map[string]string{"X-Token": phH}})
	hosts = append(hosts, hostC)
	headerView := secView(phH, []string{hostC}, []string{"x-token"})
	all := append(append([]SecretBindingView(nil), views...), headerView)
	pol := secPolicy(t, rules, hosts, nil)
	ent := secEntry(t, "sbx_pm_verbatim", "10.42.9.4", pol)
	if err := secretsPolicySupportsArming(all, ent); err != nil {
		t.Fatalf("fixture cannot arm: %v", err)
	}
	secArm(t, "sbx_pm_verbatim", all, []string{secCred, secOtherCred, "header-mode-value"})

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	cases := []struct {
		name   string
		header string
		value  string
	}{
		{"another binding's placeholder toward a host that binding does not allow", secAuthHeader, "Bearer " + phB},
		{"a well-formed placeholder nobody holds", secAuthHeader, "Bearer " + nobody},
		{"a header-mode binding's placeholder written by the guest", secAuthHeader, "Bearer " + phH},
		{"the right placeholder in a header the policy never granted", "X-Other", phA},
	}
	for _, c := range cases {
		req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{c.header: []string{c.value}})
		resp := rig.read(t, req)
		_ = readBody(t, resp)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: status = %d, want 200 — an unresolved token must not fail its request", c.name, resp.StatusCode)
		}
		if got := origin.lastHeader(c.header); got != c.value {
			t.Fatalf("%s: origin saw %s = %q, want it verbatim (%q)", c.name, c.header, got, c.value)
		}
		for _, cred := range []string{secCred, secOtherCred, "header-mode-value"} {
			if strings.Contains(origin.lastHeader(c.header), cred) {
				t.Fatalf("%s: a credential was substituted where the binding does not allow it", c.name)
			}
		}
	}
}

// TestPlaceholderModeHeaderMustBeTheBindingsOwn: the rule's grant is the union
// over the sandbox's bindings, so it alone cannot decide. Binding A was created
// for x-api-key; binding B's authorization grant on the same host must not let
// A's placeholder ride in authorization.
func TestPlaceholderModeHeaderMustBeTheBindingsOwn(t *testing.T) {
	phA := secPlaceholder("pm-own-a")
	phB := secPlaceholder("pm-own-b")
	ent := secPlaceholderSandbox(t, "sbx_pm_own", "10.42.9.5", []SecretBindingView{
		secPlaceholderView(phA, []string{secHostA}, []string{"x-api-key"}),
		secPlaceholderView(phB, []string{secHostA}, []string{"authorization"}),
	}, []string{secCred, secOtherCred})
	if got := ent.policy.ExactSubstituteFor(secHostA); strings.Join(got, ",") != "authorization,x-api-key" {
		t.Fatalf("grant = %v, want the union", got)
	}

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{
		secAuthHeader: []string{"Bearer " + phA},
		"X-Api-Key":   []string{phB},
	})
	resp := rig.read(t, req)
	_ = readBody(t, resp)
	if got := origin.lastAuth(); got != "Bearer "+phA {
		t.Fatalf("Authorization = %q, want A's placeholder verbatim", got)
	}
	if got := origin.lastHeader("X-Api-Key"); got != phB {
		t.Fatalf("X-Api-Key = %q, want B's placeholder verbatim", got)
	}

	// Each in its own header resolves.
	req = rig.send(t, http.MethodGet, "/", secHostA, http.Header{
		secAuthHeader: []string{"Bearer " + phB},
		"X-Api-Key":   []string{phA},
	})
	resp = rig.read(t, req)
	_ = readBody(t, resp)
	if got := origin.lastAuth(); got != "Bearer "+secOtherCred {
		t.Fatalf("Authorization = %q, want B's credential", got)
	}
	if got := origin.lastHeader("X-Api-Key"); got != secCred {
		t.Fatalf("X-Api-Key = %q, want A's credential", got)
	}
}

// TestPlaceholderModeOneOccurrencePerRequest: occurrencesPerBinding bounds the
// guest pass too. The second copy goes out as the placeholder.
func TestPlaceholderModeOneOccurrencePerRequest(t *testing.T) {
	ph := secPlaceholder("pm-cap")
	ent := secPlaceholderSandbox(t, "sbx_pm_cap", "10.42.9.6",
		[]SecretBindingView{secPlaceholderView(ph, []string{secHostA}, []string{"authorization", "x-api-key"})},
		[]string{secCred})
	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{
		secAuthHeader: []string{"Bearer " + ph + " " + ph},
		"X-Api-Key":   []string{ph},
	})
	resp := rig.read(t, req)
	_ = readBody(t, resp)
	// Sorted header order: authorization wins the single occurrence.
	if got := origin.lastAuth(); got != "Bearer "+secCred+" "+ph {
		t.Fatalf("Authorization = %q, want exactly one substitution", got)
	}
	if got := origin.lastHeader("X-Api-Key"); got != ph {
		t.Fatalf("X-Api-Key = %q, want the placeholder (the cap is per request)", got)
	}
}

// TestPlaceholderModeValueThatSpellsAPlaceholderDoesNotChain: the guest pass
// uses the same single left-to-right pass, so a credential whose bytes spell a
// second binding's placeholder is emitted as opaque output.
func TestPlaceholderModeValueThatSpellsAPlaceholderDoesNotChain(t *testing.T) {
	phA := secPlaceholder("pm-chain-a")
	phB := secPlaceholder("pm-chain-b")
	ent := secPlaceholderSandbox(t, "sbx_pm_chain", "10.42.9.7", []SecretBindingView{
		secPlaceholderView(phA, []string{secHostA}, []string{"authorization"}),
		secPlaceholderView(phB, []string{secHostA}, []string{"authorization"}),
	}, []string{"x" + phB + "x", secOtherCred})
	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{secAuthHeader: []string{"Bearer " + phA}})
	resp := rig.read(t, req)
	_ = readBody(t, resp)
	if got := origin.lastAuth(); got != "Bearer x"+phB+"x" {
		t.Fatalf("Authorization = %q — the substituted value was rescanned", got)
	}
}

// TestPlaceholderModeIsolatesSandboxes: sandbox B replaying sandbox A's
// placeholder sends A's placeholder, never A's credential.
func TestPlaceholderModeIsolatesSandboxes(t *testing.T) {
	phA := secPlaceholder("pm-iso-a")
	phB := secPlaceholder("pm-iso-b")
	secPlaceholderSandbox(t, "sbx_pm_iso_a", "10.42.9.8",
		[]SecretBindingView{secPlaceholderView(phA, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})
	entB := secPlaceholderSandbox(t, "sbx_pm_iso_b", "10.42.9.9",
		[]SecretBindingView{secPlaceholderView(phB, []string{secHostA}, []string{"authorization"})},
		[]string{secOtherCred})
	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, entB, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{secAuthHeader: []string{"Bearer " + phA}})
	resp := rig.read(t, req)
	_ = readBody(t, resp)
	if got := origin.lastAuth(); got != "Bearer "+phA {
		t.Fatalf("B replaying A's placeholder: origin saw %q, want the placeholder verbatim", got)
	}
}

// TestPlaceholderModeRefusesPlaintext: a substitution grant makes the host a
// credential destination, and a credential destination is HTTPS only.
func TestPlaceholderModeRefusesPlaintext(t *testing.T) {
	ph := secPlaceholder("pm-plain")
	ent := secPlaceholderSandbox(t, "sbx_pm_plain", "10.42.9.10",
		[]SecretBindingView{secPlaceholderView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})
	origin := echoOrigin(t, nil, "ok")
	prev := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		return net.Dial("tcp", origin.addr)
	}
	t.Cleanup(func() { dialUpstreamFn = prev })
	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 80)
	done := make(chan struct{})
	go func() {
		defer close(done)
		pumpHTTP(proxySide, ent, egresspolicy.VerdictAllowByDomain, "", dst, 80, nil)
	}()
	_ = guestSide.SetDeadline(time.Now().Add(20 * time.Second))
	req, _ := http.NewRequest(http.MethodGet, "/", nil)
	req.Host = secHostA
	req.Header.Set(secAuthHeader, "Bearer "+ph)
	go func() { _ = req.Write(guestSide) }()
	resp, err := http.ReadResponse(bufio.NewReader(guestSide), req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if resp.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("status = %d, want 426", resp.StatusCode)
	}
	if n := len(origin.requests()); n != 0 {
		t.Fatalf("the origin saw %d request(s) over plaintext, want 0", n)
	}
	_ = guestSide.Close()
	<-done
}

// TestPlaceholderModeFailsClosedBeforeArming: the policy grants substitution
// but no lease is armed (boot, sweep, an expired lease). A request carrying a
// placeholder-shaped token is refused rather than sent bare; one that carries
// none goes out, because in this mode the guest decides which requests carry a
// credential.
func TestPlaceholderModeFailsClosedBeforeArming(t *testing.T) {
	ph := secPlaceholder("pm-prearm")
	ent := secPlaceholderSandbox(t, "sbx_pm_prearm", "10.42.9.11",
		[]SecretBindingView{secPlaceholderView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})
	zeroizeSandbox("sbx_pm_prearm", "test")
	if secretsArmed("sbx_pm_prearm") {
		t.Fatal("fixture still armed")
	}
	if !ent.carriesPlaceholder {
		t.Fatal("a substitute-only policy must read as carrying a credential destination, or the lease loop never asks for it")
	}

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{secAuthHeader: []string{"Bearer " + ph}})
	resp := rig.read(t, req)
	body := readBody(t, resp)
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", resp.StatusCode)
	}
	if strings.Contains(body, placeholderPrefix) || strings.Contains(strings.ToLower(body), "lease") {
		t.Fatalf("refusal body says too much: %q", body)
	}
	if n := len(origin.requests()); n != 0 {
		t.Fatalf("origin saw %d request(s), want 0", n)
	}

	req = rig.send(t, http.MethodGet, "/public", secHostA, http.Header{secAuthHeader: []string{"Bearer guest-own-token"}})
	resp = rig.read(t, req)
	_ = readBody(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("a request with no placeholder: status = %d, want 200", resp.StatusCode)
	}
}

// TestPlaceholderModeTerminatesBeforeArming: termination is decided from the
// policy, so a substitute-only host is terminated before any lease exists,
// and an unrelated host is still spliced.
func TestPlaceholderModeTerminatesBeforeArming(t *testing.T) {
	if !credentialDest(hostCarriesCredential(nil, []string{"authorization"}), nil, secHostA, 443) {
		t.Fatal("a substitution grant with nothing armed must still be a credential destination on :443")
	}
	if credentialDest(hostCarriesCredential(nil, []string{"authorization"}), nil, secHostA, 80) {
		t.Fatal(":80 is never a credential destination (it is refused instead)")
	}
	if credentialDest(hostCarriesCredential(nil, nil), nil, secHostB, 443) {
		t.Fatal("a host with no rule must be spliced")
	}
}

// TestPlaceholderModeArmingRequiresTheGrant pins the arm-time contract.
func TestPlaceholderModeArmingRequiresTheGrant(t *testing.T) {
	secArena(t)
	secHealthy(t)
	ph := secPlaceholder("pm-arm")
	view := secPlaceholderView(ph, []string{secHostA}, []string{"authorization", "x-api-key"})

	cases := []struct {
		name  string
		rules []egresspolicy.Rule
		want  string // substring of the refusal; "" = arms
	}{
		{"grant covers every header", []egresspolicy.Rule{{Host: secHostA, Substitute: []string{"authorization", "x-api-key"}}}, ""},
		{"no rule at all", nil, "no substitution grant"},
		{"grant misses one header", []egresspolicy.Rule{{Host: secHostA, Substitute: []string{"authorization"}}}, "x-api-key"},
		{"a transform sets a granted header", []egresspolicy.Rule{{Host: secHostA,
			Headers: map[string]string{"X-Api-Key": "static"}, Substitute: []string{"authorization", "x-api-key"}}}, "overwrite"},
		{"the placeholder rides in a transform", []egresspolicy.Rule{
			{Host: secHostA, Substitute: []string{"authorization", "x-api-key"}},
			{Host: secHostB, Headers: map[string]string{"X-Leak": ph}}}, "transform header"},
		// The exact grant is what RuleFor returns for the host, so the
		// wildcard's static header never reaches it: nothing to overwrite.
		{"a wildcard sets a granted header", []egresspolicy.Rule{
			{Host: secHostA, Substitute: []string{"authorization", "x-api-key"}},
			{Host: "*.example.com", Headers: map[string]string{"X-Api-Key": "tenant-static"}}}, ""},
	}
	for i, c := range cases {
		domains := []string{secHostA, secHostB}
		pol := secPolicy(t, c.rules, domains, nil)
		ent := secEntry(t, "sbx_pm_arm", "10.42.9."+string(rune('a'+i)), pol)
		err := secretsPolicySupportsArming([]SecretBindingView{view}, ent)
		switch {
		case c.want == "" && err != nil:
			t.Fatalf("%s: refused: %v", c.name, err)
		case c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)):
			t.Fatalf("%s: err = %v, want one naming %q", c.name, err, c.want)
		}
	}
}

// TestPlaceholderModeLeasePayload: the lease's mode field is optional (an old
// CP sends none, meaning header mode) and an unknown one refuses the binding.
func TestPlaceholderModeLeasePayload(t *testing.T) {
	base := leasePayloadBind{BindingID: "sbnd_1", Placeholder: secPlaceholder("pm-lease"),
		Allow: []string{secHostA}, Headers: []string{"authorization"}, OnEcho: "block"}
	for mode, want := range map[string]string{"": secretModeHeader, "header": secretModeHeader, "placeholder": secretModePlaceholder} {
		pb := base
		pb.Mode = mode
		v, err := viewFromPayload(&pb)
		if err != nil || v.Mode != want {
			t.Fatalf("mode %q: view mode %q err %v, want %q", mode, v.Mode, err, want)
		}
	}
	pb := base
	pb.Mode = "body"
	if _, err := viewFromPayload(&pb); err == nil {
		t.Fatal("an unknown mode must refuse the binding")
	}
}

// TestPlaceholderModeOriginEchoIsScrubbed: the response scrubber covers
// placeholder-mode values exactly as it covers header-mode ones.
func TestPlaceholderModeOriginEchoIsScrubbed(t *testing.T) {
	ph := secPlaceholder("pm-echo")
	view := secPlaceholderView(ph, []string{secHostA}, []string{"authorization"})
	view.OnEcho = "redact"
	ent := secPlaceholderSandbox(t, "sbx_pm_echo", "10.42.9.12", []SecretBindingView{view}, []string{secCred})
	origin := newSecOrigin(t, func(_ int, req *http.Request, _ *bufio.Reader, c net.Conn) bool {
		body := "you sent " + req.Header.Get(secAuthHeader)
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Length: "+strconv.Itoa(len(body))+"\r\n\r\n"+body)
		return true
	})
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{secAuthHeader: []string{"Bearer " + ph}})
	resp := rig.read(t, req)
	b, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if strings.Contains(string(b), secCred) {
		t.Fatalf("the guest read the credential back: %q", b)
	}
	if want := "you sent Bearer " + scrubToken; string(b) != want {
		t.Fatalf("body = %q, want %q", b, want)
	}
	if got := origin.lastAuth(); got != "Bearer "+secCred {
		t.Fatalf("origin saw %q", got)
	}
}

// TestPlaceholderModeWildcardHeaderDoesNotOverwriteThePlaceholder: a tenant
// wildcard rule setting a static Authorization for *.example.com must not be
// written over the guest's placeholder on a host with its own exact
// substitution grant: the origin gets the credential.
func TestPlaceholderModeWildcardHeaderDoesNotOverwriteThePlaceholder(t *testing.T) {
	secArena(t)
	secHealthy(t)
	ph := secPlaceholder("pm-wild")
	views := []SecretBindingView{secPlaceholderView(ph, []string{secHostA}, []string{"authorization"})}
	pol := secPolicy(t, []egresspolicy.Rule{
		{Host: "*.example.com", Headers: map[string]string{"Authorization": "Bearer tenant-static"}},
		{Host: secHostA, Substitute: []string{"authorization"}},
	}, []string{secHostA}, nil)
	ent := secEntry(t, "sbx_pm_wild", "10.42.9.16", pol)
	if err := secretsPolicySupportsArming(views, ent); err != nil {
		t.Fatalf("arming refused: %v", err)
	}
	secArm(t, "sbx_pm_wild", views, []string{secCred})
	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	resp := rig.read(t, rig.send(t, http.MethodGet, "/", secHostA, http.Header{secAuthHeader: []string{"Bearer " + ph}}))
	_ = readBody(t, resp)
	if got := origin.lastAuth(); got != "Bearer "+secCred {
		t.Fatalf("origin saw Authorization %q, want the credential the guest's placeholder stands for", got)
	}
}

// TestPlaceholderModeRotationKeepsScrubbingTheOldValue: rotating a lease
// mid-connection changes what the NEXT request carries, never what the
// connection scrubs. An origin that echoes the value written before the
// rotation, on the same keep-alive connection, is still redacted.
func TestPlaceholderModeRotationKeepsScrubbingTheOldValue(t *testing.T) {
	ph := secPlaceholder("pm-rotate")
	views := []SecretBindingView{secPlaceholderView(ph, []string{secHostA}, []string{"authorization"})}
	ent := secPlaceholderSandbox(t, "sbx_pm_rotate", "10.42.9.15", views, []string{secCred})
	var mu sync.Mutex
	first := ""
	origin := newSecOrigin(t, func(_ int, req *http.Request, _ *bufio.Reader, c net.Conn) bool {
		mu.Lock()
		if first == "" {
			first = req.Header.Get(secAuthHeader)
		}
		body := "the first credential I was sent: " + first
		mu.Unlock()
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Length: "+strconv.Itoa(len(body))+"\r\n\r\n"+body)
		return true
	})
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	get := func() string {
		req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{secAuthHeader: []string{"Bearer " + ph}})
		resp := rig.read(t, req)
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return string(b)
	}
	want := "the first credential I was sent: Bearer " + scrubToken
	if got := get(); got != want {
		t.Fatalf("before the rotation: body %q, want %q", got, want)
	}
	secArm(t, "sbx_pm_rotate", views, []string{secOtherCred})
	got := get()
	if a := origin.lastAuth(); a != "Bearer "+secOtherCred {
		t.Fatalf("after the rotation the origin saw %q, want the new value", a)
	}
	if strings.Contains(got, secCred) || got != want {
		t.Fatalf("after the rotation the guest read %q, want %q: the value injected before it is no longer scrubbed", got, want)
	}
}

// TestPlaceholderModeBasicEchoIsScrubbed: a verbatim echo of a substituted Basic
// header carries base64(user:credential), which the raw-value scrubber cannot
// see. The proxy scrubs the exact encoded bytes it wrote, so the guest gets the
// redaction token instead — the same tripwire a header-mode echo trips.
func TestPlaceholderModeBasicEchoIsScrubbed(t *testing.T) {
	ph := secPlaceholder("pm-basic-echo")
	ent := secPlaceholderSandbox(t, "sbx_pm_basic_echo", "10.42.9.13",
		[]SecretBindingView{secPlaceholderView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})
	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	for i := 0; i < 2; i++ { // the second exchange proves the bytes are carried on the connection
		req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{secAuthHeader: []string{basicAuth("x-access-token", ph)}})
		resp := rig.read(t, req)
		_ = readBody(t, resp)
		written := basicAuth("x-access-token", secCred)
		if got := origin.lastAuth(); got != written {
			t.Fatalf("origin saw %q, want %q", got, written)
		}
		encoded := strings.TrimPrefix(written, "Basic ")
		if got := resp.Header.Get("X-Saw-Auth"); strings.Contains(got, encoded) || got != "Basic "+scrubToken {
			t.Fatalf("exchange %d: the guest read the echo %q, want %q", i, got, "Basic "+scrubToken)
		}
	}
}

// TestPlaceholderModeBasicBounds: the Basic path decodes only a short user-pass,
// resolves one placeholder per header, and only for a binding whose re-encoded
// result fits the scrubber. Everything else goes out exactly as written.
func TestPlaceholderModeBasicBounds(t *testing.T) {
	phA := secPlaceholder("pm-basic-a")
	phB := secPlaceholder("pm-basic-b")
	phBig := secPlaceholder("pm-basic-big")
	big := strings.Repeat("k", 3000) // > the ~2.8 KiB basicOK bound
	ent := secPlaceholderSandbox(t, "sbx_pm_basic_bounds", "10.42.9.14", []SecretBindingView{
		secPlaceholderView(phA, []string{secHostA}, []string{"authorization"}),
		secPlaceholderView(phB, []string{secHostA}, []string{"authorization"}),
		secPlaceholderView(phBig, []string{secHostA}, []string{"authorization"}),
	}, []string{secCred, secOtherCred, big})
	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	send := func(v string) string {
		req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{secAuthHeader: []string{v}})
		resp := rig.read(t, req)
		_ = readBody(t, resp)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status %d", resp.StatusCode)
		}
		return origin.lastAuth()
	}
	longUser := basicAuth(strings.Repeat("u", 300), phA)
	if got := send(longUser); got != longUser {
		t.Fatalf("a user-pass past maxBasicGuest was rewritten: %q", got)
	}
	two := basicAuth(phA, phB)
	if got, want := send(two), basicAuth(secCred, phB); got != want {
		t.Fatalf("two placeholders in one Basic value: origin saw %q, want only the first resolved (%q)", got, want)
	}
	tooBig := basicAuth("x", phBig)
	if got := send(tooBig); got != tooBig {
		t.Fatalf("a binding too large to scrub once encoded was resolved inside Basic: %d bytes", len(got))
	}
	// The same binding still resolves as a raw header value: the bound is only
	// on the encoded form.
	if got := send("Bearer " + phBig); got != "Bearer "+big {
		t.Fatalf("the large binding did not resolve as a raw value")
	}
}

// A WebSocket handshake to ChatGPT with a login's secret is answered 426 by the proxy and
// never reaches the origin; the next plain request on the same connection is
// substituted as usual. This is what lets Codex drop to HTTPS on its first try.
func TestPlaceholderModeWebsocketHandshakeIsAnswered426(t *testing.T) {
	const host = "chatgpt.com"
	ph := secPlaceholder("pm-ws")
	login := secPlaceholderView(ph, []string{host}, []string{"authorization"})
	login.RefuseWebsocket = true
	ent := secPlaceholderSandbox(t, "sbx_pm_ws", "10.42.9.41", []SecretBindingView{login}, []string{secCred})
	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, host, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodGet, "/backend-api/codex/responses", host, http.Header{
		secAuthHeader: []string{"Bearer " + ph},
		"Upgrade":     []string{"websocket"},
		"Connection":  []string{"keep-alive, Upgrade"},
	})
	resp := rig.read(t, req)
	body := readBody(t, resp)
	if resp.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("status = %d, want 426", resp.StatusCode)
	}
	if strings.Contains(body, secCred) || strings.Contains(body, ph) {
		t.Fatalf("the refusal quotes the credential or its placeholder: %q", body)
	}
	if n := len(origin.requests()); n != 0 {
		t.Fatalf("the origin saw %d request(s), want 0", n)
	}

	req = rig.send(t, http.MethodPost, "/backend-api/codex/responses", host, http.Header{
		secAuthHeader: []string{"Bearer " + ph},
	})
	if resp := rig.read(t, req); resp.StatusCode != http.StatusOK {
		t.Fatalf("plain request after the refusal: status = %d, want 200", resp.StatusCode)
	}
	if got := origin.lastAuth(); got != "Bearer "+secCred {
		t.Fatalf("origin saw Authorization = %q, want the credential", got)
	}
}

// An ordinary secret, even for ChatGPT's own host: the handshake reaches the origin as the plain GET
// it was before ChatGPT logins, and the guest gets the origin's own answer.
func TestPlaceholderModeWebsocketHandshakeWithAnOrdinarySecretReachesTheOrigin(t *testing.T) {
	const host = "chatgpt.com"
	ph := secPlaceholder("pm-ws2")
	ent := secPlaceholderSandbox(t, "sbx_pm_ws2", "10.42.9.42",
		[]SecretBindingView{secPlaceholderView(ph, []string{host}, []string{"authorization"})},
		[]string{secCred})
	origin := echoOrigin(t, nil, "the origin's answer")
	rig := startArmedRig(t, ent, host, origin, egresspolicy.VerdictAllowByDomain)
	resp := rig.read(t, rig.send(t, http.MethodGet, "/socket", host, http.Header{
		secAuthHeader: []string{"Bearer " + ph},
		"Upgrade":     []string{"websocket"},
		"Connection":  []string{"keep-alive, Upgrade"},
	}))
	if body := readBody(t, resp); resp.StatusCode != http.StatusOK || body != "the origin's answer" {
		t.Fatalf("status = %d, body %q, want the origin's own 200", resp.StatusCode, body)
	}
	if got := origin.lastAuth(); got != "Bearer "+secCred {
		t.Fatalf("origin saw Authorization = %q, want the credential", got)
	}
	if got := resp.Header.Get("X-Saw-Upgrade"); !strings.Contains(got, `up=""`) {
		t.Fatalf("the origin saw an upgrade: %s", got)
	}
}
