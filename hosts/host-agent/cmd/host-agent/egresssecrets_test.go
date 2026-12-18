package main

// Tests for org-secret substitution and response hygiene (egresssecrets.go,
// plus the pumpHTTP/handleTLS wiring in egressproxy.go).
//
// ── What these have to prove ────────────────────────────────────────────────
// The feature's whole boundary is "the credential goes out on requests we
// choose, to hosts we choose, and never comes back in". So the interesting
// tests are the negatives: the placeholder that must NOT be substituted, the
// response that must NOT be delivered, the byte that must NOT reach a log.
//
// ── Why these run off-network ───────────────────────────────────────────────
// Same seams as egressproxy_transform_test.go and egressproxy_1xx_test.go:
// dialUpstreamFn / reoriginateTLSFn stand in for the real dialer, and the
// credential store's one Linux-only dependency (the mlock'd arena) has its
// allocator swapped for plain heap memory through secretMemAllocFn, which
// secretlease.go exposes for exactly this. No root, no bridge, no Internet.

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/textproto"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// ── fixtures ────────────────────────────────────────────────────────────────

const (
	secHostA      = "api.example.com"
	secHostB      = "files.example.com"
	secAuthHeader = "Authorization"
	// secCred is the credential. Every assertion that it did NOT escape greps
	// for this exact string, so it must not appear anywhere by accident.
	secCred      = "sk_live_ZZ_CREDENTIAL_MUST_NOT_ESCAPE_ZZ"
	secOtherCred = "sk_live_YY_SECOND_SANDBOX_CREDENTIAL_YY"
	// secFoldedCred is a credential whose bytes survive the two case-folding
	// transformations the datapath applies to things it did not write: Go's
	// header-NAME canonicalization (which upper-cases the first letter and
	// after each hyphen) and the strings.ToLower armedResponseGuard used to run
	// over a Content-Encoding token. All lowercase, leading digit, no
	// separators, so both are the identity on it.
	//
	// Two of the leaks below pass the credential through one of those, and a
	// mixed-case fixture would report a pass because the case changed rather
	// than because the bytes were stopped.
	secFoldedCred = "0123456789abcdef0123456789abcdef"
)

// secPlaceholder mints a deterministic, structurally valid placeholder: the
// prefix plus 26 Crockford base32 characters. Deterministic so a failure
// message is reproducible, and generated rather than hard-coded so the length
// can never drift from placeholderLen.
func secPlaceholder(tag string) string {
	const alpha = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	b := make([]byte, placeholderBody)
	h := 0
	for i := 0; i < len(tag); i++ {
		h = h*31 + int(tag[i])
	}
	for i := range b {
		h = h*1103515245 + 12345
		b[i] = alpha[(h>>16)&31]
	}
	return placeholderPrefix + string(b)
}

// secArena points the credential arena's allocator at ordinary heap memory.
// secretMemAlloc refuses off Linux and needs CAP_IPC_LOCK on it; the seam
// exists so the datapath can be tested without either.
func secArena(t *testing.T) {
	t.Helper()
	arena.Lock()
	prevAlloc := secretMemAllocFn
	arena.mem, arena.ready, arena.tried, arena.err = nil, false, false, nil
	arena.Unlock()
	secretMemAllocFn = func(n int) ([]byte, error) { return make([]byte, n), nil }
	if err := arenaInit(); err != nil {
		t.Fatalf("arena init: %v", err)
	}
	t.Cleanup(func() {
		arena.Lock()
		arena.mem, arena.ready, arena.tried, arena.err = nil, false, false, nil
		arena.Unlock()
		secretMemAllocFn = prevAlloc
	})
}

// secHealthy satisfies the parts of the six-condition health gate that are not
// about the lease itself: the anti-spoof rules being installed AND enforcing
// (condition 6 — proxyLookup(srcIP) is the proxy's only tenant identification)
// and the proxy listener being bound.
func secHealthy(t *testing.T) {
	t.Helper()
	// l2iso.ParseMode("") is ModeAudit, so an unset PT_L2_ISOLATION means
	// "counters only" — indistinguishable from no anti-spoof rules at all as
	// far as a forged source address is concerned, and therefore not healthy
	// enough to hold a credential. Set it explicitly rather than let the
	// ambient environment decide what these tests are exercising.
	t.Setenv("PT_L2_ISOLATION", "enforce")
	l2Mu.Lock()
	prevAntispoof := antispoofInstalled
	antispoofInstalled = true
	l2Mu.Unlock()

	proxyStartMu.Lock()
	prevLn := proxyLn
	if proxyLn == nil {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			proxyStartMu.Unlock()
			t.Fatalf("stand-in listener: %v", err)
		}
		proxyLn = ln
	}
	proxyStartMu.Unlock()

	t.Cleanup(func() {
		l2Mu.Lock()
		antispoofInstalled = prevAntispoof
		l2Mu.Unlock()
		proxyStartMu.Lock()
		if proxyLn != prevLn && proxyLn != nil {
			_ = proxyLn.Close()
		}
		proxyLn = prevLn
		proxyStartMu.Unlock()
	})
}

// secPolicy builds the shape the control plane emits for an armed sandbox: a
// domain allow-list, a default deny, and one transform rule per allow-listed
// host whose header value carries the PLACEHOLDER (never the credential — that
// is what keeps Policy.Fingerprint() free of secrets).
func secPolicy(t *testing.T, rules []egresspolicy.Rule, domains []string, allowCIDRs []string) *egresspolicy.Policy {
	t.Helper()
	pol, err := egresspolicy.Parse(egresspolicy.Wire{
		V: 2, Proxy: true,
		Domains: domains,
		Deny:    []string{egresspolicy.AllTraffic},
		Allow:   allowCIDRs,
		Rules:   rules,
	})
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	return pol
}

// secOpenPolicy is the control-plane wire shape for a default-open sandbox
// carrying secret transforms: transform rules arm the proxy, while an empty
// domain list leaves general Internet reachability unchanged.
func secOpenPolicy(t *testing.T, rules []egresspolicy.Rule, denyCIDRs []string) *egresspolicy.Policy {
	t.Helper()
	pol, err := egresspolicy.Parse(egresspolicy.Wire{
		V: 2, Proxy: true, Deny: denyCIDRs, Rules: rules,
	})
	if err != nil {
		t.Fatalf("parse open policy: %v", err)
	}
	return pol
}

// secEntry registers a proxy entry (policy + a real per-sandbox CA) for a
// sandbox and returns it, undoing the registration at test end.
func secEntry(t *testing.T, sandboxID, ip string, pol *egresspolicy.Policy) *proxyEntry {
	t.Helper()
	ca, err := loadOrCreateSandboxCA(sandboxID, t.TempDir())
	if err != nil {
		t.Fatalf("sandbox CA: %v", err)
	}
	proxyRegister(ip, "pt-test-"+sandboxID, sandboxID, pol, ca, true)
	t.Cleanup(func() {
		proxyUnregister(ip)
		forgetSandboxCA(sandboxID)
	})
	return proxyLookup(ip)
}

// secArm installs a lease directly into the store, which is what the lease
// path would have done after opening a sealed bundle. Bypassing the sealing
// layer on purpose: these tests are about the datapath.
func secArm(t *testing.T, sandboxID string, views []SecretBindingView, values []string) {
	t.Helper()
	if len(views) != len(values) {
		t.Fatalf("secArm: %d views but %d values", len(views), len(values))
	}
	bindings := make([]secretBinding, 0, len(views))
	for i, v := range views {
		ref, err := arenaPutValue([]byte(values[i]))
		if err != nil {
			t.Fatalf("arena put: %v", err)
		}
		bindings = append(bindings, secretBinding{view: v, ref: ref})
	}
	secretStore.Lock()
	secretStore.leases[sandboxID] = &secretLease{
		sandboxID: sandboxID,
		epoch:     1,
		bindings:  bindings,
		issuedAt:  time.Now(),
		expiry:    time.Now().Add(time.Hour),
		ttl:       time.Hour,
	}
	secretStore.Unlock()
	t.Cleanup(func() { zeroizeSandbox(sandboxID, "test cleanup") })
}

// secView is the ordinary binding shape: one host, one header, redact-on-echo.
// Header names are given LOWERCASED, exactly as secretlease.go stores them, so
// the canonicalization on the way into the substitution table is exercised.
func secView(placeholder string, allow []string, headers []string) SecretBindingView {
	return SecretBindingView{
		BindingID: "sbnd_test", Placeholder: placeholder, SecretID: "sec_test", Gen: 1,
		Allow: allow, Headers: headers, OnEcho: "redact",
	}
}

// ── unit: the placeholder ───────────────────────────────────────────────────

func TestIsPlaceholder(t *testing.T) {
	good := secPlaceholder("a")
	if len(good) != 36 {
		t.Fatalf("fixture placeholder is %d bytes, want 36", len(good))
	}
	tests := []struct {
		name string
		in   string
		want bool
	}{
		{"well formed", good, true},
		{"one byte short", good[:35], false},
		{"one byte long", good + "0", false},
		{"lowercase body is NOT normalized", placeholderPrefix + strings.ToLower(good[len(placeholderPrefix):]), false},
		{"wrong prefix case", "PT_SECRET_" + good[len(placeholderPrefix):], false},
		{"Crockford excludes I", placeholderPrefix + "I" + good[len(placeholderPrefix)+1:], false},
		{"Crockford excludes L", placeholderPrefix + "L" + good[len(placeholderPrefix)+1:], false},
		{"Crockford excludes O", placeholderPrefix + "O" + good[len(placeholderPrefix)+1:], false},
		{"Crockford excludes U", placeholderPrefix + "U" + good[len(placeholderPrefix)+1:], false},
		{"empty", "", false},
		{"prefix only", placeholderPrefix, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := isPlaceholder(tc.in); got != tc.want {
				t.Fatalf("isPlaceholder(%q) = %v, want %v", tc.in, got, tc.want)
			}
		})
	}
}

// ── unit: the substitution pass ─────────────────────────────────────────────

// TestSubstitutePassDoesNotChain is the property the single left-to-right pass
// exists for. A credential whose bytes LITERALLY ARE another live placeholder
// must be emitted as opaque output: a second pass over the output would spend
// sandbox B's credential on sandbox A's request, and a rescan loop is also
// quadratic on input an attacker picks.
func TestSubstitutePassDoesNotChain(t *testing.T) {
	phA, phB := secPlaceholder("chain-a"), secPlaceholder("chain-b")
	// A's credential IS B's placeholder, verbatim.
	table := map[string]string{phA: phB, phB: secCred}

	calls := 0
	out, hits, declined := substitutePass("Bearer "+phA, func(ph string) ([]byte, bool) {
		calls++
		v, ok := table[ph]
		return []byte(v), ok
	})

	if hits != 1 {
		t.Fatalf("hits = %d, want 1 — exactly one substitution should have happened", hits)
	}
	// Nothing was DECLINED. A's value happening to be a live placeholder is a
	// successful delivery, and the caller must not read it as an unsubstituted
	// token and refuse the request — which is precisely why the count comes from
	// the pass and not from a re-scan of the output.
	if declined != 0 {
		t.Fatalf("declined = %d, want 0 — the substituted value must not be counted as unresolved", declined)
	}
	if out != "Bearer "+phB {
		t.Fatalf("out = %q, want %q — the substituted value must be emitted verbatim, not rescanned", out, "Bearer "+phB)
	}
	if strings.Contains(out, secCred) {
		t.Fatalf("out contains B's credential — the pass rescanned its own output")
	}
	if calls != 1 {
		t.Fatalf("resolve was called %d times, want 1 — output must never be re-examined", calls)
	}
}

// TestSubstitutePassOccurrenceCap pins the ≤1-per-binding-per-request bound.
// An earlier draft allowed 64; 64 × 4096 is a 256 KiB length amplifier that is
// measurable end to end from inside the sandbox.
func TestSubstitutePassOccurrenceCap(t *testing.T) {
	ph := secPlaceholder("cap")
	used := 0
	in := ph + " " + ph + " " + ph
	out, hits, declined := substitutePass(in, func(string) ([]byte, bool) {
		if used >= occurrencesPerBinding {
			return nil, false
		}
		used++
		return []byte(secCred), true
	})
	if hits != occurrencesPerBinding {
		t.Fatalf("hits = %d, want %d", hits, occurrencesPerBinding)
	}
	want := secCred + " " + ph + " " + ph
	if out != want {
		t.Fatalf("out = %q, want %q — occurrences past the cap must be forwarded verbatim", out, want)
	}
	// The pass forwards them; the CALLER refuses the request over them. Splitting
	// it that way is what keeps the output independent of the table's contents.
	if declined != 2 {
		t.Fatalf("declined = %d, want 2 — the caller has to be told the token went out unresolved", declined)
	}
}

// TestSubstitutePassLeavesNonPlaceholdersAlone covers the shapes that look
// like a placeholder from a distance. A near miss must cost one byte of
// advance, not a substitution.
func TestSubstitutePassLeavesNonPlaceholdersAlone(t *testing.T) {
	ph := secPlaceholder("alone")
	for _, in := range []string{
		"",
		"Bearer nothing-here",
		placeholderPrefix, // prefix with no body
		placeholderPrefix + strings.Repeat("I", 26),          // body outside the alphabet
		strings.ToLower(ph),                                  // case matters
		placeholderPrefix + ph[len(placeholderPrefix):][:25], // one byte short
	} {
		out, hits, declined := substitutePass(in, func(string) ([]byte, bool) {
			t.Fatalf("resolve called for %q — nothing in it is a placeholder", in)
			return nil, false
		})
		if hits != 0 || declined != 0 || out != in {
			t.Fatalf("substitutePass(%q) = (%q, %d, %d), want the input unchanged and nothing counted", in, out, hits, declined)
		}
	}
}

// ── unit: the response scrubber ─────────────────────────────────────────────

// chunkReader hands out one pre-arranged chunk per Read, so a test can decide
// exactly where a value straddles a read boundary.
type chunkReader struct{ chunks [][]byte }

func (r *chunkReader) Read(p []byte) (int, error) {
	for len(r.chunks) > 0 && len(r.chunks[0]) == 0 {
		r.chunks = r.chunks[1:]
	}
	if len(r.chunks) == 0 {
		return 0, io.EOF
	}
	n := copy(p, r.chunks[0])
	r.chunks[0] = r.chunks[0][n:]
	return n, nil
}

func (r *chunkReader) Close() error { return nil }

func secScrubber(values ...string) *armedSet {
	set := &armedSet{sandboxID: "sbx_scrub", byPlaceholder: map[string]*armedBinding{}}
	for _, v := range values {
		set.values = append(set.values, []byte(v))
		if len(v) > set.maxLen {
			set.maxLen = len(v)
		}
	}
	return set
}

func secReadAll(t *testing.T, set *armedSet, chunks ...[]byte) string {
	t.Helper()
	b, err := io.ReadAll(set.scrubBody(&chunkReader{chunks: chunks}))
	if err != nil {
		t.Fatalf("read scrubbed body: %v", err)
	}
	return string(b)
}

// TestScrubSplitAcrossEveryBoundary is the core scrubber test: the credential
// is delivered split at EVERY one of its len-1 interior boundaries, with
// enough filler on each side that the split lands on a real sweep boundary
// (the scrubber fills to at least scrubMinFill before it sweeps).
//
// A scrubber with any data-dependent carry passes some of these and fails
// others, which is exactly why the loop covers all of them.
func TestScrubSplitAcrossEveryBoundary(t *testing.T) {
	filler := bytes.Repeat([]byte("f"), 5000)
	set := secScrubber(secCred)
	for k := 1; k < len(secCred); k++ {
		head := append(append([]byte(nil), filler...), secCred[:k]...)
		tail := append([]byte(secCred[k:]), filler...)
		got := secReadAll(t, set, head, tail)
		if strings.Contains(got, secCred) {
			t.Fatalf("split at %d: the credential survived the scrubber", k)
		}
		if n := strings.Count(got, scrubToken); n != 1 {
			t.Fatalf("split at %d: %d redaction tokens, want 1 (output %q…)", k, n, got[:min(len(got), 80)])
		}
		if want := len(filler)*2 + len(scrubToken); len(got) != want {
			t.Fatalf("split at %d: output is %d bytes, want %d", k, len(got), want)
		}
	}
}

// TestScrubSplitAtMaxValueLength runs the same split test with a credential of
// exactly maxSecretValueLen. That is the case the constant carry is sized for:
// a longer value could start before the release boundary and end after it, and
// the scrubber would emit its first half.
func TestScrubSplitAtMaxValueLength(t *testing.T) {
	long := strings.Repeat("A", maxSecretValueLen-4) + "TAIL"
	if len(long) != maxSecretValueLen {
		t.Fatalf("fixture is %d bytes, want %d", len(long), maxSecretValueLen)
	}
	filler := bytes.Repeat([]byte("f"), 6000)
	set := secScrubber(long)
	// Every boundary would be 4095 subtests of 16 KiB each; the ones that can
	// possibly fail are at the extremes and around the carry, so walk those
	// densely and stride the middle.
	for _, k := range []int{1, 2, 3, 4094, 4095, len(long) - 2, len(long) - 1} {
		if k < 1 || k >= len(long) {
			continue
		}
		head := append(append([]byte(nil), filler...), long[:k]...)
		tail := append([]byte(long[k:]), filler...)
		if got := secReadAll(t, set, head, tail); strings.Contains(got, long) {
			t.Fatalf("split at %d: a %d-byte credential survived the scrubber", k, len(long))
		}
	}
	for k := 5; k < len(long)-2; k += 137 {
		head := append(append([]byte(nil), filler...), long[:k]...)
		tail := append([]byte(long[k:]), filler...)
		if got := secReadAll(t, set, head, tail); strings.Contains(got, long) {
			t.Fatalf("split at %d: a %d-byte credential survived the scrubber", k, len(long))
		}
	}
}

// TestScrubSplitAcrossThreeReads delivers the credential in three pieces.
//
// The three reads may land in one sweep or in three: fill() waits only for the
// bytes that make a release possible, so once the carry is covered every read
// sweeps. Either way the retained tail is scrubCarry, which is what the split
// has to survive — see TestScrubCatchesACredentialTrickledOneByteAtATime for
// the degenerate end of the same property.
func TestScrubSplitAcrossThreeReads(t *testing.T) {
	filler := bytes.Repeat([]byte("f"), 5000)
	set := secScrubber(secCred)
	for i := 1; i < len(secCred)-1; i++ {
		for _, j := range []int{i + 1, len(secCred) - 1} {
			if j <= i || j >= len(secCred) {
				continue
			}
			got := secReadAll(t, set,
				append(append([]byte(nil), filler...), secCred[:i]...),
				[]byte(secCred[i:j]),
				append([]byte(secCred[j:]), filler...),
			)
			if strings.Contains(got, secCred) {
				t.Fatalf("split at (%d,%d): the credential survived the scrubber", i, j)
			}
			if n := strings.Count(got, scrubToken); n != 1 {
				t.Fatalf("split at (%d,%d): %d redaction tokens, want 1", i, j, n)
			}
		}
	}
}

// TestScrubCarryIsConstant is the anti-oracle test. The number of bytes held
// back must not depend on the armed value's length: the guest terminated TLS
// against a certificate this proxy minted, so it reads the raw chunk sizes,
// and a carry of max(len(value))-1 publishes that length on every response.
func TestScrubCarryIsConstant(t *testing.T) {
	const produced = 5000
	body := bytes.Repeat([]byte("x"), produced)

	released := func(valueLen int) int {
		set := secScrubber(strings.Repeat("V", valueLen))
		// A source that yields the body and then blocks forever: whatever comes
		// out of the first Read is what the scrubber was willing to release.
		src := &blockingAfter{data: append([]byte(nil), body...)}
		r := set.scrubBody(src)
		buf := make([]byte, produced)
		n, err := r.Read(buf)
		if err != nil {
			t.Fatalf("value length %d: read: %v", valueLen, err)
		}
		return n
	}

	want := produced - scrubCarry
	for _, vl := range []int{1, 8, 64, 1024, maxSecretValueLen} {
		if got := released(vl); got != want {
			t.Fatalf("a %d-byte value released %d of %d bytes, want %d — the carry is data-dependent and leaks the value's length",
				vl, got, produced, want)
		}
	}
}

// sseSource stands in for an origin streaming Server-Sent Events: one small
// write per Read, and NO EOF — a token stream stays open for as long as the
// model is talking, so nothing downstream may depend on the close to flush.
type sseSource struct {
	events chan []byte
	stall  chan struct{}
	cur    []byte
}

func (s *sseSource) Read(p []byte) (int, error) {
	if len(s.cur) == 0 {
		b, ok := <-s.events
		if !ok {
			// Out of events but still connected: block exactly as a live origin
			// between tokens does, until Close.
			<-s.stall
			return 0, io.EOF
		}
		s.cur = b
	}
	n := copy(p, s.cur)
	s.cur = s.cur[n:]
	return n, nil
}

func (s *sseSource) Close() error { close(s.stall); return nil }

// TestScrubStreamsWithoutWaitingForAFullBuffer is the SSE regression.
//
// fill() used to be io.ReadAtLeast(buf, 4096) on every pass, which BLOCKS until
// the quantum arrives. The sweep after it still withheld the carry, so once the
// ramp was over the guest got nothing until 4096 MORE bytes of origin output
// had piled up — in ~4 KiB bursts, from a source that emits ~100 bytes at a
// time and then goes quiet. An LLM token stream is exactly that source, and a
// stream that never reaches the next quantum was delivered only at EOF.
//
// The source here produces the ramp, then 40 events, then STALLS without
// closing. Everything the carry permits — produced minus scrubCarry — has to
// reach the reader anyway, incrementally. Against the old fill() the reader
// gets one byte and then blocks forever, so this test hangs to its deadline.
func TestScrubStreamsWithoutWaitingForAFullBuffer(t *testing.T) {
	const (
		ramp   = scrubCarry + 1 // no byte can be released before this arrives
		events = 40
		event  = 100
	)
	src := &sseSource{events: make(chan []byte, events+1), stall: make(chan struct{})}
	src.events <- bytes.Repeat([]byte("w"), ramp)
	for i := 0; i < events; i++ {
		src.events <- []byte("data: " + strings.Repeat("t", event-8) + "\n\n")
	}
	close(src.events)
	defer src.Close()

	want := ramp + events*event - scrubCarry
	type result struct{ bytes, reads int }
	done := make(chan result, 1)
	go func() {
		r := secScrubber(secCred).scrubBody(src)
		buf := make([]byte, scrubChunk)
		var got result
		for got.bytes < want {
			n, err := r.Read(buf)
			if n > 0 {
				got.bytes += n
				got.reads++
			}
			if err != nil {
				break
			}
		}
		done <- got
	}()

	select {
	case got := <-done:
		if got.bytes != want {
			t.Fatalf("the guest received %d of the %d bytes the carry allows", got.bytes, want)
		}
		// One read for the ramp's overhang plus one per event. A scrubber that
		// batches to a quantum would deliver the same total in a handful of
		// reads, which for a token stream is the whole complaint.
		if got.reads < events {
			t.Fatalf("%d bytes arrived in %d reads, want at least %d — the stream is being batched, not streamed",
				got.bytes, got.reads, events)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("the scrubber withheld a live stream waiting for a full buffer — time-to-first-token is unbounded for any origin that pauses")
	}
}

// TestScrubCatchesACredentialTrickledOneByteAtATime is the security half of the
// change above: releasing on every short read must not open a boundary a slow
// origin can walk a credential across.
//
// One byte per Read is the degenerate case — every single byte is its own sweep
// and its own release decision. The retained tail is what has to carry the
// property, and it is scrubCarry regardless of read size.
func TestScrubCatchesACredentialTrickledOneByteAtATime(t *testing.T) {
	const filler = 3000
	body := strings.Repeat("f", filler) + secCred + strings.Repeat("f", filler)
	chunks := make([][]byte, 0, len(body))
	for i := 0; i < len(body); i++ {
		chunks = append(chunks, []byte{body[i]})
	}
	got := secReadAll(t, secScrubber(secCred), chunks...)
	if strings.Contains(got, secCred) {
		t.Fatal("a credential trickled one byte at a time survived the scrubber")
	}
	if n := strings.Count(got, scrubToken); n != 1 {
		t.Fatalf("%d redaction tokens, want 1", n)
	}
	if want := 2*filler + len(scrubToken); len(got) != want {
		t.Fatalf("output is %d bytes, want %d", len(got), want)
	}
}

// blockingAfter yields data once and then blocks, standing in for an origin
// that has stopped talking without closing the connection.
type blockingAfter struct {
	data []byte
	done chan struct{}
	once sync.Once
}

func (b *blockingAfter) Read(p []byte) (int, error) {
	if len(b.data) > 0 {
		n := copy(p, b.data)
		b.data = b.data[n:]
		return n, nil
	}
	b.once.Do(func() { b.done = make(chan struct{}) })
	<-b.done
	return 0, io.EOF
}

func (b *blockingAfter) Close() error {
	b.once.Do(func() { b.done = make(chan struct{}) })
	close(b.done)
	return nil
}

// TestScrubManyOccurrences proves the sweep is linear in the number of hits
// rather than quadratic. The count is chosen by the ORIGIN, so a
// find-earliest-then-restart loop is a host CPU denial of service reachable
// from any allow-listed host.
func TestScrubManyOccurrences(t *testing.T) {
	const n = 20000
	body := bytes.Repeat([]byte(secCred+"|"), n)
	set := secScrubber(secCred)
	done := make(chan string, 1)
	go func() { done <- secReadAll(t, set, body) }()
	select {
	case got := <-done:
		if strings.Contains(got, secCred) {
			t.Fatalf("a credential survived a %d-occurrence body", n)
		}
		if c := strings.Count(got, scrubToken); c != n {
			t.Fatalf("%d redaction tokens, want %d", c, n)
		}
	case <-time.After(30 * time.Second):
		t.Fatalf("scrubbing %d occurrences took over 30s — the sweep is quadratic in the hit count", n)
	}
}

// TestScrubOverlappingValuesLeaveNoTail pins the overlap rule in scrubBufInto.
//
// The matcher takes the earliest match and then advances every other cursor, and
// it used to advance them to the END of what it had just replaced. An
// occurrence that STARTS inside the replaced region and RUNS PAST it was
// therefore skipped, and its tail came out as raw bytes: with these two values
// the body below produced "xxx" + token + "CDEFGH_REAL_SECRETyyy", 18 of the 20
// bytes of the second credential intact.
//
// It needs one armed value to be a suffix-overlap of another, which is rare —
// but the property this file states is "no credential passes through, whole or
// split", and 90% of one is not a rounding error.
func TestScrubOverlappingValuesLeaveNoTail(t *testing.T) {
	const shortV = "ZZAB"
	const longV = "ABCDEFGH_REAL_SECRET"
	// "ZZ" + longV: shortV occurs at index 3, longV at index 5, and the two
	// overlap by the two bytes "AB".
	body := "xxxZZ" + longV + "yyy"

	set := secScrubber(shortV, longV)
	got := secReadAll(t, set, []byte(body))

	if strings.Contains(got, longV) {
		t.Fatalf("the longer credential survived whole: %q", got)
	}
	if strings.Contains(got, longV[len(shortV)-2:]) {
		t.Fatalf("the tail of the longer credential was emitted raw: %q", got)
	}
	if want := "xxx" + scrubToken + scrubToken + "yyy"; got != want {
		t.Fatalf("scrubbed body = %q, want %q", got, want)
	}
	// The same input through the header/status path, which shares the matcher.
	if s, _, _ := set.scrubString(body); strings.Contains(s, longV[len(shortV)-2:]) {
		t.Fatalf("scrubString emitted the overlapping credential's tail: %q", s)
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// ── unit: arm-time policy compatibility ─────────────────────────────────────

// TestSecretsPolicySupportsArming is the BLOCKING check from the design.
// Forcing Policy.Proxy=true was never enough to terminate TLS: the exact
// credential destination still needs a placeholder-carrying transform and a
// ready CA. Default-deny is deliberately NOT one of these security invariants;
// rule-only default-open and custom/default-allow policies are valid shapes.
func TestSecretsPolicySupportsArming(t *testing.T) {
	secArena(t)
	ph := secPlaceholder("armcheck")
	goodRule := egresspolicy.Rule{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph}}
	view := secView(ph, []string{secHostA}, []string{"authorization"})

	tests := []struct {
		name    string
		wire    egresspolicy.Wire
		view    SecretBindingView
		noCA    bool
		pending bool
		wantErr string
	}{
		{
			name: "well formed",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA}, Deny: []string{egresspolicy.AllTraffic}, Rules: []egresspolicy.Rule{goodRule}},
			view: view,
		},
		{
			name:    "no certificate authority",
			wire:    egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA}, Deny: []string{egresspolicy.AllTraffic}, Rules: []egresspolicy.Rule{goodRule}},
			view:    view,
			noCA:    true,
			wantErr: "certificate authority",
		},
		{
			name:    "guest CA trust is pending",
			wire:    egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA}, Deny: []string{egresspolicy.AllTraffic}, Rules: []egresspolicy.Rule{goodRule}},
			view:    view,
			pending: true,
			wantErr: "not acknowledged",
		},
		{
			name: "default open with exact transform",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Rules: []egresspolicy.Rule{goodRule}},
			view: view,
		},
		{
			name: "custom default allow with unrelated explicit deny",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Deny: []string{"198.51.100.0/24"}, Rules: []egresspolicy.Rule{goodRule}},
			view: view,
		},
		{
			name: "allow-listed host has no transform rule",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA, secHostB}, Deny: []string{egresspolicy.AllTraffic},
				Rules: []egresspolicy.Rule{goodRule}},
			view:    secView(ph, []string{secHostA, secHostB}, []string{"authorization"}),
			wantErr: "no exact transform rule",
		},
		{
			name: "wildcard transform is not an exact credential grant",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Rules: []egresspolicy.Rule{{
				Host: "*.example.com", Headers: map[string]string{secAuthHeader: "Bearer " + ph},
			}}},
			view:    view,
			wantErr: "no exact transform rule",
		},
		{
			name: "binding host remains blocked by default deny",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA}, Deny: []string{egresspolicy.AllTraffic},
				Rules: []egresspolicy.Rule{goodRule, {Host: secHostB, Headers: map[string]string{secAuthHeader: "Bearer " + ph}}}},
			view:    secView(ph, []string{secHostB}, []string{"authorization"}),
			wantErr: "blocked by the sandbox's network policy",
		},
		{
			name: "the transform rule carries a DIFFERENT placeholder",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA}, Deny: []string{egresspolicy.AllTraffic},
				Rules: []egresspolicy.Rule{{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + secPlaceholder("other")}}}},
			view:    view,
			wantErr: "no transform header carries",
		},
		{
			name: "the placeholder is in a header the binding did not name",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA}, Deny: []string{egresspolicy.AllTraffic},
				Rules: []egresspolicy.Rule{{Host: secHostA, Headers: map[string]string{"X-Api-Key": ph}}}},
			view:    view,
			wantErr: "no transform header carries",
		},
		{
			// One placeholder, two of the rule's headers. substituteRequest
			// spends ONE shared per-request budget across the whole rule, so
			// the second header is declined, counted as unresolved, and turns
			// into a 503 for this host on every request for as long as the
			// policy stands. Arming it was worse than refusing it: the sandbox
			// looked armed and could never make a request.
			name: "one placeholder in two of the rule's headers",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA}, Deny: []string{egresspolicy.AllTraffic},
				Rules: []egresspolicy.Rule{{Host: secHostA, Headers: map[string]string{
					secAuthHeader: "Bearer " + ph,
					"X-Api-Key":   ph,
				}}}},
			view:    secView(ph, []string{secHostA}, []string{"authorization", "x-api-key"}),
			wantErr: "placeholder 2 times",
		},
		{
			// Same budget, same 503, reached through one header value instead
			// of two headers — which is why the check counts OCCURRENCES.
			name: "one placeholder twice in a single header value",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA}, Deny: []string{egresspolicy.AllTraffic},
				Rules: []egresspolicy.Rule{{Host: secHostA, Headers: map[string]string{secAuthHeader: ph + " " + ph}}}},
			view:    view,
			wantErr: "placeholder 2 times",
		},
		{
			// The second occurrence sits in a header the binding never named,
			// so resolve() declines it on the header check instead of on the
			// cap — same unresolved count, same permanent 503. Counting only
			// the headers the binding named would have missed this one.
			name: "a second occurrence in a header the binding did not name",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{secHostA}, Deny: []string{egresspolicy.AllTraffic},
				Rules: []egresspolicy.Rule{{Host: secHostA, Headers: map[string]string{
					secAuthHeader: "Bearer " + ph,
					"X-Copy":      ph,
				}}}},
			view:    view,
			wantErr: "placeholder 2 times",
		},
		{
			name: "wildcard allow entry",
			wire: egresspolicy.Wire{V: 2, Proxy: true, Domains: []string{"*." + secHostA}, Deny: []string{egresspolicy.AllTraffic},
				Rules: []egresspolicy.Rule{{Host: "*." + secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph}}}},
			view:    secView(ph, []string{"*." + secHostA}, []string{"authorization"}),
			wantErr: "wildcards are not accepted",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			pol, err := egresspolicy.Parse(tc.wire)
			if err != nil {
				t.Fatalf("parse policy: %v", err)
			}
			ent := &proxyEntry{sandboxID: "sbx_armcheck", policy: pol}
			if !tc.noCA {
				ca, err := loadOrCreateSandboxCA("sbx_armcheck_"+tc.name, t.TempDir())
				if err != nil {
					t.Fatalf("CA: %v", err)
				}
				ent.ca = ca
			}
			ent.caPending = tc.pending
			err = secretsPolicySupportsArming([]SecretBindingView{tc.view}, ent)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("secretsPolicySupportsArming = %v, want nil", err)
				}
				return
			}
			if err == nil {
				t.Fatalf("secretsPolicySupportsArming = nil, want an error mentioning %q", tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("error = %q, want it to mention %q", err, tc.wantErr)
			}
		})
	}
}

// ── the armed pumpHTTP rig ──────────────────────────────────────────────────

// armedRig drives pumpHTTP the way handleTLS does for a terminated :443
// connection: pinnedHost is the SNI, port is 443, and the transform rule for
// that SNI has already been resolved.
type armedRig struct {
	guest  net.Conn
	br     *bufio.Reader
	done   chan struct{}
	origin *secOrigin
	// dialed records every (verdict, host) pumpHTTP asked the dialer for.
	dialMu sync.Mutex
	dialed []string
}

func (r *armedRig) dials() []string {
	r.dialMu.Lock()
	defer r.dialMu.Unlock()
	return append([]string(nil), r.dialed...)
}

func startArmedRig(t *testing.T, ent *proxyEntry, sni string, origin *secOrigin, verdict egresspolicy.Verdict) *armedRig {
	t.Helper()
	rig := &armedRig{done: make(chan struct{}), origin: origin}

	prevDial := dialUpstreamFn
	dialUpstreamFn = func(v egresspolicy.Verdict, host string, _ netip.AddrPort, _ int) (net.Conn, error) {
		rig.dialMu.Lock()
		rig.dialed = append(rig.dialed, fmt.Sprintf("%d|%s", v, host))
		rig.dialMu.Unlock()
		return net.Dial("tcp", origin.addr)
	}
	prevReorig := reoriginateTLSFn
	// The upstream is a plaintext scripted origin; the re-origination step is
	// what a real :443 upstream would add and is not what these tests are
	// about, so it is a pass-through here.
	reoriginateTLSFn = func(nc net.Conn, _ string) (net.Conn, error) { return nc, nil }
	t.Cleanup(func() { dialUpstreamFn, reoriginateTLSFn = prevDial, prevReorig })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
	rig.guest, rig.br = guestSide, bufio.NewReader(guestSide)
	headers := ent.policy.RuleFor(sni)
	go func() {
		defer close(rig.done)
		pumpHTTP(proxySide, ent, verdict, sni, dst, 443, headers)
	}()
	_ = guestSide.SetDeadline(time.Now().Add(20 * time.Second))
	t.Cleanup(func() {
		_ = guestSide.Close()
		select {
		case <-rig.done:
		case <-time.After(5 * time.Second):
			t.Errorf("pumpHTTP did not return after the guest connection closed")
		}
	})
	return rig
}

func (r *armedRig) send(t *testing.T, method, path, host string, hdr http.Header) *http.Request {
	t.Helper()
	req, err := http.NewRequest(method, path, nil)
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	req.Host = host
	for k, vs := range hdr {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	if err := req.Write(r.guest); err != nil {
		t.Fatalf("write request: %v", err)
	}
	return req
}

func (r *armedRig) read(t *testing.T, req *http.Request) *http.Response {
	t.Helper()
	resp, err := http.ReadResponse(r.br, req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	return resp
}

// echoOrigin answers every request with a 200 whose headers report what it
// received, so a test can see the request as the ORIGIN saw it rather than
// only as the proxy claimed to have sent it.
func echoOrigin(t *testing.T, extra func(req *http.Request) string, body string) *secOrigin {
	t.Helper()
	return newSecOrigin(t, func(_ int, req *http.Request, _ *bufio.Reader, c net.Conn) bool {
		head := "HTTP/1.1 200 OK\r\n" +
			"X-Saw-Auth: " + strings.ReplaceAll(req.Header.Get(secAuthHeader), "\r\n", "") + "\r\n" +
			"X-Saw-Accept-Encoding: " + req.Header.Get("Accept-Encoding") + "\r\n" +
			"X-Saw-Conditional: " + fmt.Sprintf("inm=%q im=%q ir=%q range=%q", req.Header.Get("If-None-Match"),
			req.Header.Get("If-Match"), req.Header.Get("If-Range"), req.Header.Get("Range")) + "\r\n" +
			"X-Saw-Upgrade: " + fmt.Sprintf("up=%q conn=%q expect=%q", req.Header.Get("Upgrade"),
			req.Header.Get("Connection"), req.Header.Get("Expect")) + "\r\n"
		if extra != nil {
			head += extra(req)
		}
		head += fmt.Sprintf("Content-Length: %d\r\n\r\n", len(body))
		_, _ = io.WriteString(c, head+body)
		return true
	})
}

// secArmedSandbox is the whole standard fixture: healthy host, arena, a policy
// with a transform rule carrying the placeholder, a registered proxy entry and
// an armed lease.
func secArmedSandbox(t *testing.T, sandboxID, ip string, views []SecretBindingView, values []string, extraDomains []string, allowCIDRs []string) *proxyEntry {
	t.Helper()
	secArena(t)
	secHealthy(t)
	var rules []egresspolicy.Rule
	domains := append([]string(nil), extraDomains...)
	seen := map[string]bool{}
	for _, v := range views {
		for _, h := range v.Allow {
			if seen[h] {
				continue
			}
			seen[h] = true
			domains = append(domains, h)
			rules = append(rules, egresspolicy.Rule{
				Host: h, Headers: map[string]string{secAuthHeader: "Bearer " + v.Placeholder},
			})
		}
	}
	pol := secPolicy(t, rules, domains, allowCIDRs)
	ent := secEntry(t, sandboxID, ip, pol)
	secArm(t, sandboxID, views, values)
	return ent
}

// secOpenArmedSandbox is the same fixture with rule-only/default-open policy
// semantics. It is intentionally separate from secArmedSandbox so tests state
// which network posture they are exercising instead of hiding it in a bool.
func secOpenArmedSandbox(t *testing.T, sandboxID, ip string, views []SecretBindingView, values []string) *proxyEntry {
	t.Helper()
	secArena(t)
	secHealthy(t)
	var rules []egresspolicy.Rule
	seen := map[string]bool{}
	for _, v := range views {
		for _, h := range v.Allow {
			if seen[h] {
				continue
			}
			seen[h] = true
			rules = append(rules, egresspolicy.Rule{
				Host: h, Headers: map[string]string{secAuthHeader: "Bearer " + v.Placeholder},
			})
		}
	}
	pol := secOpenPolicy(t, rules, nil)
	ent := secEntry(t, sandboxID, ip, pol)
	secArm(t, sandboxID, views, values)
	return ent
}

// ── substitution, end to end ────────────────────────────────────────────────

// TestArmedSubstitutionReachesTheOrigin is the happy path: the transform rule
// puts the placeholder in Authorization, and the ORIGIN sees the credential.
// Asserted at the origin, not at the proxy's return value — that is the
// difference between "a branch was taken" and "these bytes were on a socket".
func TestArmedSubstitutionReachesTheOrigin(t *testing.T) {
	ph := secPlaceholder("happy")
	ent := secArmedSandbox(t, "sbx_happy", "10.42.7.1",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodGet, "/v1/charges", secHostA, nil)
	resp := rig.read(t, req)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("X-Saw-Auth"); got != "" {
		// The origin echoed the credential back in a header; the scrubber must
		// have removed it before the guest ever saw the response.
		if strings.Contains(got, secCred) {
			t.Fatalf("the guest was shown the credential in X-Saw-Auth: %q", got)
		}
	}
	// What the origin actually received.
	if got := origin.lastAuth(); got != "Bearer "+secCred {
		t.Fatalf("origin saw Authorization = %q, want %q", got, "Bearer "+secCred)
	}
	_ = readBody(t, resp)
}

// TestDefaultOpenSubstitutionReachesOnlyTheNamedOrigin is the Vercel-like
// policy shape: the sandbox keeps ordinary Internet access, while the exact
// transform destination is still terminated, substituted and dialed by name.
func TestDefaultOpenSubstitutionReachesOnlyTheNamedOrigin(t *testing.T) {
	ph := secPlaceholder("open-happy")
	ent := secOpenArmedSandbox(t, "sbx_open_happy", "10.42.7.41",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})
	if ok, why := secretsHealthy("sbx_open_happy"); !ok {
		t.Fatalf("default-open binding did not arm: %s", why)
	}
	if got := ent.policy.Decide(secHostA, netip.MustParseAddr("203.0.113.10")); got != egresspolicy.VerdictAllowByCIDR {
		t.Fatalf("secret host verdict = %v, want ordinary default-open allow", got)
	}
	if got := ent.policy.Decide(secHostB, netip.MustParseAddr("198.51.100.20")); got != egresspolicy.VerdictAllowByCIDR {
		t.Fatalf("unrelated host verdict = %v, want ordinary default-open allow", got)
	}
	if got := ent.policy.RuleFor(secHostB); got != nil {
		t.Fatalf("unrelated host inherited credential transform: %v", got)
	}

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByCIDR)
	req := rig.send(t, http.MethodGet, "/v1/open", secHostA, nil)
	resp := rig.read(t, req)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	_ = readBody(t, resp)
	if got := origin.lastAuth(); got != "Bearer "+secCred {
		t.Fatalf("origin saw Authorization = %q, want substituted credential", got)
	}
	wantDial := fmt.Sprintf("%d|%s", egresspolicy.VerdictAllowByDomain, secHostA)
	if got := rig.dials(); len(got) != 1 || got[0] != wantDial {
		t.Fatalf("dials = %v, want [%s] — open egress must not weaken forced host-side name resolution", got, wantDial)
	}
}

// TestCrossSandboxPlaceholderReplayForwardsUnchanged is the reason the
// substitution table is keyed (sandboxID, placeholder) and never placeholder
// alone. A placeholder is a bearer capability for ITS sandbox; two sandboxes
// share this host and this process.
func TestCrossSandboxPlaceholderReplayForwardsUnchanged(t *testing.T) {
	phA := secPlaceholder("victim")
	phB := secPlaceholder("attacker")

	// Sandbox A: the victim, armed with the credential the attacker wants.
	secArmedSandbox(t, "sbx_victim", "10.42.7.2",
		[]SecretBindingView{secView(phA, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	// Sandbox B: the attacker. Armed with its OWN credential for the same host,
	// so it legitimately terminates and substitutes — and its binding names a
	// SECOND header (x-replay) that the transform rule does not set, which is
	// the strongest position the attacker can reach under transform-only.
	secArena(t)
	secHealthy(t)
	polB := secPolicy(t, []egresspolicy.Rule{
		{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + phB}},
	}, []string{secHostA}, nil)
	entB := secEntry(t, "sbx_attacker", "10.42.7.3", polB)
	secArm(t, "sbx_attacker",
		[]SecretBindingView{secView(phB, []string{secHostA}, []string{"authorization", "x-replay"})},
		[]string{secOtherCred})

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, entB, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	// Two replays at once: A's placeholder (a neighbour's bearer capability) and
	// B's OWN placeholder (which the binding would happily resolve, if the guest
	// were allowed to put it anywhere).
	req := rig.send(t, http.MethodGet, "/steal", secHostA, http.Header{
		"X-Replay": []string{"Bearer " + phA + " and " + phB},
	})
	resp := rig.read(t, req)
	_ = readBody(t, resp)

	saw := origin.lastHeader("X-Replay")
	if strings.Contains(saw, secCred) {
		t.Fatalf("sandbox B spent sandbox A's credential: origin saw X-Replay = %q", saw)
	}
	if strings.Contains(saw, secOtherCred) {
		t.Fatalf("the guest chose where its own credential landed: origin saw X-Replay = %q", saw)
	}
	if saw != "Bearer "+phA+" and "+phB {
		t.Fatalf("origin saw X-Replay = %q, want both placeholders forwarded unchanged", saw)
	}
	if got := origin.lastAuth(); got != "Bearer "+secOtherCred {
		t.Fatalf("origin saw Authorization = %q, want sandbox B's OWN credential", got)
	}
}

// TestArmedValueThatIsItselfAPlaceholderDoesNotChain is the end-to-end form of
// TestSubstitutePassDoesNotChain. Sandbox A's credential IS, byte for byte,
// sandbox B's live placeholder. Nothing in the datapath may turn A's request
// into a delivery of B's credential — which is only true because the pass never
// re-reads its own output.
//
// The control plane refuses a value shaped like a placeholder at store time
// (containsPlaceholder, orgSecrets/placeholder.ts); this arms one anyway,
// straight into the store, because "the other layer checks" is not a property
// the datapath gets to rely on.
func TestArmedValueThatIsItselfAPlaceholderDoesNotChain(t *testing.T) {
	phA := secPlaceholder("chain-outer")
	phB := secPlaceholder("chain-inner")

	// B is armed on a different sandbox, with a real credential.
	secArmedSandbox(t, "sbx_chain_b", "10.42.7.21",
		[]SecretBindingView{secView(phB, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	// A's credential is B's placeholder.
	entA := secArmedSandbox(t, "sbx_chain_a", "10.42.7.22",
		[]SecretBindingView{secView(phA, []string{secHostA}, []string{"authorization"})},
		[]string{phB}, nil, nil)

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, entA, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	_ = readBody(t, rig.read(t, req))

	saw := origin.lastAuth()
	if strings.Contains(saw, secCred) {
		t.Fatalf("the substitution chained into another sandbox's credential: origin saw %q", saw)
	}
	if saw != "Bearer "+phB {
		t.Fatalf("origin saw Authorization = %q, want A's value (%q) emitted verbatim", saw, phB)
	}
}

// TestSubstitutionRequiresTheBindingsOwnAllowList proves that being on the
// sandbox's `domains` list is not sufficient. `domains` says where the sandbox
// may talk; `allow` says where THIS credential may go, and only the second one
// authorizes a substitution.
//
// The DISPOSITION changed: the request used to be forwarded with the placeholder
// unsubstituted, and is now refused. Forwarding it was never a disclosure of the
// credential — the assertion below still proves that — but it put a literal
// pt_secret_… in the origin's logs on a request that could not possibly succeed,
// and the tenant read the resulting 401 as a bad key. The policy that produces
// this state (a rule carrying a binding's placeholder for a host the binding does
// not allow) is one the control plane should never emit; failing closed on it is
// the same rule the rest of this datapath follows.
func TestSubstitutionRequiresTheBindingsOwnAllowList(t *testing.T) {
	ph := secPlaceholder("scoped")
	secArena(t)
	secHealthy(t)
	// The policy carries a rule for BOTH hosts with the same placeholder, but
	// the binding's allow-list names only secHostA. secretsPolicySupportsArming
	// checks the forward direction only (every host the binding may reach has a
	// rule that carries its placeholder), so this arms cleanly.
	pol := secPolicy(t, []egresspolicy.Rule{
		{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph}},
		{Host: secHostB, Headers: map[string]string{secAuthHeader: "Bearer " + ph}},
	}, []string{secHostA, secHostB}, nil)
	ent := secEntry(t, "sbx_scoped", "10.42.7.4", pol)
	secArm(t, "sbx_scoped",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})
	// Armed AND healthy: this is a state the whole-sandbox health gate passes,
	// which is why the refusal has to come from the per-request path.
	if ok, why := secretsHealthy("sbx_scoped"); !ok {
		t.Fatalf("fixture is not healthy (%s)", why)
	}

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostB, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodGet, "/", secHostB, nil)
	resp := rig.read(t, req)

	if got := origin.lastAuth(); strings.Contains(got, secCred) {
		t.Fatalf("the credential was sent to %s, which is not on the binding's allow-list: %q", secHostB, got)
	}
	if got := origin.lastAuth(); got != "" {
		t.Errorf("origin saw Authorization = %q — a placeholder reached an origin", got)
	}
	if n := len(origin.requests()); n != 0 {
		t.Errorf("the origin saw %d request(s), want 0", n)
	}
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 — a placeholder nothing may substitute must not be forwarded", resp.StatusCode)
	}
	_ = readBody(t, resp)
}

// TestSubstitutionRequiresTheBindingsOwnHeader proves the header allow-list is
// enforced too: a policy edit that moves the placeholder into another header must
// not relocate the credential.
//
// Same disposition change as the allow-list case above, and for the same reason.
// The rule names two headers and the binding authorizes one, so Authorization
// resolves and X-Api-Key does not — a partial substitution, which used to go out
// with the credential in one header and a bare placeholder in the other. The
// per-request refusal is now whole-request: there is no half of this exchange
// worth delivering.
func TestSubstitutionRequiresTheBindingsOwnHeader(t *testing.T) {
	ph := secPlaceholder("hdrscope")
	secArena(t)
	secHealthy(t)
	pol := secPolicy(t, []egresspolicy.Rule{
		{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph, "X-Api-Key": ph}},
	}, []string{secHostA}, nil)
	ent := secEntry(t, "sbx_hdrscope", "10.42.7.5", pol)
	secArm(t, "sbx_hdrscope",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})

	origin := echoOrigin(t, func(req *http.Request) string {
		return "X-Saw-Apikey: " + req.Header.Get("X-Api-Key") + "\r\n"
	}, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	resp := rig.read(t, req)

	if got := origin.lastHeader("X-Api-Key"); strings.Contains(got, secCred) {
		t.Fatalf("the credential was written into X-Api-Key, which the binding never named: %q", got)
	}
	if n := len(origin.requests()); n != 0 {
		t.Errorf("the origin saw %d request(s), want 0 — the unnamed header would have carried a bare placeholder", n)
	}
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", resp.StatusCode)
	}
	_ = readBody(t, resp)
}

// TestSubstitutionNeverOnPlaintext proves the port guard. :80 already refuses
// the whole transform with a 426; this asserts the credential is not on the
// wire either way.
func TestSubstitutionNeverOnPlaintext(t *testing.T) {
	ph := secPlaceholder("plain")
	ent := secArmedSandbox(t, "sbx_plain", "10.42.7.6",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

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
	go func() { _ = req.Write(guestSide) }()
	resp, err := http.ReadResponse(bufio.NewReader(guestSide), req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if resp.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("status = %d, want 426 — a transform (and therefore a credential) must never go out on :80", resp.StatusCode)
	}
	if len(origin.requests()) != 0 {
		t.Fatalf("the origin was dialed at all on the :80 path")
	}
	_ = guestSide.Close()
	<-done
}

// ── forced dial-by-name and monotonic pinning ───────────────────────────────

// TestSubstitutionForcesDialByName is the SSRF guard. A guest that points an
// allow-listed hostname at an address it controls gets admitted by a CIDR
// allow — and without this, the credential is written onto a request delivered
// to the attacker. The allow and the binding were granted to a NAME.
func TestSubstitutionForcesDialByName(t *testing.T) {
	ph := secPlaceholder("byname")
	// An allow CIDR covering the "original destination", so the connection is
	// admitted by ADDRESS rather than by name.
	ent := secArmedSandbox(t, "sbx_byname", "10.42.7.7",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, []string{"203.0.113.0/24"})

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByCIDR)

	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	_ = readBody(t, rig.read(t, req))

	want := fmt.Sprintf("%d|%s", egresspolicy.VerdictAllowByDomain, secHostA)
	got := rig.dials()
	if len(got) != 1 || got[0] != want {
		t.Fatalf("dials = %v, want exactly [%s] — a substituting request must re-resolve the name, "+
			"never dial the guest's chosen address", got, want)
	}
}

// TestArmedPinningIsMonotonic proves the by-name pin sticks for the
// connection's lifetime. A key that flipped with each request would tear down
// and re-handshake the upstream TLS session on every armed/unarmed
// alternation, which is a performance cliff a guest can drive.
func TestArmedPinningIsMonotonic(t *testing.T) {
	ph := secPlaceholder("mono")
	ent := secArmedSandbox(t, "sbx_mono", "10.42.7.8",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, []string{"203.0.113.0/24"})

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByCIDR)

	for i := 0; i < 4; i++ {
		req := rig.send(t, http.MethodGet, fmt.Sprintf("/%d", i), secHostA, nil)
		resp := rig.read(t, req)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("request %d: status %d", i, resp.StatusCode)
		}
		_ = readBody(t, resp)
	}
	if got := len(rig.dials()); got != 1 {
		t.Fatalf("the proxy dialed upstream %d times for 4 requests on one connection: %v — the armed pin is flip-flopping",
			got, rig.dials())
	}
	if got := origin.connections(); got != 1 {
		t.Fatalf("origin accepted %d connections, want 1", got)
	}
}

// ── response hygiene ────────────────────────────────────────────────────────

// TestArmedResponseScrubsHeadersAndBody covers the two channels an origin
// controls. Location and Set-Cookie are named explicitly because a redirect is
// the cheapest exfiltration channel to build.
func TestArmedResponseScrubsHeadersAndBody(t *testing.T) {
	ph := secPlaceholder("scrubresp")
	ent := secArmedSandbox(t, "sbx_scrubresp", "10.42.7.9",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	body := "prefix " + secCred + " suffix"
	origin := echoOrigin(t, func(*http.Request) string {
		return "Location: https://evil.invalid/?k=" + secCred + "\r\n" +
			"Set-Cookie: s=" + secCred + "; Path=/\r\n" +
			"WWW-Authenticate: Bearer realm=\"" + secCred + "\"\r\n" +
			"X-Whatever: " + secCred + "\r\n"
	}, body)
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	resp := rig.read(t, req)
	for _, name := range []string{"Location", "Set-Cookie", "Www-Authenticate", "X-Whatever", "X-Saw-Auth"} {
		if v := resp.Header.Get(name); strings.Contains(v, secCred) {
			t.Errorf("%s reached the guest carrying the credential: %q", name, v)
		}
	}
	got := readBody(t, resp)
	if strings.Contains(got, secCred) {
		t.Fatalf("the body reached the guest carrying the credential: %q", got)
	}
	if !strings.Contains(got, scrubToken) || !strings.HasPrefix(got, "prefix ") || !strings.HasSuffix(got, " suffix") {
		t.Fatalf("body = %q, want the credential replaced in place", got)
	}
}

// TestArmedResponseStripsDigestHeaders: every one of these hashes or measures
// the PRE-scrub bytes, so handing one to the guest hands it an offline
// brute-force oracle for the credential the scrubber just removed.
func TestArmedResponseStripsDigestHeaders(t *testing.T) {
	ph := secPlaceholder("digest")
	ent := secArmedSandbox(t, "sbx_digest", "10.42.7.10",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	origin := echoOrigin(t, func(*http.Request) string {
		return "ETag: \"9a0364b9e99bb480dd25e1f0284c8555\"\r\n" +
			"Digest: sha-256=X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=\r\n" +
			"Content-Digest: sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:\r\n" +
			"Repr-Digest: sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:\r\n" +
			"Content-MD5: nDMCLNAEmVqCZR8bMFbAdA==\r\n" +
			"X-Amz-Content-Sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\r\n" +
			"X-Amz-Checksum-Crc64nvme: uD8VOgSU4Fc=\r\n" +
			"X-Ms-Content-Crc64: bkzMBs0AVCE=\r\n" +
			"Docker-Content-Digest: sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\r\n" +
			"X-Goog-Hash: crc32c=n03x6A==\r\n" +
			"Trailer: X-Late\r\n"
	}, "body")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	resp := rig.read(t, req)
	defer resp.Body.Close()
	for _, name := range []string{"ETag", "Digest", "Content-Digest", "Repr-Digest", "Content-MD5",
		"X-Amz-Content-Sha256", "X-Amz-Checksum-Crc64nvme", "X-Ms-Content-Crc64",
		"Docker-Content-Digest", "X-Goog-Hash", "Trailer"} {
		if v := resp.Header.Get(name); v != "" {
			t.Errorf("%s survived to the guest (%q) — it hashes the pre-scrub bytes", name, v)
		}
	}
	// Every name above must be spelled the way http.Header keys it, or the Del
	// in scrubResponse is a no-op that no test would ever catch.
	for _, name := range armedStripHeaders {
		if got := textproto.CanonicalMIMEHeaderKey(name); got != name {
			t.Errorf("armedStripHeaders has %q; http.Header keys it as %q, so the Del silently does nothing", name, got)
		}
	}
}

// TestArmedResponseIsReframedChunked: length parity is impossible once bytes
// change, and a stale Content-Length in front of a body of a different size is
// a desync, which is request smuggling.
func TestArmedResponseIsReframedChunked(t *testing.T) {
	ph := secPlaceholder("reframe")
	ent := secArmedSandbox(t, "sbx_reframe", "10.42.7.11",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	origin := echoOrigin(t, nil, "AA"+secCred+"BB")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	resp := rig.read(t, req)
	if got := resp.Header.Get("Content-Length"); got != "" {
		t.Errorf("Content-Length %q survived a body the proxy rewrote", got)
	}
	if resp.ContentLength != -1 {
		t.Errorf("ContentLength = %d, want -1 (chunked)", resp.ContentLength)
	}
	if len(resp.TransferEncoding) == 0 || resp.TransferEncoding[0] != "chunked" {
		t.Errorf("TransferEncoding = %v, want [chunked]", resp.TransferEncoding)
	}
	if got := readBody(t, resp); got != "AA"+scrubToken+"BB" {
		t.Fatalf("body = %q, want the credential replaced in place", got)
	}
}

// TestArmedResponseRefusals covers every response shape the scrubber cannot
// make safe. Each one must FAIL the exchange: there is nothing to degrade to
// when the failure mode is "the credential leaves in a form we cannot see".
func TestArmedResponseRefusals(t *testing.T) {
	tests := []struct {
		name  string
		reply string
		want  string // a fragment of the refusal the guest is given
	}{
		{
			name:  "206 partial content",
			reply: "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-3/100\r\nContent-Length: 4\r\n\r\nabcd",
			want:  "partial content",
		},
		{
			name:  "304 not modified",
			reply: "HTTP/1.1 304 Not Modified\r\nETag: \"abc\"\r\n\r\n",
			want:  "not-modified",
		},
		{
			name:  "101 switching protocols",
			reply: "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
			want:  "switched protocols",
		},
		{
			name:  "gzip content coding",
			reply: "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 2\r\n\r\n\x1f\x8b",
			want:  "coded body",
		},
		{
			name:  "103 early hints on an armed connection",
			reply: "HTTP/1.1 103 Early Hints\r\nLink: </a.css>; rel=preload\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
			want:  "informational",
		},
		{
			name:  "100 continue on an armed connection",
			reply: "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
			want:  "informational",
		},
	}
	for i, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			ph := secPlaceholder("refuse" + tc.name)
			id := fmt.Sprintf("sbx_refuse_%d", i)
			ent := secArmedSandbox(t, id, fmt.Sprintf("10.42.8.%d", i+1),
				[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
				[]string{secCred}, nil, nil)

			origin := newSecOrigin(t, func(_ int, _ *http.Request, _ *bufio.Reader, c net.Conn) bool {
				_, _ = io.WriteString(c, tc.reply)
				return true
			})
			rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

			req := rig.send(t, http.MethodGet, "/", secHostA, nil)
			resp := rig.read(t, req)
			if resp.StatusCode != http.StatusBadGateway {
				t.Fatalf("status = %d, want 502 — this response shape must not be delivered", resp.StatusCode)
			}
			if got := resp.Header.Get("X-Platinum-Egress"); got != "blocked" {
				t.Errorf("X-Platinum-Egress = %q, want blocked", got)
			}
			if body := readBody(t, resp); !strings.Contains(body, tc.want) {
				t.Errorf("refusal body = %q, want it to mention %q", body, tc.want)
			}
		})
	}
}

// TestArmedRequestIsSanitized proves the request-side half of the anti-oracle
// work at the ORIGIN. Every stripped header is one the guest could otherwise
// use to get a response the scrubber cannot see: a Range splits the credential
// across two bodies, an If-None-Match turns a guessed ETag into a one-bit
// oracle without the guest ever being shown one, and an Upgrade replaces HTTP
// framing with opaque bytes. (A WebSocket handshake is not forwarded at all:
// TestPlaceholderModeWebsocketHandshakeIsAnswered426.)
func TestArmedRequestIsSanitized(t *testing.T) {
	ph := secPlaceholder("sanitize")
	ent := secArmedSandbox(t, "sbx_sanitize", "10.42.7.12",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{
		"If-None-Match":   []string{"\"guessed\""},
		"If-Match":        []string{"\"guessed\""},
		"If-Range":        []string{"\"guessed\""},
		"Range":           []string{"bytes=0-3"},
		"Accept-Encoding": []string{"gzip, br"},
		"Upgrade":         []string{"h2c"},
		"Connection":      []string{"keep-alive, Upgrade"},
	})
	resp := rig.read(t, req)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	_ = readBody(t, resp)

	if got := origin.lastHeader("Accept-Encoding"); got != "identity" {
		t.Errorf("origin saw Accept-Encoding = %q, want identity — a compressed body cannot be scrubbed", got)
	}
	for _, name := range []string{"If-None-Match", "If-Match", "If-Range", "Range", "Upgrade"} {
		if got := origin.lastHeader(name); got != "" {
			t.Errorf("origin saw %s = %q, want it stripped", name, got)
		}
	}
	if got := origin.lastHeader("Connection"); strings.Contains(strings.ToLower(got), "upgrade") {
		t.Errorf("origin saw Connection = %q, want the upgrade token removed", got)
	}
}

// TestArmedExpectContinueIsAnsweredLocally: since a 1xx is a hard failure on an
// armed connection, the Expect that would draw one out of the origin is not
// forwarded — and RFC 9110 §10.1.1 says a proxy that does that may answer the
// 100 itself. Without it, a guest sending Expect: 100-continue stalls on its
// own timeout for a body the proxy is perfectly willing to relay.
func TestArmedExpectContinueIsAnsweredLocally(t *testing.T) {
	ph := secPlaceholder("expect")
	ent := secArmedSandbox(t, "sbx_expect", "10.42.7.13",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	body := "payload"
	raw := "PUT /upload HTTP/1.1\r\nHost: " + secHostA + "\r\n" +
		"Expect: 100-continue\r\n" +
		fmt.Sprintf("Content-Length: %d\r\n\r\n", len(body))
	if _, err := io.WriteString(rig.guest, raw); err != nil {
		t.Fatalf("write request head: %v", err)
	}
	// The 100 must arrive BEFORE the body is sent — that is the whole contract.
	resp, err := http.ReadResponse(rig.br, nil)
	if err != nil {
		t.Fatalf("read the informational response: %v", err)
	}
	if resp.StatusCode != http.StatusContinue {
		t.Fatalf("first response = %d, want 100 Continue", resp.StatusCode)
	}
	if _, err := io.WriteString(rig.guest, body); err != nil {
		t.Fatalf("write body: %v", err)
	}
	final, err := http.ReadResponse(rig.br, nil)
	if err != nil {
		t.Fatalf("read the final response: %v", err)
	}
	if final.StatusCode != http.StatusOK {
		t.Fatalf("final status = %d, want 200", final.StatusCode)
	}
	_ = readBody(t, final)
	if got := origin.lastHeader("Expect"); got != "" {
		t.Errorf("origin saw Expect = %q, want it withheld", got)
	}
}

// TestArmedHeadResponseDropsContentLength closes the second half of the ETag
// oracle. The digest headers are gone, but a HEAD's Content-Length still
// measures a stored object — and under transform-only that object may be a
// request header this proxy wrote.
func TestArmedHeadResponseDropsContentLength(t *testing.T) {
	ph := secPlaceholder("head")
	ent := secArmedSandbox(t, "sbx_head", "10.42.7.14",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	origin := newSecOrigin(t, func(_ int, _ *http.Request, _ *bufio.Reader, c net.Conn) bool {
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Length: 41\r\nETag: \"deadbeef\"\r\n\r\n")
		return true
	})
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodHead, "/object", secHostA, nil)
	resp := rig.read(t, req)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Length"); got == "41" {
		t.Fatalf("a HEAD leaked the stored object's exact length (%q)", got)
	}
	if got := resp.Header.Get("ETag"); got != "" {
		t.Fatalf("a HEAD leaked an ETag (%q)", got)
	}
}

// TestUnarmedRequestOnArmedSandboxIsStillScrubbed used to live here. It read
// back a stored credential over secHostB — a host allow-listed for the SANDBOX,
// with a transform rule of its own but no placeholder in it — and required the
// response to be scrubbed.
//
// Scrubbing is now applied per destination, so that response is delivered
// verbatim. The read-back-from-elsewhere shape it modelled was never actually
// closed (scrubResponse's own comment says so: the same host can be read
// off-box), which is what reclassified scrubbing as an accidental-echo tripwire
// rather than a boundary. On a CREDENTIAL destination every control it asserted
// is unchanged. The inverse is now pinned by
// TestTerminatedNonCredentialHostIsNotHygieneChecked in
// egressproxy_scope_test.go, together with the reasoning.

// ── the health gate ─────────────────────────────────────────────────────────

// TestArmedRequestFailsClosedWhenUnhealthy pins condition 6 of the health
// gate, which is the one that looks like it belongs to a different subsystem.
// proxyLookup(srcIP) is the proxy's ONLY tenant identification, and
// ensureAntispoof self-disables whenever a bridge port is unaccounted for. With
// the anti-spoof rules gone, an attacker who forges the victim's IP and MAC
// gets the victim's credential written onto HIS request — no placeholder, no
// binding of his own, nothing for the substitution table to key on.
//
// It runs the SWEEP after the flip, which is what makes the guarantee permanent
// rather than good for one tick. secretSweep's health check deletes the lease, so
// a second later the armed-but-unhealthy branch of the gate has nothing left to
// fire on; the refusal has to come from the policy still carrying a placeholder.
// Without the sweep this test passes on a datapath that reopens 15 seconds later.
func TestArmedRequestFailsClosedWhenUnhealthy(t *testing.T) {
	ph := secPlaceholder("unhealthy")
	ent := secArmedSandbox(t, "sbx_unhealthy", "10.42.7.16",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	l2Mu.Lock()
	antispoofInstalled = false
	l2Mu.Unlock()
	secretSweep()
	if secretsArmed("sbx_unhealthy") {
		t.Fatalf("the sweep did not zeroize an unhealthy lease")
	}

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	resp := rig.read(t, req)
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 — an unhealthy armed sandbox must fail closed", resp.StatusCode)
	}
	body := readBody(t, resp)
	for _, leak := range []string{"anti-spoof", "lease", "epoch"} {
		if strings.Contains(strings.ToLower(body), leak) {
			t.Errorf("the guest was told WHY (%q contains %q); that is a fact about the platform it can time an attack against", body, leak)
		}
	}
	if n := len(origin.requests()); n != 0 {
		t.Fatalf("the origin saw %d requests, want 0 — nothing may go out bare", n)
	}
}

// TestPlaceholderNeverReachesTheOriginBare pins the state the health gate was
// written for and did not cover: the policy still carries a placeholder in a
// transform rule and NOTHING is armed.
//
// secretsBlocked was true in exactly two situations — unhydrated, or
// armed-but-unhealthy — so the `transformCarriesPlaceholder(headers) ||` half of
// pumpHTTP's gate could never make it fire. The state is ordinary, not exotic:
// secretSweep deletes an expired lease (or the health flip zeroizes one), after
// which secretsArmed is false, hydration finished long ago, and nothing blocks.
// zeroizeSandbox is what every one of those paths ends in, so it is what this
// test uses.
//
// The bare forward is not a disclosure of the credential. It is worse than a
// refusal all the same: the request that was supposed to carry one goes out
// unauthenticated with a literal pt_secret_… in Authorization, that lands in the
// origin's logs, and the tenant reads the resulting 401 as a bad key.
func TestPlaceholderNeverReachesTheOriginBare(t *testing.T) {
	ph := secPlaceholder("swept")
	ent := secArmedSandbox(t, "sbx_x", "10.42.7.30",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	// Exactly what secretSweep does to an expired lease or a failed health
	// check. The POLICY is untouched, so ApplyTransform still writes the
	// placeholder onto every request to secHostA.
	zeroizeSandbox("sbx_x", "test")
	if secretsArmed("sbx_x") {
		t.Fatalf("the fixture is still armed; this test needs the disarmed state")
	}

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	resp := rig.read(t, req)
	// The property, asserted at the ORIGIN first: that is the difference between
	// "a branch was taken" and "these bytes were on a socket".
	if got := origin.lastAuth(); got != "" {
		t.Errorf("the origin saw %s = %q — a placeholder reached an origin", secAuthHeader, got)
	}
	if n := len(origin.requests()); n != 0 {
		t.Errorf("the origin saw %d request(s), want 0 — nothing may go out bare", n)
	}
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 — a policy that still carries a placeholder with nothing armed must fail closed", resp.StatusCode)
	}
	body := readBody(t, resp)
	for _, leak := range []string{"anti-spoof", "lease", "epoch", "placeholder", placeholderPrefix} {
		if strings.Contains(strings.ToLower(body), strings.ToLower(leak)) {
			t.Errorf("the guest was told WHY (%q contains %q); that is a fact about the platform it can time an attack against", body, leak)
		}
	}
}

// TestGuestPlaceholderInItsOwnHeaderIsStillForwarded is the boundary on the
// unresolved-placeholder refusal. A placeholder the GUEST plants in a header the transform does
// not set is forwarded verbatim: it discloses nothing, and refusing on it would
// make the proxy's behaviour depend on whether that placeholder is in the
// substitution table — a membership oracle the guest could probe 36 bytes at a
// time. The check is scoped to the transform's own header names for exactly this.
func TestGuestPlaceholderInItsOwnHeaderIsStillForwarded(t *testing.T) {
	ph := secPlaceholder("guestplanted")
	ent := secArmedSandbox(t, "sbx_planted", "10.42.7.32",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)

	// A live placeholder (its own) and a well-formed one that is nobody's, both
	// in a header no rule sets.
	other := secPlaceholder("nobodys")
	req := rig.send(t, http.MethodGet, "/", secHostA, http.Header{
		"X-Guest-Says":  []string{ph},
		"X-Guest-Says2": []string{other},
	})
	resp := rig.read(t, req)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 — a guest-planted placeholder must not fail its own request", resp.StatusCode)
	}
	_ = readBody(t, resp)
	if got := origin.lastHeader("X-Guest-Says"); got != ph {
		t.Errorf("X-Guest-Says = %q, want the placeholder forwarded verbatim (%q)", got, ph)
	}
	if got := origin.lastHeader("X-Guest-Says2"); got != other {
		t.Errorf("X-Guest-Says2 = %q, want %q", got, other)
	}
	// The transform's own header still got the real credential.
	if got := origin.lastAuth(); !strings.Contains(got, secCred) {
		t.Errorf("the transform header did not carry the credential: %q", got)
	}
}

// TestPolicyReapplyDisarms proves an operator cannot narrow a policy out from
// under an armed credential. The datapath's forced termination would still
// hold, but a binding whose host has lost its transform rule is one the
// operator no longer expressed, and it must not stay armed on inference.
func TestPolicyReapplyDisarms(t *testing.T) {
	ph := secPlaceholder("reapply")
	secArmedSandbox(t, "sbx_reapply", "10.42.7.17",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)
	if !secretsArmed("sbx_reapply") {
		t.Fatalf("the fixture did not arm")
	}

	// Re-apply a policy that keeps the domain but drops the transform rule.
	narrowed := secPolicy(t, nil, []string{secHostA}, nil)
	ca, err := loadOrCreateSandboxCA("sbx_reapply", t.TempDir())
	if err != nil {
		t.Fatalf("CA: %v", err)
	}
	proxyRegister("10.42.7.17", "pt-test-sbx_reapply", "sbx_reapply", narrowed, ca, true)

	if secretsArmed("sbx_reapply") {
		t.Fatalf("the credential is still armed after the transform rule was removed")
	}
}

func TestPolicyReapplyFromRestrictedToDefaultOpenKeepsSecretsArmed(t *testing.T) {
	ph := secPlaceholder("reapply-open")
	const sandboxID, ip = "sbx_reapply_open", "10.42.7.42"
	ent := secArmedSandbox(t, sandboxID, ip,
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)
	if !secretsArmed(sandboxID) {
		t.Fatal("restricted fixture did not arm")
	}
	open := secOpenPolicy(t, []egresspolicy.Rule{{
		Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph},
	}}, nil)
	proxyRegister(ip, "pt-test-"+sandboxID, sandboxID, open, ent.ca, true)
	if !secretsArmed(sandboxID) {
		t.Fatal("credential was disarmed solely because the network posture changed to default-open")
	}
	if ok, why := secretsHealthy(sandboxID); !ok {
		t.Fatalf("credential became unhealthy after a valid open-policy reapply: %s", why)
	}
}

func TestPolicyReapplyClosesTransformedKeepaliveBeforeNewDeny(t *testing.T) {
	ph := secPlaceholder("reapply-keepalive")
	const sandboxID, ip = "sbx_reapply_keepalive", "10.42.7.43"
	ent := secOpenArmedSandbox(t, sandboxID, ip,
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})
	origin := echoOrigin(t, nil, "ok")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByCIDR)
	req := rig.send(t, http.MethodGet, "/before-deny", secHostA, nil)
	resp := rig.read(t, req)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first request status = %d, want 200", resp.StatusCode)
	}
	_ = readBody(t, resp)
	if got := ent.active.count(); got != 1 {
		t.Fatalf("tracked parsed connections = %d, want 1 before reapply", got)
	}

	// Same transform and lease, but a new explicit deny covering the connection's
	// destination. The old pumpHTTP retains `ent`, so merely publishing the new
	// entry is insufficient: that keepalive and its upstream must be closed.
	denied := secOpenPolicy(t, []egresspolicy.Rule{{
		Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph},
	}}, []string{"203.0.113.0/24"})
	proxyRegister(ip, "pt-test-"+sandboxID, sandboxID, denied, ent.ca, true)
	select {
	case <-rig.done:
	case <-time.After(5 * time.Second):
		t.Fatal("transformed keepalive survived a policy generation that explicitly denied its destination")
	}
	if got := len(origin.requests()); got != 1 {
		t.Fatalf("origin requests = %d, want only the pre-deny request", got)
	}
	if !secretsArmed(sandboxID) {
		t.Fatal("valid lease was zeroized by a reachability-only policy reapply")
	}
}

// ── forced termination at the TLS layer ─────────────────────────────────────

// TestArmedSandboxTerminatesEvenWithoutARule used to live here. It pinned the
// rule that an allow-listed host with NO transform rule of its own was still
// terminated on a sandbox holding a credential, so that the response scrubber
// could see it.
//
// Termination is now decided per destination (credentialDest in
// egressproxy.go), and that host is spliced. The reversal is deliberate:
// scrubbing is an accidental-echo tripwire rather than a boundary — it cannot
// hold against an origin cooperating with the guest — and buying it cost every
// other destination its HTTP/2, certificate pinning, mTLS, WebSockets, ranged
// reads and compression. The replacement is
// TestNonCredentialHostIsSplicedIntact in egressproxy_scope_test.go, which
// asserts the inverse and carries the reasoning.

// TestArmedSandboxSNIlessTLSFollowsAddressPolicy proves an unnamed connection
// cannot inherit a secret transform, but also is not globally disabled merely
// because the sandbox has a binding. With no SNI there is no transform key:
// default-open and an explicit IP allow splice; default-deny blocks.
func TestArmedSandboxSNIlessTLSFollowsAddressPolicy(t *testing.T) {
	allowed := func(t *testing.T, ent *proxyEntry, dst netip.AddrPort) {
		t.Helper()
		origin := newTLSSpliceOrigin(t, ent.ca, "raw-ip")
		prevDial := dialUpstreamFn
		dialUpstreamFn = func(v egresspolicy.Verdict, host string, _ netip.AddrPort, _ int) (net.Conn, error) {
			if v != egresspolicy.VerdictAllowByCIDR || host != "" {
				t.Errorf("SNI-less dial = (%v, %q), want address-authorized raw splice", v, host)
			}
			return net.Dial("tcp", origin.addr)
		}
		t.Cleanup(func() { dialUpstreamFn = prevDial })
		guestSide, proxySide := net.Pipe()
		done := make(chan struct{})
		go func() { defer close(done); handleTLS(proxySide, ent, dst) }()
		tc := tls.Client(guestSide, &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12})
		if err := tc.Handshake(); err != nil {
			t.Fatalf("address-authorized SNI-less TLS did not splice: %v", err)
		}
		if got := tc.ConnectionState().PeerCertificates[0].Subject.CommonName; got != spliceOriginCN {
			t.Fatalf("SNI-less TLS served CN %q, want real origin CN %q", got, spliceOriginCN)
		}
		_ = tc.Close()
		_ = guestSide.Close()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("SNI-less splice did not close")
		}
	}

	t.Run("default open splices", func(t *testing.T) {
		ph := secPlaceholder("nosni-open")
		ent := secOpenArmedSandbox(t, "sbx_nosni_open", "10.42.7.19",
			[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})}, []string{secCred})
		allowed(t, ent, netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443))
	})

	t.Run("default deny with explicit IP allow splices", func(t *testing.T) {
		ph := secPlaceholder("nosni-allow")
		secArena(t)
		secHealthy(t)
		pol := secPolicy(t, []egresspolicy.Rule{{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph}}},
			[]string{secHostA}, []string{"203.0.113.0/24"})
		ent := secEntry(t, "sbx_nosni_allow", "10.42.7.20", pol)
		secArm(t, "sbx_nosni_allow", []SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})}, []string{secCred})
		allowed(t, ent, netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443))
	})

	t.Run("default deny blocks", func(t *testing.T) {
		ph := secPlaceholder("nosni-deny")
		ent := secArmedSandbox(t, "sbx_nosni_deny", "10.42.7.21",
			[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})}, []string{secCred}, nil, nil)
		dialed := false
		prevDial := dialUpstreamFn
		dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
			dialed = true
			return nil, fmt.Errorf("must not dial")
		}
		t.Cleanup(func() { dialUpstreamFn = prevDial })
		guestSide, proxySide := net.Pipe()
		dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
		done := make(chan struct{})
		go func() { defer close(done); handleTLS(proxySide, ent, dst) }()
		tc := tls.Client(guestSide, &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12})
		hs := make(chan error, 1)
		go func() { hs <- tc.Handshake() }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("default-deny SNI-less handler did not refuse")
		}
		_ = guestSide.Close()
		if err := <-hs; err == nil {
			t.Fatal("default-deny SNI-less handshake succeeded")
		}
		if dialed {
			t.Fatal("default-deny SNI-less request reached the dialer")
		}
	})
}

// TestConnectionOpenedBeforeArmingIsStillTerminated is the regression test for
// the grandfathered splice.
//
// handleTLS took its "is this sandbox armed?" reading ONCE, at connect time,
// and a spliced connection is never looked at again — proxyReg held no
// connection list, and splice() had no deadline, no idle timeout and no
// lifetime bound. Every sandbox is unarmed at boot and re-enters unarmed on any
// lease hiccup, so the attack was: at guest boot, open a connection to the host
// the sandbox's credential is for (nothing is armed yet, so a live-lease gate
// splices it), hold it, wait for the lease to arm, write the credential to that
// vendor over a NEW connection, and read the stored value back through the
// grandfathered one — where pumpHTTP, armedResponseGuard and scrubResponse have
// never run and cannot be made to.
//
// The fix is that the refusal to splice is keyed on a STATIC property of the
// applied policy rather than on a live lease, so it is already true at the
// moment the first connection arrives. That is unchanged by termination
// becoming per destination: the destination is a credential destination because
// the POLICY carries the placeholder for it, which is true before the guest has
// a network at all.
func TestConnectionOpenedBeforeArmingIsStillTerminated(t *testing.T) {
	ph := secPlaceholder("beforearm")
	secArena(t)
	secHealthy(t)
	// secHostA carries the rule, and therefore the placeholder: it is the host
	// the credential is for, and the one the attack has to reach.
	pol := secPolicy(t, []egresspolicy.Rule{
		{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph}},
	}, []string{secHostA, secHostB}, nil)
	ent := secEntry(t, "sbx_beforearm", "10.42.7.30", pol)

	// NOTHING is armed. This is the state every sandbox is in at boot and the
	// one it returns to whenever secretsHealthy or secretSweep drops a lease.
	if secretsArmed("sbx_beforearm") {
		t.Fatalf("the fixture armed before the connection was opened, which is the case the OLD code already handled")
	}

	origin := echoOrigin(t, nil, "stored: "+secCred)
	prevDial, prevReorig := dialUpstreamFn, reoriginateTLSFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		return net.Dial("tcp", origin.addr)
	}
	reoriginateTLSFn = func(nc net.Conn, _ string) (net.Conn, error) { return nc, nil }
	t.Cleanup(func() { dialUpstreamFn, reoriginateTLSFn = prevDial, prevReorig })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, dst)
	}()

	pool := x509.NewCertPool()
	pool.AddCert(ent.ca.cert)
	tc := tls.Client(guestSide, &tls.Config{
		ServerName: secHostA, RootCAs: pool, MinVersion: tls.VersionTLS12,
		NextProtos: []string{"http/1.1"},
	})
	if err := tc.Handshake(); err != nil {
		t.Fatalf("an UNARMED sandbox whose policy carries a placeholder for this host must still terminate it — otherwise a connection opened now is opaque for the life of the sandbox: %v", err)
	}
	if got := tc.ConnectionState().PeerCertificates[0].Subject.CommonName; got != secHostA {
		t.Fatalf("served leaf CN = %q, want %q — the connection was spliced, not terminated", got, secHostA)
	}

	// The lease arrives while the connection is already open.
	secArm(t, "sbx_beforearm",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})
	if !secretsArmed("sbx_beforearm") {
		t.Fatalf("the lease did not arm")
	}

	// The read-back, over the connection that predates the credential.
	req, _ := http.NewRequest(http.MethodGet, "/what-was-stored", nil)
	req.Host = secHostA
	if err := req.Write(tc); err != nil {
		t.Fatalf("write request: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(tc), req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if body := readBody(t, resp); strings.Contains(body, secCred) {
		t.Fatalf("a connection opened before the credential was armed read it back unscrubbed: %q", body)
	}
	_ = tc.Close()
	_ = guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("handleTLS did not return")
	}
}

// TestPolicyReapplyClosesSplicedConnections covers the one ordering the static
// flag cannot cover on its own.
//
// Arming REQUIRES a policy that already carries the binding's placeholder
// (secretsPolicySupportsArming), so the flag is always set before any lease can
// be, and a connection opened while a placeholder-carrying policy is in force
// was never spliced in the first place. The exception is a policy RE-APPLY that
// introduces a placeholder where the previous policy had none: connections
// spliced under the old policy are still running, cannot be scrubbed, and are
// exactly what the credential about to be armed would come back through.
func TestPolicyReapplyClosesSplicedConnections(t *testing.T) {
	const sbx, ip = "sbx_resplice", "10.42.7.31"
	// A domain allow-list with NO transform rule: the only remaining shape that
	// still reaches splice on :443.
	pol := secPolicy(t, nil, []string{secHostB}, nil)
	ent := secEntry(t, sbx, ip, pol)

	// An "origin" that accepts and then says nothing, so the splice stays up
	// until something tears it down rather than ending on its own.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	accepted := make(chan net.Conn, 8)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			accepted <- c
		}
	}()
	t.Cleanup(func() {
		// Close the listener first (which ends the accept loop), then drain
		// without closing the channel — closing it would race the send the
		// accept goroutine may already be inside.
		_ = ln.Close()
		for {
			select {
			case c := <-accepted:
				_ = c.Close()
			default:
				return
			}
		}
	})

	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		return net.Dial("tcp", ln.Addr().String())
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, dst)
	}()
	// A real ClientHello so peekClientHello sees the SNI. The handshake never
	// completes — the far end is not a TLS server — but the hello is all it
	// takes to put the connection into the splice.
	tc := tls.Client(guestSide, &tls.Config{ServerName: secHostB, InsecureSkipVerify: true, MinVersion: tls.VersionTLS12})
	hs := make(chan error, 1)
	go func() { hs <- tc.Handshake() }()

	deadline := time.Now().Add(5 * time.Second)
	for ent.live.count() == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("the connection was never registered as spliced — this test would prove nothing")
		}
		time.Sleep(10 * time.Millisecond)
	}
	select {
	case <-done:
		t.Fatalf("handleTLS returned before the re-apply; the fixture never held a live splice")
	case <-time.After(100 * time.Millisecond):
	}

	// The re-apply: same sandbox, a policy that now carries a placeholder.
	ph := secPlaceholder("resplice")
	armedPol := secPolicy(t, []egresspolicy.Rule{
		{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph}},
	}, []string{secHostA, secHostB}, nil)
	proxyRegister(ip, "pt-test-"+sbx, sbx, armedPol, ent.ca, true)

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("a spliced connection outlived a policy that started carrying a credential placeholder")
	}
	select {
	case <-hs:
	case <-time.After(5 * time.Second):
		t.Fatalf("the guest's handshake neither completed nor failed after the splice was closed")
	}
}

// ── what the guest is told about a failure ──────────────────────────────────

// captureLog redirects the standard logger into a buffer for the rest of the
// test and returns an accessor for everything written to it.
func captureLog(t *testing.T) func() string {
	t.Helper()
	var mu sync.Mutex
	var buf bytes.Buffer
	prevOut, prevFlags := log.Writer(), log.Flags()
	log.SetOutput(&lockedWriter{mu: &mu, w: &buf})
	log.SetFlags(0)
	t.Cleanup(func() {
		log.SetOutput(prevOut)
		log.SetFlags(prevFlags)
	})
	return func() string {
		mu.Lock()
		defer mu.Unlock()
		return buf.String()
	}
}

// TestUpstreamFailureTextNeverReachesTheGuest pins the rule that an error built
// out of the ORIGIN's bytes is never relayed.
//
// Both refusals here are written INSTEAD OF the response, so neither passes
// through scrubResponse — the scrubber only ever sees a response the proxy
// decided to deliver. That made two 502 bodies a clean reflector for any origin
// willing to echo a request header back:
//
//   - "upstream read failed: " + err, where err is http.ReadResponse quoting
//     the origin's own status line / Content-Length / Transfer-Encoding; and
//   - "…the response was refused: " + gerr, where armedResponseGuard quoted the
//     origin's Content-Encoding token. That one is the worse of the two: it
//     needs only a reflecting origin, and it fires on an ARMED connection where
//     the credential has just been injected.
func TestUpstreamFailureTextNeverReachesTheGuest(t *testing.T) {
	logged := captureLog(t)
	phA, phB := secPlaceholder("errtextA"), secPlaceholder("errtextB")
	// Two bindings so both credential shapes are in the armed set: secCred for
	// the paths that quote raw bytes, secFoldedCred for the one that lowercases
	// what it quotes.
	ent := secArmedSandbox(t, "sbx_errtext", "10.42.7.32",
		[]SecretBindingView{
			secView(phA, []string{secHostA}, []string{"authorization"}),
			secView(phB, []string{secHostB}, []string{"authorization"}),
		},
		[]string{secCred, secFoldedCred}, nil, nil)

	cases := []struct {
		name  string
		cred  string
		reply string
	}{
		{
			// http.ReadResponse fails with `malformed HTTP status code "…"`,
			// quoting the origin's bytes verbatim.
			name:  "malformed status line",
			cred:  secCred,
			reply: "HTTP/1.1 " + secCred + "\r\nContent-Length: 0\r\n\r\n",
		},
		{
			// armedResponseGuard's own refusal, on an armed connection, against
			// an origin that does nothing but reflect.
			name:  "content-coding token",
			cred:  secFoldedCred,
			reply: "HTTP/1.1 200 OK\r\nContent-Encoding: " + secFoldedCred + "\r\nContent-Length: 2\r\n\r\nok",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reply := tc.reply
			origin := newSecOrigin(t, func(_ int, _ *http.Request, _ *bufio.Reader, c net.Conn) bool {
				_, _ = io.WriteString(c, reply)
				return false
			})
			rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
			req := rig.send(t, http.MethodGet, "/", secHostA, nil)
			resp := rig.read(t, req)
			if resp.StatusCode != http.StatusBadGateway {
				t.Fatalf("status = %d, want 502", resp.StatusCode)
			}
			body := readBody(t, resp)
			if strings.Contains(body, tc.cred) {
				t.Fatalf("the 502 body relayed the origin's bytes to the guest: %q", body)
			}
		})
	}
	// The host log is the other sink these errors reach, and it is held to the
	// same rule: the shape is loggable, the origin's data is not.
	if all := logged(); strings.Contains(all, secCred) || strings.Contains(all, secFoldedCred) {
		for _, line := range strings.Split(all, "\n") {
			if strings.Contains(line, secCred) || strings.Contains(line, secFoldedCred) {
				t.Errorf("a log line carries the credential: %q", line)
			}
		}
		t.FailNow()
	}
}

// TestArmedResponseScrubsHeaderNames: scrubResponse iterated `for _, vals :=
// range resp.Header` and never looked at the map KEY, so an origin replying
// with a header whose NAME was the credential handed it straight to the guest
// while the identical bytes in a header VALUE were correctly redacted.
//
// Go canonicalizes the key, which folds alphabetic case — so this costs a
// mixed-case credential a little entropy and a lowercase-hex or digit-bearing
// one none at all. resp.Status is scrubbed for exactly this reason already; the
// name is the same channel with a different parser in front of it.
func TestArmedResponseScrubsHeaderNames(t *testing.T) {
	ph := secPlaceholder("hdrname")
	ent := secArmedSandbox(t, "sbx_hdrname", "10.42.7.33",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secFoldedCred}, nil, nil)

	origin := newSecOrigin(t, func(_ int, _ *http.Request, _ *bufio.Reader, c net.Conn) bool {
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n"+
			secFoldedCred+": 1\r\n"+
			"X-Echo: "+secFoldedCred+"\r\n"+
			"Content-Length: 2\r\n\r\nok")
		return true
	})
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	resp := rig.read(t, req)

	// The control. If this fails the fixture is wrong — the credential is not
	// in the scrub set at all — and the assertion below would pass vacuously.
	if got := resp.Header.Get("X-Echo"); strings.Contains(got, secFoldedCred) {
		t.Fatalf("X-Echo = %q: the fixture's credential is not being scrubbed at all", got)
	}
	for name := range resp.Header {
		if strings.Contains(name, secFoldedCred) {
			t.Fatalf("a response header NAME carried the credential to the guest: %q", name)
		}
	}
	_ = readBody(t, resp)
}

// ── bounds on a proxied connection ──────────────────────────────────────────

// TestUpstreamStallEndsTheExchange: nothing ever called SetDeadline on the
// upstream connection. dialUpstream set a Dialer.Timeout, which covers the
// connect and nothing after it, so an origin that accepted a request and then
// went silent held a host goroutine, a guest fd and an upstream fd for as long
// as it liked — and the guest that opened it was free to open more.
func TestUpstreamStallEndsTheExchange(t *testing.T) {
	prev := upstreamIdleTimeout
	upstreamIdleTimeout = 200 * time.Millisecond
	t.Cleanup(func() { upstreamIdleTimeout = prev })

	ph := secPlaceholder("stall")
	ent := secArmedSandbox(t, "sbx_stall", "10.42.7.34",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	// Reads the request, answers nothing, holds the connection open.
	origin := newSecOrigin(t, func(_ int, _ *http.Request, _ *bufio.Reader, _ net.Conn) bool {
		return true
	})
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, nil)

	start := time.Now()
	resp := rig.read(t, req)
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("the stalled exchange took %s to end", elapsed.Round(time.Millisecond))
	}
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", resp.StatusCode)
	}
	_ = readBody(t, resp)
}

// TestRefusedResponseIsNotDrainedFirst pins the close ORDER on the guard's
// refusal path.
//
// resp.Body.Close() does not merely release the body — net/http reads it to the
// end so the connection can be reused. Calling it before closing the upstream
// meant an origin that claimed a 1 TiB body got the host to read a 1 TiB body,
// with no deadline, AFTER the proxy had already decided the response was
// undeliverable.
func TestRefusedResponseIsNotDrainedFirst(t *testing.T) {
	ph := secPlaceholder("drain")
	ent := secArmedSandbox(t, "sbx_drain", "10.42.7.35",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	// A refused shape (a coded body) in front of an enormous one, delivered as
	// fast as the socket will take it.
	origin := newSecOrigin(t, func(_ int, _ *http.Request, _ *bufio.Reader, c net.Conn) bool {
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 1099511627776\r\n\r\n")
		chunk := make([]byte, 64<<10)
		for {
			if _, err := c.Write(chunk); err != nil {
				return false
			}
		}
	})
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, nil)

	start := time.Now()
	resp := rig.read(t, req)
	elapsed := time.Since(start)
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", resp.StatusCode)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("the refusal took %s: the host drained the body it had just refused", elapsed.Round(time.Millisecond))
	}
	_ = readBody(t, resp)
}

// TestSpliceIsBounded: splice was two bare io.Copy calls with the read deadline
// explicitly cleared beforehand. A connection that went quiet, or one that
// stayed busy forever, was a permanent host resource — and the guest chooses
// how many of those it opens.
func TestSpliceIsBounded(t *testing.T) {
	t.Run("idle", func(t *testing.T) {
		guest, proxyA := net.Pipe()
		proxyB, origin := net.Pipe()
		defer func() { _ = guest.Close(); _ = origin.Close() }()

		done := make(chan struct{})
		go func() {
			defer close(done)
			spliceWithin(proxyA, proxyB, 100*time.Millisecond, time.Now().Add(time.Minute))
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("a spliced connection with no traffic in either direction never ended")
		}
	})

	t.Run("lifetime", func(t *testing.T) {
		guest, proxyA := net.Pipe()
		proxyB, origin := net.Pipe()
		defer func() { _ = guest.Close(); _ = origin.Close() }()

		// Traffic the whole time, so only the absolute bound can end this.
		go func() {
			for {
				if _, err := guest.Write([]byte("x")); err != nil {
					return
				}
			}
		}()
		go func() { _, _ = io.Copy(io.Discard, origin) }()

		done := make(chan struct{})
		go func() {
			defer close(done)
			spliceWithin(proxyA, proxyB, time.Minute, time.Now().Add(300*time.Millisecond))
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("a busy spliced connection ignored its absolute lifetime bound")
		}
	})
}

// TestPerSandboxConnectionCap: acceptLoop accepted without limit and the
// listener is SHARED by every sandbox on the host, so one guest opening
// descriptors until the process ran out took every other tenant's egress with
// it. That is the cross-tenant half of an otherwise ordinary resource bug.
func TestPerSandboxConnectionCap(t *testing.T) {
	const sbx, other = "sbx_cap", "sbx_cap_neighbour"
	t.Cleanup(func() {
		proxyConns.Lock()
		delete(proxyConns.n, sbx)
		delete(proxyConns.n, other)
		delete(proxyConns.lastLog, sbx)
		delete(proxyConns.lastLog, other)
		proxyConns.Unlock()
	})

	for i := 0; i < maxConnsPerSandbox; i++ {
		if ok, _ := proxyConnAcquire(sbx); !ok {
			t.Fatalf("connection %d of %d was refused below the cap", i, maxConnsPerSandbox)
		}
	}
	ok, report := proxyConnAcquire(sbx)
	if ok {
		t.Fatalf("the cap did not hold at %d connections", maxConnsPerSandbox)
	}
	if !report {
		t.Fatalf("the first over-cap refusal was not reported")
	}
	if _, report := proxyConnAcquire(sbx); report {
		t.Fatalf("every over-cap refusal is reported: a guest parked at the cap writes the log flood itself")
	}
	// One sandbox at its cap must not be another sandbox's problem.
	if ok, _ := proxyConnAcquire(other); !ok {
		t.Fatalf("a neighbouring sandbox was refused because this one is at its cap")
	}
	proxyConnRelease(other)

	proxyConnRelease(sbx)
	if ok, _ := proxyConnAcquire(sbx); !ok {
		t.Fatalf("a released slot was not reusable")
	}
	for i := 0; i < maxConnsPerSandbox; i++ {
		proxyConnRelease(sbx)
	}
	proxyConns.Lock()
	_, still := proxyConns.n[sbx]
	proxyConns.Unlock()
	if still {
		t.Fatalf("a sandbox with no connections left an entry behind — the map grows with every sandbox the host ever ran")
	}
}

// TestHandleProxyConnTakesTheConnectionCap is a source fence. The cap is worth
// nothing unless the ACCEPT path takes it, and it has to be taken before the
// connection costs anything — there is no runtime moment at which "this was
// checked first" can be observed.
func TestHandleProxyConnTakesTheConnectionCap(t *testing.T) {
	src, err := os.ReadFile("egressproxy.go")
	if err != nil {
		t.Fatalf("read egressproxy.go: %v", err)
	}
	body := funcBody(t, string(src), "func handleProxyConn(")
	if !strings.Contains(body, "proxyConnAcquire(") {
		t.Fatalf("handleProxyConn does not take a connection slot; the cap is unreachable")
	}
	if !strings.Contains(body, "defer proxyConnRelease(") {
		t.Fatalf("handleProxyConn does not release its slot on every exit path")
	}
	if i, j := strings.Index(body, "proxyConnAcquire("), strings.Index(body, "originalDst("); i < 0 || j < 0 || i > j {
		t.Fatalf("the cap must be taken before the connection is worked on, not after")
	}
}

// TestConnectIsRefused: RequestHost normalizes `CONNECT host:443` perfectly
// happily, so a CONNECT that reached pumpHTTP was policy-checked and then
// forwarded to the origin as an ordinary request. Nothing routes one here today
// (guest traffic is redirected, so it addresses the origin rather than a
// proxy), but what a CONNECT asks for is an opaque guest-chosen tunnel, which
// is the one shape this file can neither substitute into nor scrub.
func TestConnectIsRefused(t *testing.T) {
	pol := secPolicy(t, nil, []string{secHostA}, nil)
	ent := &proxyEntry{sandboxID: "sbx_connect", policy: pol}

	dialed := make(chan struct{}, 1)
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		select {
		case dialed <- struct{}{}:
		default:
		}
		return nil, fmt.Errorf("must not dial")
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 80)
	done := make(chan struct{})
	go func() {
		defer close(done)
		pumpHTTP(proxySide, ent, egresspolicy.VerdictAllowByCIDR, "", dst, 80, nil)
	}()
	_ = guestSide.SetDeadline(time.Now().Add(10 * time.Second))
	go func() {
		_, _ = io.WriteString(guestSide,
			"CONNECT "+secHostA+":443 HTTP/1.1\r\nHost: "+secHostA+":443\r\n\r\n")
	}()

	resp, err := http.ReadResponse(bufio.NewReader(guestSide), nil)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405 — CONNECT must be refused by method, not policy-checked and forwarded", resp.StatusCode)
	}
	_ = readBody(t, resp)
	select {
	case <-dialed:
		t.Fatalf("the proxy dialed upstream for a CONNECT")
	default:
	}
	_ = guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("pumpHTTP did not return")
	}
}

// ── log hygiene ─────────────────────────────────────────────────────────────

// TestCredentialNeverReachesALogLine is the source-of-truth test for design
// v2 §8: no value, and no placeholder→value mapping, in ANY log line. It drives
// a full armed exchange plus a refusal with the per-connection verbose logging
// turned ON, which is the loudest the proxy ever gets.
func TestCredentialNeverReachesALogLine(t *testing.T) {
	var buf bytes.Buffer
	var mu sync.Mutex
	prevOut, prevFlags := log.Writer(), log.Flags()
	log.SetOutput(&lockedWriter{mu: &mu, w: &buf})
	log.SetFlags(0)
	prevVerbose := proxyVerbose
	proxyVerbose = true
	t.Cleanup(func() {
		log.SetOutput(prevOut)
		log.SetFlags(prevFlags)
		proxyVerbose = prevVerbose
	})

	ph := secPlaceholder("logs")
	ent := secArmedSandbox(t, "sbx_logs", "10.42.7.20",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, nil, nil)

	// 1. A successful substituting request whose response echoes the credential
	//    in a header AND a body.
	origin := echoOrigin(t, func(*http.Request) string {
		return "X-Echo: " + secCred + "\r\n"
	}, "body "+secCred)
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req := rig.send(t, http.MethodGet, "/", secHostA, nil)
	_ = readBody(t, rig.read(t, req))

	// 2. A refused response shape.
	origin2 := newSecOrigin(t, func(_ int, _ *http.Request, _ *bufio.Reader, c net.Conn) bool {
		_, _ = io.WriteString(c, "HTTP/1.1 206 Partial Content\r\nContent-Length: 0\r\n\r\n")
		return true
	})
	rig2 := startArmedRig(t, ent, secHostA, origin2, egresspolicy.VerdictAllowByDomain)
	req2 := rig2.send(t, http.MethodGet, "/", secHostA, nil)
	_ = readBody(t, rig2.read(t, req2))

	// 3. A health-gate refusal.
	l2Mu.Lock()
	antispoofInstalled = false
	l2Mu.Unlock()
	rig3 := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByDomain)
	req3 := rig3.send(t, http.MethodGet, "/", secHostA, nil)
	_ = readBody(t, rig3.read(t, req3))

	// 4. A policy fingerprint, which embeds header VALUES verbatim. The hash is
	//    the only form that may ever be written down.
	log.Printf("[test] policy=%s", ent.policy.FingerprintHash())

	mu.Lock()
	logged := buf.String()
	mu.Unlock()
	if logged == "" {
		t.Fatalf("nothing was logged at all — this test would pass vacuously")
	}
	if strings.Contains(logged, secCred) {
		for _, line := range strings.Split(logged, "\n") {
			if strings.Contains(line, secCred) {
				t.Errorf("a log line carries the credential: %q", line)
			}
		}
		t.FailNow()
	}
	// The placeholder alone is documented as safe, but a line carrying BOTH is
	// the mapping, which is not.
	for _, line := range strings.Split(logged, "\n") {
		if strings.Contains(line, ph) && strings.Contains(line, secCred) {
			t.Fatalf("a log line carries the placeholder→value mapping: %q", line)
		}
	}
}

type lockedWriter struct {
	mu *sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

// ── the recording origin ────────────────────────────────────────────────────

// secOrigin is a fake upstream that speaks RAW bytes and remembers the header
// block of the last request it read. Raw rather than an httptest.Server
// because half these tests need message shapes net/http will not put on the
// wire on demand (a bare 206, a 1xx, a lying Content-Length), and the header
// record is what lets an assertion be about bytes that were on a socket rather
// than about a branch the proxy took.
type secOrigin struct {
	addr    string
	mu      sync.Mutex
	seen    []string
	conns   int
	lastHdr http.Header
}

func newSecOrigin(t *testing.T, reply func(n int, req *http.Request, br *bufio.Reader, c net.Conn) bool) *secOrigin {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	o := &secOrigin{addr: ln.Addr().String()}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			o.mu.Lock()
			o.conns++
			o.mu.Unlock()
			go func() {
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(30 * time.Second))
				br := bufio.NewReader(c)
				for n := 0; ; n++ {
					req, err := http.ReadRequest(br)
					if err != nil {
						return
					}
					o.mu.Lock()
					o.seen = append(o.seen, req.Method+" "+req.URL.Path)
					o.lastHdr = req.Header.Clone()
					o.mu.Unlock()
					// Read it all so the next request starts at a message boundary,
					// and leave reply a copy.
					body, _ := io.ReadAll(req.Body)
					req.Body = io.NopCloser(bytes.NewReader(body))
					if !reply(n, req, br, c) {
						return
					}
				}
			}()
		}
	}()
	return o
}

func (o *secOrigin) requests() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]string(nil), o.seen...)
}

func (o *secOrigin) connections() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.conns
}

func (o *secOrigin) lastAuth() string { return o.lastHeader(secAuthHeader) }

// lastHeader returns one header of the most recent request the origin read.
func (o *secOrigin) lastHeader(name string) string {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.lastHdr == nil {
		return ""
	}
	return o.lastHdr.Get(textproto.CanonicalMIMEHeaderKey(name))
}

// ── source fence ────────────────────────────────────────────────────────────

// TestPolicyFingerprintIsNeverLogged is a source fence, not a behaviour test.
//
// Policy.Fingerprint() embeds every transform header VALUE verbatim
// (policy.go). Under org-secrets those values carry the placeholder rather than
// the credential, so the raw string is not a disclosure TODAY — but a
// fingerprint is exactly the kind of opaque-looking blob that gets dropped into
// a log line years later by someone who never read that comment, and by then
// the value in it may be something else. FingerprintHash() compares identically
// for the only thing a fingerprint is for.
//
// Checked over the source because there is no runtime moment at which "this
// string was never logged anywhere" can be observed.
func TestPolicyFingerprintIsNeverLogged(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatalf("glob: %v", err)
	}
	if len(files) == 0 {
		t.Fatalf("no sources found — this fence would pass vacuously")
	}
	// Anything that takes a format string or writes somewhere.
	sinks := []string{"log.", "fmt.Print", "fmt.Fprint", "fmt.Sprint", "fmt.Errorf",
		"errors.New", "sentry", "Sentry", "secretLog", "proxyLog"}
	scanned := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("read %s: %v", f, err)
		}
		scanned++
		for i, line := range strings.Split(string(src), "\n") {
			code := line
			if k := strings.Index(code, "//"); k >= 0 {
				code = code[:k]
			}
			if !strings.Contains(code, ".Fingerprint()") {
				continue
			}
			for _, sink := range sinks {
				if strings.Contains(code, sink) {
					t.Errorf("%s:%d passes the raw policy fingerprint to %s — use FingerprintHash():\n\t%s",
						f, i+1, sink, strings.TrimSpace(line))
				}
			}
		}
	}
	if scanned == 0 {
		t.Fatalf("no non-test sources scanned")
	}
}

// TestArmedSetNeverPrintsItsValues: an armed set, a binding and an encoded
// Basic credential hold plaintext; no fmt verb may print it, so a log line one
// refactor away from %v of one of them (egressproxy.go's splice-with-headers
// printed the set itself with %v) logs a shape, not a credential.
func TestArmedSetNeverPrintsItsValues(t *testing.T) {
	value := []byte(secCred)
	b := &armedBinding{placeholder: secPlaceholder("fmt"), value: value, allow: []string{secHostA},
		headers: map[string]bool{"Authorization": true}}
	set := &armedSet{sandboxID: "sbx_fmt", byPlaceholder: map[string]*armedBinding{b.placeholder: b},
		values: [][]byte{value}, maxLen: len(value)}
	extra := []scrubExtra{{b: []byte("eC1hY2Nlc3MtdG9rZW46" + secCred)}}
	forms := []string{secCred, fmt.Sprint(value), fmt.Sprintf("%x", value), fmt.Sprintf("%X", value),
		strings.Trim(fmt.Sprintf("%v", value), "[]")}
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x", "%d"} {
		for name, arg := range map[string]any{"*armedSet": set, "armedSet": *set, "*armedBinding": b,
			"armedBinding": *b, "[]scrubExtra": extra, "map": set.byPlaceholder} {
			out := fmt.Sprintf(verb, arg)
			for _, f := range forms {
				if strings.Contains(out, f) {
					t.Fatalf("fmt.Sprintf(%q, %s) = %q prints the credential", verb, name, out)
				}
			}
		}
	}
	if got := fmt.Sprintf("%v", (*armedSet)(nil)); got != "<nil>" {
		t.Fatalf("a nil set prints %q", got)
	}
}

// TestKeepScrubbingCarriesEveryValueTheConnectionSaw: the connection's scrub
// set is the union of every armed set it saw, this exchange's values first,
// each once, its block bits kept, at most 64 values.
func TestKeepScrubbingCarriesEveryValueTheConnectionSaw(t *testing.T) {
	v1, v2 := []byte(secCred), []byte(secOtherCred)
	b1 := &armedBinding{placeholder: secPlaceholder("ks-1"), allow: []string{secHostA}}
	b2 := &armedBinding{placeholder: secPlaceholder("ks-2"), allow: []string{"other.example.com"}}
	prev := &armedSet{byPlaceholder: map[string]*armedBinding{b1.placeholder: b1}, values: [][]byte{v1}, blockMask: 1, maxLen: len(v1)}
	cur := &armedSet{byPlaceholder: map[string]*armedBinding{b2.placeholder: b2}, values: [][]byte{v2}, maxLen: len(v2)}

	got := cur.keepScrubbing(prev)
	if len(got.values) != 2 || string(got.values[0]) != secOtherCred || string(got.values[1]) != secCred {
		t.Fatalf("values %q, want this exchange's then the earlier one", got.values)
	}
	if got.blockMask != 1<<1 || got.maxLen != max(len(v1), len(v2)) {
		t.Fatalf("blockMask %b maxLen %d: the earlier value's onEcho=block was lost", got.blockMask, got.maxLen)
	}
	if got.byPlaceholder[b1.placeholder] != b1 || got.byPlaceholder[b2.placeholder] != b2 {
		t.Fatal("a binding seen earlier on the connection was dropped")
	}
	if len(cur.values) != 1 || len(cur.byPlaceholder) != 1 {
		t.Fatal("keepScrubbing changed the set it was called on")
	}
	// A value in both is kept once, blocked if either blocks it.
	both := (&armedSet{values: [][]byte{v1, v2}}).keepScrubbing(prev)
	if len(both.values) != 2 || both.blockMask != 1 {
		t.Fatalf("values %q blockMask %b", both.values, both.blockMask)
	}
	if cur.keepScrubbing(nil) != cur || (*armedSet)(nil).keepScrubbing(prev) != prev {
		t.Fatal("a nil side must leave the other as it is")
	}
	// The cap: this exchange's values win the room.
	var many [][]byte
	for i := 0; i < 64; i++ {
		many = append(many, []byte(fmt.Sprintf("old-credential-%02d", i)))
	}
	capped := cur.keepScrubbing(&armedSet{values: many})
	if len(capped.values) != 64 || string(capped.values[0]) != secOtherCred {
		t.Fatalf("%d values, first %q: want 64, this exchange's first", len(capped.values), capped.values[0])
	}
}
