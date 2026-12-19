package main

// Org-secret substitution and response hygiene: the EGRESS DATAPATH half of
// the feature. The store half — sealed-bundle opening, the mlock'd arena, lease
// TTLs, zeroization and the six-condition health gate — is secretlease.go, and
// this file reaches it only through the three accessors that file documents as
// the contract: secretsArmed, secretBindingsFor and secretLookup.
//
// ── The model: transform-only ───────────────────────────────────────────────
// A credential NEVER enters the guest. Not in /etc/pt-env, not in a snapshot,
// not in a CAS chunk, not in a clone. What the sandbox's egress policy carries
// is a PLACEHOLDER — `pt_secret_` + 26 Crockford base32 chars, exactly 36
// bytes — sitting in a transform rule's header value:
//
//	rule  api.stripe.com   Authorization: "Bearer pt_secret_9K3…"
//
// The proxy writes that header onto the request itself (ApplyTransform, h.Set)
// and this file swaps the placeholder for the credential on the way out. The
// guest chooses neither the header nor the destination; there is no body
// substitution and no query substitution, so there is no way for it to
// relocate the credential to somewhere it can read back.
//
// ── The second model: placeholder mode ──────────────────────────────────────
// A binding whose Mode is "placeholder" is the one exception to "the guest holds
// nothing": the guest holds the PLACEHOLDER (the CP writes it into the
// sandbox's env, e.g. OPENAI_API_KEY=pt_secret_9K3…), never the credential. An
// unmodified client then builds its own request around it,
//
//	Authorization: Bearer pt_secret_9K3…       (OpenAI SDK, gh, curl -H)
//	x-api-key: pt_secret_9K3…                  (Anthropic SDK)
//	Authorization: Basic base64(x:pt_secret_…) (git clone https://x:$TOKEN@…)
//
// and substituteGuestRequest swaps the placeholder in place. What the guest now
// chooses — and the transform model did not let it — is WHETHER a request
// carries the credential and what bytes surround it inside the header. What it
// still does not choose is WHERE: only the binding's own exact hosts, only the
// header names the secret was created with (the rule's `substitute` list, the
// lease's Headers), only on :443 with SNI pinned to Host, one occurrence per
// binding per request. Body and query substitution do not exist, so the
// credential cannot be relocated into a field the origin stores and serves
// back. A placeholder this pass does not resolve is forwarded verbatim: it is a
// capability only for its own sandbox's egress, so it is worth nothing to the
// origin that receives it.
//
// ── The residual, stated plainly ────────────────────────────────────────────
// The guest can still USE the credential in-band against any host on the
// binding's allow-list. An allow-listed host the attacker controls — or one
// that stores request headers and serves them back off-box — defeats
// everything here. That is why the allow-list is EXACT hostnames with no
// wildcards, and why editing one is documented as disclosure.
//
// ── Four properties this file has to hold ───────────────────────────────────
//  1. ONE left-to-right pass over the input, writing to a separate output
//     buffer. Output is never rescanned. Rescanning would let a credential
//     whose bytes happen to contain another sandbox's placeholder chain into a
//     second substitution, and it is quadratic on input an attacker picks.
//  2. Keyed (sandboxID, placeholder), never placeholder alone. A placeholder is
//     a bearer capability for ITS sandbox; sandboxes share this host and this
//     process, so B replaying A's placeholder must forward unchanged.
//  3. Bounds are checked at ARM time, never per request. A per-request refusal
//     keyed on a value's content or length is an oracle for that content or
//     length, readable from inside the box.
//  4. Nothing derived from a value is ever logged, counted into an error
//     message, or handed to the guest. Errors name the SHAPE of the problem.

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/textproto"
	"sort"
	"strings"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// ── the placeholder ─────────────────────────────────────────────────────────

const (
	placeholderPrefix = "pt_secret_"
	placeholderBody   = 26
	// placeholderLen is 36. FIXED length is what makes the token
	// self-delimiting: the substitution pass needs no word-boundary rule and no
	// lookahead, because a match is 36 bytes or it is not a match.
	placeholderLen = len(placeholderPrefix) + placeholderBody
)

// crockfordByte is Crockford base32 with I, L, O and U removed. Matching is
// byte-exact and CASE-SENSITIVE with no normalization: Crockford's decode
// aliases (I/L→1, O→0, lowercase) are deliberately NOT honoured, because "two
// spellings of one placeholder" is exactly the ambiguity that turns into a
// substitution bug. Mirrors apps/api/src/orgSecrets/placeholder.ts.
var crockfordByte = func() (t [256]bool) {
	for _, c := range []byte("0123456789ABCDEFGHJKMNPQRSTVWXYZ") {
		t[c] = true
	}
	return t
}()

// isPlaceholder reports whether s is EXACTLY one placeholder.
func isPlaceholder(s string) bool {
	if len(s) != placeholderLen || !strings.HasPrefix(s, placeholderPrefix) {
		return false
	}
	for i := len(placeholderPrefix); i < len(s); i++ {
		if !crockfordByte[s[i]] {
			return false
		}
	}
	return true
}

// containsPlaceholderShape reports whether s embeds a placeholder-shaped token
// anywhere. Pure function of its input: it consults no table, so it is not an
// existence oracle for a live placeholder.
func containsPlaceholderShape(s string) bool {
	for i := 0; i+placeholderLen <= len(s); {
		j := strings.Index(s[i:], placeholderPrefix)
		if j < 0 {
			return false
		}
		i += j
		if i+placeholderLen > len(s) {
			return false
		}
		if isPlaceholder(s[i : i+placeholderLen]) {
			return true
		}
		i++
	}
	return false
}

// transformCarriesPlaceholder reports whether the transform rule about to be
// applied would put a placeholder on the wire. It is what turns the health gate
// on for a sandbox whose lease has not arrived yet, AND for one whose lease was
// deleted by secretSweep: the rule is in the policy, so the request WOULD have
// carried a credential, so forwarding it bare is the exact failure the gate
// exists to prevent. secretsBlocked takes this as an argument for that reason —
// the store cannot see it, because it is a property of the rule rather than of
// the sandbox.
func transformCarriesPlaceholder(headers map[string]string) bool {
	for _, v := range headers {
		if containsPlaceholderShape(v) {
			return true
		}
	}
	return false
}

// policyCarriesPlaceholder reports whether ANY transform rule in the policy
// would put a placeholder on the wire. It is the whole-policy form of the
// question transformCarriesPlaceholder asks about one host's rule, and it is
// what proxyEntry.carriesPlaceholder is computed from at registration.
//
// The distinction that matters is that this is STATIC. It is a property of the
// bytes the control plane sent, fixed for the lifetime of the applied policy,
// so a decision made from it at connect time stays true for the life of the
// connection — which "is a credential armed right now?" does not. See the note
// on proxyEntry.carriesPlaceholder for what that bought.
func policyCarriesPlaceholder(p *egresspolicy.Policy) bool {
	if p == nil {
		return false
	}
	for _, r := range p.Rules {
		// A substitution grant is a credential destination by construction:
		// the CP emits one only for a placeholder-mode binding's exact hosts.
		// It has to count here, because this flag is also what keeps the lease
		// loop asking the CP for this sandbox (secretlease.go) — a
		// placeholder-only sandbox that read false would never be armed at all.
		if len(r.Substitute) > 0 {
			return true
		}
		for _, v := range r.Headers {
			if containsPlaceholderShape(v) {
				return true
			}
		}
	}
	return false
}

// hostCarriesCredential is the STATIC "a credential may go out to this host on
// this sandbox" bit for one destination: a transform rule that writes a
// placeholder, or a substitution grant that lets the guest's own placeholder be
// resolved. Both are properties of the applied policy, fixed before the guest
// has a network, which is what the pre-arm reasoning on
// proxyEntry.carriesPlaceholder rests on.
func hostCarriesCredential(headers map[string]string, substitute []string) bool {
	return len(substitute) > 0 || transformCarriesPlaceholder(headers)
}

// guestCarriesPlaceholder reports whether a request carries a placeholder-
// SHAPED token in any header the policy lets the guest substitute into on this
// host. Pure function of the request and the policy: it consults no lease and
// no table, so a refusal keyed on it (the health gate) is not an existence
// oracle for a live placeholder. The guest already knows the tokens in its own
// env; what it must not learn is anything about another sandbox's.
func guestCarriesPlaceholder(h http.Header, substitute []string) bool {
	for _, name := range substitute {
		for _, v := range h[textproto.CanonicalMIMEHeaderKey(name)] {
			if containsPlaceholderShape(v) {
				return true
			}
			if decoded, ok := basicCredentials(name, v); ok && containsPlaceholderShape(decoded) {
				return true
			}
		}
	}
	return false
}

// ── why "unresolved" is counted and not detected ────────────────────────────
//
// The property is that a placeholder the transform wrote never reaches an
// origin. The obvious implementation — re-scan the finished header values for a
// placeholder shape — is WRONG, and wrong in a way that costs a delivery: a
// credential's bytes may themselves spell a placeholder (the control plane
// refuses to store one, but the datapath does not get to rely on that), and a
// scan of the output cannot tell that substituted value apart from a token that
// was never substituted at all. It would refuse the request that worked.
//
// So the count comes from the PASS, which knows exactly which tokens it declined
// to resolve and never looks at its own output. Every reason substituteRequest
// declines is a reason the request must not go out:
//
//   - the rule for this host carries binding B's placeholder while B's own
//     allow-list does not name this host (the arming check verifies the forward
//     direction only), so resolve() refuses on !b.matches(h);
//   - the rule puts the placeholder in a header the binding never named;
//   - a second occurrence past the per-request cap.
//
// Each is a policy the control plane should not have emitted, and each used to
// end with a literal pt_secret_… on the wire to the origin.
//
// The guest cannot provoke any of it. substituteRequest walks the TRANSFORM
// RULE's header names, not the request's header block, and ApplyTransform Set()
// those — so a placeholder the guest planted in a header of its own is never
// passed to the pass, is never counted, and is still forwarded verbatim. That is
// what keeps the refusal from becoming the membership oracle substitutePass is
// careful not to be.

// ── bounds ──────────────────────────────────────────────────────────────────

const (
	// maxBindingsPerSandbox and maxSecretValueLen are the feature's two size
	// caps, defined here because this file is where they are load-bearing.
	// secretlease.go asserts at compile time that the arena's slot is at least
	// maxSecretValueLen, so a value the datapath would accept can never be one
	// the pinned pool cannot hold.
	//
	// Both are checked at STORE and LEASE time, never per request: a
	// per-request refusal keyed on a value's length is a length oracle readable
	// from inside the box, and any size limit is evaluated PRE-substitution for
	// the same reason.
	maxBindingsPerSandbox = 16
	maxSecretValueLen     = 4096

	// scrubCarry is CONSTANT, not max(len(value))-1. A data-dependent carry
	// leaks the length of the longest armed value through chunk framing — and
	// the guest reads raw chunk sizes, because it terminated TLS against a
	// certificate this proxy minted.
	//
	// It is exactly maxSecretValueLen-1, so a match straddling a release
	// boundary always STARTS inside the carry and is always found on the next
	// sweep. That equality is load-bearing: if the value cap grows, this grows
	// with it.
	scrubCarry = maxSecretValueLen - 1

	// occurrencesPerBinding is 1. It was 64 in an earlier draft; 64 × 4096 is a
	// 256 KiB length amplifier, measurable end to end from inside the sandbox.
	occurrencesPerBinding = 1

	// scrubChunk is the read scratch. scrubMinFill is the LARGEST fill the
	// scrubber will ever WAIT for, and it is scrubCarry+1 by construction: one
	// byte past the carry is the first byte that may be released, so blocking
	// for more than that is blocking for bytes the scrubber is not allowed to
	// hand over yet anyway.
	//
	// This used to be an unconditional io.ReadAtLeast(buf, 4096) on EVERY fill,
	// and that was a latency bug with teeth. ReadAtLeast BLOCKS until the
	// quantum arrives, and the sweep that follows still withholds the carry —
	// so after the first release the guest saw nothing until 4096 MORE bytes had
	// accumulated, whatever the origin's write pattern. Server-Sent Events are
	// ~50-100 bytes per event, so an LLM token stream (the workload this
	// platform exists to run) arrived in ~4 KiB bursts seconds apart, and any
	// stream shorter than that was delivered entirely at EOF. The old comment
	// here claimed "nothing is lost by waiting"; that was true of the carry and
	// false of the quantum on top of it.
	//
	// fill() now waits only for `scrubMinFill - len(pending)` bytes, which is
	// exactly the number that makes ONE more byte releasable, and is 1 in steady
	// state (pending sits at scrubCarry after every release). See fill() for why
	// releasing per read cannot be used to sneak a value past the carry.
	scrubChunk   = 32 << 10
	scrubMinFill = scrubCarry + 1
)

// scrubToken replaces a credential found in a response. CONSTANT length: a
// token sized to the value would publish the value's length directly.
const scrubToken = "[pt-secret-redacted]"

// errEchoBlocked ends a response that echoed a credential from a binding whose
// onEcho is "block". Never shown to the guest verbatim.
var errEchoBlocked = errors.New("response echoed an injected credential and the binding's onEcho is block")

// ── the per-request armed view ──────────────────────────────────────────────

type armedBinding struct {
	placeholder string
	value       []byte
	allow       []string        // exact, normalized (no wildcards)
	headers     map[string]bool // canonical MIME keys
	blockOnEcho bool
	// guestPlaced is placeholder mode: this binding resolves ONLY a placeholder
	// the guest wrote (substituteGuestRequest), never one a transform rule
	// wrote (substituteRequest), and the reverse for a header-mode binding.
	// Keeping the two passes disjoint is what stops a policy edit from turning
	// one mode into the other.
	guestPlaced bool
	// basicOK: this placeholder-mode binding may be resolved inside an
	// `Authorization: Basic` value. Decided once, here, from the value's length
	// (see maxBasicGuest): the re-encoded header must fit the scrubber's
	// constant carry so its exact bytes can be redacted from an echo, and a
	// static per-binding answer is not a per-request length oracle.
	basicOK bool
	// bindingID names this key in reports; keyID is its secret and generation.
	bindingID, keyID string
	// fallbacks are the keys to use, in order, when this one is exhausted
	// (egressfailover.go). Only on the binding whose placeholder the guest holds.
	fallbacks []*armedBinding
	// refuseWebsocket: a ChatGPT login (SecretBindingView.RefuseWebsocket).
	refuseWebsocket bool
}

// scrubExtra is an encoded form of a credential that THIS proxy wrote onto a
// request — the base64 of a substituted Basic user-pass. The response scrubber
// matches the raw value, which a verbatim echo of the Basic header does not
// contain; adding the exact bytes written closes that gap. Bounded by
// maxSecretValueLen like every scrub value, which maxBasicGuest guarantees.
type scrubExtra struct {
	b     []byte
	block bool
}

// maxBasicScrubPerConn bounds how many encoded Basic credentials one connection
// carries into its later exchanges. Each also scrubs its own exchange whatever
// the count; the bound only stops a guest growing the per-request scan by
// rotating Basic users on one keep-alive connection.
const maxBasicScrubPerConn = 16

// withExtra returns a copy of the set that also scrubs `extra`. The copy shares
// the substitution table (read-only) and owns its value list.
func (a *armedSet) withExtra(extra []scrubExtra) *armedSet {
	if a == nil || len(extra) == 0 {
		return a
	}
	c := *a
	c.values = append([][]byte(nil), a.values...)
	for _, e := range extra {
		if len(c.values) >= 64 || len(e.b) == 0 || len(e.b) > maxSecretValueLen {
			continue
		}
		if e.block {
			c.blockMask |= 1 << uint(len(c.values))
		}
		c.values = append(c.values, e.b)
		if len(e.b) > c.maxLen {
			c.maxLen = len(e.b)
		}
	}
	return &c
}

// keepScrubbing returns a copy of a (the armed set of this exchange) that also
// scrubs every value prev (the set the connection carried so far) scrubbed, a
// first, up to the 64 values blockMask can mark. A value written onto an
// earlier request of the connection can come back in a later response after a
// rotation or a revocation took it out of a. prev's bindings for placeholders
// a no longer has are kept too: on this set they decide only hygiene
// (credentialDest), which never turns off mid-connection.
func (a *armedSet) keepScrubbing(prev *armedSet) *armedSet {
	if prev == nil || prev == a {
		return a
	}
	if a == nil {
		return prev
	}
	c := *a
	c.values = append([][]byte(nil), a.values...)
	idx := make(map[string]int, len(c.values)+len(prev.values))
	for i, v := range c.values {
		idx[string(v)] = i
	}
	for i, v := range prev.values {
		blocked := prev.blockMask&(1<<uint(i)) != 0
		if j, ok := idx[string(v)]; ok {
			if blocked {
				c.blockMask |= 1 << uint(j)
			}
			continue
		}
		if len(c.values) >= 64 {
			break
		}
		idx[string(v)] = len(c.values)
		if blocked {
			c.blockMask |= 1 << uint(len(c.values))
		}
		c.values = append(c.values, v)
		c.maxLen = max(c.maxLen, len(v))
	}
	if len(prev.byPlaceholder) > 0 {
		c.byPlaceholder = make(map[string]*armedBinding, len(a.byPlaceholder)+len(prev.byPlaceholder))
		for k, b := range prev.byPlaceholder {
			c.byPlaceholder[k] = b
		}
		for k, b := range a.byPlaceholder {
			c.byPlaceholder[k] = b
		}
	}
	return &c
}

func (b *armedBinding) matches(normalizedHost string) bool {
	for _, a := range b.allow {
		// egresspolicy.MatchOne, not a second matcher written here: ONE
		// definition of "this host is on that list" for the whole host-agent,
		// so the two cannot drift.
		if egresspolicy.MatchOne(a, normalizedHost) {
			return true
		}
	}
	return false
}

// armedSet is a snapshot of one sandbox's armed credentials, taken once per
// request and thrown away with it.
//
// ── On holding plaintext here ───────────────────────────────────────────────
// secretlease.go keeps values in an mlock'd, KSM-excluded arena and hands them
// out only inside a secretLookup callback, under the store's read lock, with a
// documented "do not retain". This snapshot COPIES them onto the Go heap, and
// that is a deliberate, bounded exception with two reasons:
//
//   - the substitution writes the value into an http.Header string, which is
//     already a heap copy with the same lifetime, so the request side gains
//     nothing by being clever; and
//   - the response scrubber must hold the bytes for as long as the body
//     streams, which is strictly longer than any lock may be held.
//
// The exception is bounded to one request/response exchange and the snapshot
// is unreachable afterwards. It is NOT zeroized — Go's GC can and does copy
// heap objects, so a wipe here would be a comforting lie.
type armedSet struct {
	sandboxID     string
	byPlaceholder map[string]*armedBinding
	// values / blockMask feed the response scrubber. blockMask has a bit set
	// for each value whose binding said onEcho=block.
	values    [][]byte
	blockMask uint64
	maxLen    int
	// tried: keys this request already failed on. spent: the substitutions the
	// last substituteGuestRequest made (egressfailover.go).
	tried map[string]bool
	spent []spentKey
}

// Format prints what an armed set holds, never a value, whatever the verb:
// the struct's own %v printed every credential in it.
func (a armedSet) Format(f fmt.State, _ rune) {
	fmt.Fprintf(f, "armedSet{bindings:%d values:%d}", len(a.byPlaceholder), len(a.values))
}

// Format prints a binding's shape, never its value.
func (b armedBinding) Format(f fmt.State, _ rune) {
	fmt.Fprintf(f, "armedBinding{allow:%d headers:%d}", len(b.allow), len(b.headers))
}

// Format prints that an encoded credential is there, never its bytes.
func (e scrubExtra) Format(f fmt.State, _ rune) {
	fmt.Fprintf(f, "scrubExtra{len:%d block:%t}", len(e.b), e.block)
}

// armedFor snapshots a sandbox's armed credentials, or returns nil when the
// sandbox has none (the overwhelmingly common case: one map read).
func armedFor(sandboxID string) *armedSet {
	views := secretBindingsFor(sandboxID)
	if len(views) == 0 {
		return nil
	}
	set := &armedSet{sandboxID: sandboxID, byPlaceholder: make(map[string]*armedBinding, len(views))}
	valueSeen := map[string]int{}
	fallbacks := map[string][]*armedBinding{} // first key's placeholder -> its fallbacks
	ranks := map[*armedBinding]int{}
	for _, v := range views {
		if !isPlaceholder(v.Placeholder) {
			// The lease path validates this; a malformed one reaching here
			// would be a placeholder that can never match anyway, and skipping
			// it keeps the substitution table free of entries the pass cannot
			// produce.
			continue
		}
		var value []byte
		ok := secretLookup(sandboxID, v.Placeholder, func(_ SecretBindingView, b []byte) {
			// Copied INSIDE the callback: the slice aliases arena memory and is
			// only valid while the store's read lock is held.
			value = append([]byte(nil), b...)
		})
		if !ok || len(value) == 0 {
			continue
		}
		ab := &armedBinding{
			placeholder: v.Placeholder,
			value:       value,
			blockOnEcho: v.OnEcho == "block",
			headers:     make(map[string]bool, len(v.Headers)),
			guestPlaced: v.Mode == secretModePlaceholder,
			basicOK:     base64.StdEncoding.EncodedLen(maxBasicGuest-placeholderLen+len(value)) <= maxSecretValueLen,
			bindingID:   v.BindingID,
			keyID:       fmt.Sprintf("%s@%d", v.SecretID, v.Gen),

			refuseWebsocket: v.RefuseWebsocket,
		}
		for _, h := range v.Headers {
			ab.headers[textproto.CanonicalMIMEHeaderKey(h)] = true
		}
		for _, a := range v.Allow {
			// Wildcards are refused at the CP and again at lease-open; refused
			// a third time here because `allow` decides where the plaintext
			// goes, and "*.r2.dev" is a destination the attacker owns.
			if strings.HasPrefix(a, "*.") {
				continue
			}
			ab.allow = append(ab.allow, egresspolicy.NormalizeHost(a))
		}
		if len(ab.allow) > 0 && len(ab.headers) > 0 {
			if v.FallbackFor == "" {
				set.byPlaceholder[v.Placeholder] = ab
			} else if ab.guestPlaced {
				// Never in the table under its own placeholder: no guest has it.
				fallbacks[v.FallbackFor] = append(fallbacks[v.FallbackFor], ab)
				ranks[ab] = v.FallbackRank
			}
		}
		// A binding that can never FIRE — no allow-list left after the wildcard
		// filter, or no header names — is not put in the substitution table.
		// Its value still joins the SCRUB set: this host holds the credential,
		// so a response carrying it is a leak regardless of whether this
		// process is the one that put it there.

		if idx, seen := valueSeen[string(value)]; seen {
			if ab.blockOnEcho {
				set.blockMask |= 1 << uint(idx)
			}
			continue
		}
		idx := len(set.values)
		if idx < 64 {
			valueSeen[string(value)] = idx
			set.values = append(set.values, value)
			if ab.blockOnEcho {
				set.blockMask |= 1 << uint(idx)
			}
			if len(value) > set.maxLen {
				set.maxLen = len(value)
			}
		}
	}
	for ph, keys := range fallbacks {
		if b := set.byPlaceholder[ph]; b != nil && b.guestPlaced {
			sort.SliceStable(keys, func(i, j int) bool { return ranks[keys[i]] < ranks[keys[j]] })
			b.fallbacks = keys
		}
	}
	if len(set.byPlaceholder) == 0 && len(set.values) == 0 {
		return nil
	}
	return set
}

// ── arm-time policy compatibility (the BLOCKING check) ──────────────────────

// secretsPolicySupportsArming reports whether a sandbox's applied egress policy
// can actually protect the bindings in `views`, and says why not when it
// cannot. The lease path must refuse to arm on an error; proxyRegister calls it
// again on every re-apply.
//
// ── Why forcing Policy.Proxy=true was never enough ──────────────────────────
// handleTLS decides to splice on `len(RuleFor(sni)) == 0 || ca == nil`.
// RuleFor is PER-SNI; Policy.NeedsCA() — the thing that decides whether a CA
// exists at all — is `len(p.Rules) > 0`, a GLOBAL property. So an allow-listed
// host with no transform rule of its own fell into the splice, and the request
// went out unsubstituted, unscrubbed, with no error anywhere in the datapath.
//
// The datapath now closes that by terminating every :443 connection on an armed
// sandbox (handleTLS). This function is the other half: refuse to arm a binding
// whose hosts the policy cannot express, so an operator sees a loud refusal
// instead of a credential quietly protected by the second mechanism only.
func secretsPolicySupportsArming(views []SecretBindingView, ent *proxyEntry) error {
	if len(views) == 0 {
		return nil
	}
	if ent == nil || ent.policy == nil {
		return errors.New("sandbox has no egress policy registered")
	}
	pol := ent.policy
	if !pol.Proxy {
		return errors.New("policy does not arm the egress proxy")
	}
	// A domain allow-list and default-deny are a NETWORK posture, not a
	// credential-substitution boundary. A default-allow policy with transform
	// rules still redirects :80/:443 into this proxy; only the exact hosts whose
	// rules carry placeholders are terminated and substituted, while unrelated
	// destinations are passed through normally. Requiring DefaultDeny here
	// coupled "attach a credential" to "remove general Internet access" even
	// though none of the checks that keep the credential outside the guest rely
	// on that posture.
	//
	// The actual boundary is checked below: every exact binding host must have a
	// transform carrying this binding's placeholder in a header it owns, the
	// proxy and CA must be ready, and the request datapath independently forces
	// HTTPS plus a host-side name resolution before writing the credential.
	// No authority means no leaf certificate, means handleTLS cannot terminate,
	// means nothing can be substituted OR scrubbed.
	if ent.ca == nil {
		return errors.New("sandbox has no egress certificate authority")
	}
	if ent.caPending {
		return errors.New("guest has not acknowledged the egress certificate authority")
	}
	for _, v := range views {
		if len(v.Allow) == 0 {
			return errors.New("binding has an empty allow-list")
		}
		headers := map[string]bool{}
		for _, h := range v.Headers {
			headers[textproto.CanonicalMIMEHeaderKey(h)] = true
		}
		if len(headers) == 0 {
			return errors.New("binding names no headers")
		}
		if v.Mode == secretModePlaceholder {
			if err := placeholderBindingSupported(v, headers, pol); err != nil {
				return err
			}
			continue
		}
		for _, raw := range v.Allow {
			if strings.HasPrefix(strings.TrimSpace(raw), "*.") {
				return fmt.Errorf("allow %q: wildcards are not accepted", raw)
			}
			host := egresspolicy.NormalizeHost(raw)
			if !pol.HostReachable(host) {
				return fmt.Errorf("allow %q is blocked by the sandbox's network policy", host)
			}
			rule := pol.ExactRuleFor(host)
			if len(rule) == 0 {
				return fmt.Errorf("allow %q has no exact transform rule, so TLS would not be terminated for it", host)
			}
			// Occurrences, not headers, and counted across the WHOLE rule for
			// this host rather than only across the headers the binding named.
			//
			// substituteRequest spends one shared per-request budget of
			// occurrencesPerBinding (=1) across every header of the rule. A
			// second occurrence anywhere — a placeholder the control plane put
			// in two headers, or twice in one value — is therefore declined by
			// resolve(), counted as unresolved, and turns into a 503 for that
			// host on EVERY request, forever. An occurrence in a header the
			// binding did not name reaches the same 503 by the other branch of
			// resolve(), which is why it is counted here too.
			//
			// Refused at ARM time rather than repaired in the datapath, and
			// refused loudly. Making the pass silently resolve a second
			// occurrence would raise the request's length amplification above
			// the bound occurrencesPerBinding exists to set; making it drop one
			// would send a request the operator did not write. Both are guesses
			// about a policy the control plane should not have emitted — and
			// the control plane already 409s this at bind time, so a policy
			// that reaches here with it is a bug worth surfacing rather than
			// smoothing over.
			occurrences, named := 0, 0
			for name, val := range rule {
				n := strings.Count(val, v.Placeholder)
				occurrences += n
				if headers[textproto.CanonicalMIMEHeaderKey(name)] {
					named += n
				}
			}
			if named == 0 {
				return fmt.Errorf("allow %q: no transform header carries this binding's placeholder", host)
			}
			if occurrences > occurrencesPerBinding {
				return fmt.Errorf("allow %q: the transform rule carries this binding's placeholder %d times, but only %d occurrence(s) per request can be resolved",
					host, occurrences, occurrencesPerBinding)
			}
		}
	}
	return nil
}

// placeholderBindingSupported is the arming condition for a placeholder-mode
// binding, the counterpart of the transform checks above. For every host on the
// binding's own allow-list the policy must:
//
//   - reach it;
//   - grant substitution there, in an EXACT rule, for every header the binding
//     names — that grant is what makes handleTLS terminate the host before the
//     lease exists, so a binding armed without it would be spliced, its
//     placeholder delivered bare and its responses unscrubbed;
//   - not Set any of those headers in the same rule. ApplyTransform overwrites
//     the guest's header, so a placeholder the guest put there could never be
//     resolved, and the CP refuses that collision at bind time — reaching here
//     with one is a bug to surface, not a state to smooth over;
//   - not carry this binding's placeholder in any transform value. A
//     placeholder-mode binding is resolved only where the guest wrote it, and a
//     policy that also writes it would be asking for the other mode.
func placeholderBindingSupported(v SecretBindingView, headers map[string]bool, pol *egresspolicy.Policy) error {
	for _, r := range pol.Rules {
		for _, val := range r.Headers {
			if strings.Contains(val, v.Placeholder) {
				return fmt.Errorf("rule %q writes a placeholder-mode binding's placeholder into a transform header", r.Host)
			}
		}
	}
	for _, raw := range v.Allow {
		if strings.HasPrefix(strings.TrimSpace(raw), "*.") {
			return fmt.Errorf("allow %q: wildcards are not accepted", raw)
		}
		host := egresspolicy.NormalizeHost(raw)
		if !pol.HostReachable(host) {
			return fmt.Errorf("allow %q is blocked by the sandbox's network policy", host)
		}
		granted := map[string]bool{}
		for _, n := range pol.ExactSubstituteFor(host) {
			granted[textproto.CanonicalMIMEHeaderKey(n)] = true
		}
		// What the datapath will write for the host (RuleFor, as handleTLS and
		// pumpHTTP read it), not only the exact rule's own headers.
		set := pol.RuleFor(host)
		for h := range headers {
			if !granted[h] {
				return fmt.Errorf("allow %q has no substitution grant for header %q, so TLS would not be terminated for it", host, strings.ToLower(h))
			}
			for name := range set {
				if textproto.CanonicalMIMEHeaderKey(name) == h {
					return fmt.Errorf("allow %q: a transform rule sets header %q, which would overwrite the guest's placeholder", host, strings.ToLower(h))
				}
			}
		}
	}
	return nil
}

// reviewArmedSecrets re-checks a sandbox's armed bindings against a policy that
// has just been (re)applied, and zeroizes them if the new policy no longer
// supports them. Called from proxyRegister: an operator narrowing the domain
// list or dropping a transform rule must not leave a credential armed against a
// datapath that has stopped expressing it.
func reviewArmedSecrets(sandboxID string, ent *proxyEntry) {
	views := secretBindingsFor(sandboxID)
	if len(views) == 0 {
		return
	}
	if err := secretsPolicySupportsArming(views, ent); err != nil {
		zeroizeSandbox(sandboxID, "the applied egress policy no longer supports it: "+err.Error())
	}
}

// ── substitution ────────────────────────────────────────────────────────────

// substituteRequest writes armed credentials into req's headers and returns how
// many it wrote, plus how many placeholders it declined to resolve. A non-zero
// second value means the request must NOT be forwarded — see the note above on
// why that is counted here rather than detected afterwards.
//
// Every guard below is load-bearing:
//
//   - port 443 only. On :80 the header goes out in the clear. pumpHTTP already
//     refuses a transform there with a 426; this is the same reasoning applied
//     to the thing the transform carries.
//   - pinnedHost != "". ParseSNI returns ("", nil) as SUCCESS for a hello with
//     no server_name. Once termination is triggered by "this sandbox has an
//     armed binding" rather than by "this SNI has a rule", an empty SNI means
//     pinnedHost == "" and the Host↔SNI pin is skipped entirely.
//   - the SNI must satisfy the BINDING's own allow-list. Being on the sandbox's
//     `domains` list is NOT sufficient — that list is where the sandbox may
//     talk, not where this credential may go.
//   - the header must be one THIS binding named. A policy edit that moves the
//     placeholder into some other header must not relocate the credential.
func (a *armedSet) substituteRequest(req *http.Request, applied map[string]string, host string, port int, pinnedHost string) (substituted, unresolved int) {
	if a == nil || port != 443 || pinnedHost == "" || len(applied) == 0 {
		return 0, 0
	}
	h := egresspolicy.NormalizeHost(host)
	if h == "" || h != egresspolicy.NormalizeHost(pinnedHost) {
		return 0, 0
	}
	// Walk the TRANSFORM RULE, not the request's header block, and only touch a
	// header whose current value is byte-for-byte the one ApplyTransform just
	// Set. Two things fall out of that, and both matter:
	//
	//   - the guest cannot choose which header receives the credential. It could
	//     otherwise put a placeholder into a second header the binding names but
	//     the rule does not set, and — since the cap is one per binding — race
	//     the rule's own header for it.
	//   - a placeholder the GUEST supplied is never a substitution candidate at
	//     all. Cross-sandbox replay is therefore not a table lookup that happens
	//     to miss; it is a value the pass never even asks about.
	//
	// Sorted so that when one placeholder appears in two rule headers, the
	// header that wins the cap is the same one on every request. A cap whose
	// winner is decided by Go's map iteration order is a coin flip in the
	// datapath, and coin flips are how "it worked in staging" happens.
	names := make([]string, 0, len(applied))
	for raw := range applied {
		names = append(names, raw)
	}
	sort.Strings(names)

	used := make(map[string]int, len(a.byPlaceholder))
	for _, raw := range names {
		name := textproto.CanonicalMIMEHeaderKey(raw)
		vals := req.Header[name]
		if len(vals) != 1 || vals[0] != applied[raw] || len(vals[0]) < placeholderLen {
			// The rule's header is not on the request in the exact form
			// ApplyTransform Set() it, so this pass owns nothing here. A value
			// too short to hold a placeholder cannot be carrying one either.
			continue
		}
		nv, n, skipped := substitutePass(vals[0], func(ph string) ([]byte, bool) {
			b := a.byPlaceholder[ph]
			switch {
			case b == nil:
				return nil, false // not armed for THIS sandbox
			case b.guestPlaced:
				return nil, false // placeholder mode: resolved only where the guest wrote it
			case !b.headers[name]:
				return nil, false // not a header this binding may occupy
			case !b.matches(h):
				return nil, false // not on this binding's own allow-list
			case used[ph] >= occurrencesPerBinding:
				return nil, false // the per-request cap
			}
			used[ph]++
			return b.value, true
		})
		if n > 0 {
			vals[0] = nv
			substituted += n
		}
		unresolved += skipped
	}
	return substituted, unresolved
}

// substituteGuestRequest is placeholder mode's request pass: it resolves
// placeholders the GUEST wrote into req's headers and returns how many it
// substituted. It never refuses anything — see "unresolved" below.
//
// The guards are substituteRequest's, for the same reasons: :443 only, a pinned
// SNI equal to Host, and the binding's OWN allow-list rather than the sandbox's
// domains. Then three of its own:
//
//   - only header names in `substitute`, the policy's grant for THIS host, AND
//     named by the binding itself. The grant is the union over the sandbox's
//     placeholder-mode bindings; the per-binding check stops binding A's
//     placeholder riding in a header only binding B was created with.
//   - never a header the transform rule `applied` just Set. That value is the
//     control plane's, not the guest's, and it has had its own pass already. The
//     CP and the arming check both refuse the collision, so this is the
//     datapath's own statement of the same rule.
//   - the per-request cap is per binding, as there. The two passes resolve
//     disjoint sets of bindings (guestPlaced), so each keeps its own count and
//     occurrencesPerBinding still bounds every binding once per request.
//
// ── unresolved, in this mode ────────────────────────────────────────────────
// A placeholder this pass declines — another sandbox's, a random 36 bytes, one
// of this sandbox's in a header or toward a host its binding does not allow, a
// second occurrence — is forwarded VERBATIM and not counted. Under the
// transform model a declined token is a CP bug and the request is refused; here
// the guest chose the bytes, and a refusal would make the proxy's answer depend
// on the table. Verbatim, the answer to every token that does not resolve is the
// same, so it says nothing about which ones would. The token is useless to the
// origin that receives it: it is a capability only on this sandbox's egress.
//
// `extra` carries the exact encoded Basic credentials it wrote, for the response
// scrubber (scrubExtra).
func (a *armedSet) substituteGuestRequest(req *http.Request, substitute []string, applied map[string]string,
	host string, port int, pinnedHost string) (substituted int, extra []scrubExtra) {
	if a == nil || port != 443 || pinnedHost == "" || len(substitute) == 0 {
		return 0, nil
	}
	h := egresspolicy.NormalizeHost(host)
	if h == "" || h != egresspolicy.NormalizeHost(pinnedHost) {
		return 0, nil
	}
	set := make(map[string]bool, len(applied))
	for raw := range applied {
		set[textproto.CanonicalMIMEHeaderKey(raw)] = true
	}
	// Sorted, as in substituteRequest: when one placeholder appears in two
	// granted headers, the header that wins the per-request cap is the same on
	// every request rather than whatever Go's map order picked.
	names := append([]string(nil), substitute...)
	sort.Strings(names)
	used := make(map[string]int, len(a.byPlaceholder))
	a.spent = nil
	for _, raw := range names {
		name := textproto.CanonicalMIMEHeaderKey(raw)
		if set[name] {
			continue
		}
		eligible := func(ph string) *armedBinding {
			b := a.byPlaceholder[ph]
			switch {
			case b == nil:
				return nil // not armed for THIS sandbox
			case !b.guestPlaced:
				return nil // header mode: only a transform may place it
			case !b.headers[name]:
				return nil // not a header this binding may occupy
			case !b.matches(h):
				return nil // not on this binding's own allow-list
			case used[ph] >= occurrencesPerBinding:
				return nil // the per-request cap
			}
			return b
		}
		resolve := func(ph string) ([]byte, bool) {
			b := eligible(ph)
			if b == nil {
				return nil, false
			}
			k := a.pickKey(b, name, h)
			if k == nil {
				return nil, false
			}
			used[ph]++
			a.spent = append(a.spent, spentKey{first: b, key: k})
			return k.value, true
		}
		vals := req.Header[name]
		for i, v := range vals {
			if len(v) < placeholderLen {
				// Too short to hold a placeholder, and too short to be the
				// Basic form of one (whose encoding is longer still).
				continue
			}
			if nv, n, _ := substitutePass(v, resolve); n > 0 {
				vals[i] = nv
				substituted += n
				continue
			}
			// Inside a Basic value: ONE substitution per header, and only for a
			// binding whose re-encoded result is guaranteed to fit the scrubber
			// (basicOK). Both conditions are static, so neither is an oracle.
			var hit *armedBinding
			basicResolve := func(ph string) ([]byte, bool) {
				b := eligible(ph)
				if b == nil || hit != nil {
					return nil, false
				}
				k := a.pickKey(b, name, h)
				if k == nil || !k.basicOK {
					return nil, false
				}
				hit = k
				used[ph]++
				a.spent = append(a.spent, spentKey{first: b, key: k})
				return k.value, true
			}
			if nv, token, n := substituteBasic(name, v, basicResolve); n > 0 {
				vals[i] = nv
				substituted += n
				extra = append(extra, scrubExtra{b: []byte(token), block: hit.blockOnEcho})
			}
		}
	}
	return substituted, extra
}

// basicCredentials decodes the user-pass of an `Authorization: Basic …` value.
// It is the one encoded form placeholder mode reads through, because it is the
// one a credential takes on its way out of the most common clients without the
// caller writing any code: git and curl turn https://user:$TOKEN@host/ into it,
// and so does every HTTP library given a user and a password.
//
// Exactly RFC 7617's form — the scheme, case-insensitively, one or more spaces,
// standard base64 with padding — and nothing more forgiving. A lenient decoder
// would read bytes the origin's strict one does not, and the two disagreeing
// about where a credential sits is exactly the shape of bug this file avoids.
func basicCredentials(name, v string) (string, bool) {
	if name != "Authorization" && textproto.CanonicalMIMEHeaderKey(name) != "Authorization" {
		return "", false
	}
	const scheme = "basic "
	if len(v) <= len(scheme) || !strings.EqualFold(v[:len(scheme)], scheme) {
		return "", false
	}
	enc := strings.TrimLeft(v[len(scheme):], " ")
	if enc == "" || len(enc) > base64.StdEncoding.EncodedLen(maxBasicGuest) {
		return "", false
	}
	dec, err := base64.StdEncoding.Strict().DecodeString(enc)
	if err != nil || !strings.Contains(string(dec), ":") {
		return "", false
	}
	return string(dec), true
}

// maxBasicGuest bounds the user-pass, AS THE GUEST SENT IT, that
// basicCredentials will decode: a 255-byte user, the separator, and one
// placeholder. Real Basic users (git's `x-access-token`, `oauth2`, a login
// name) are a few bytes; anything longer goes out verbatim.
//
// It is what makes the re-encoded result bounded by a property of the BINDING
// alone: one substitution turns at most maxBasicGuest bytes into
// maxBasicGuest - placeholderLen + len(value), so a binding whose value keeps
// that within maxSecretValueLen once encoded (basicOK, ~2.8 KiB of value) can
// always have its written bytes scrubbed. A larger value is simply not resolved
// inside Basic — decided at arm time, never per request.
const maxBasicGuest = 255 + 1 + placeholderLen

// substituteBasic runs the substitution pass over the decoded user-pass of a
// Basic Authorization value and re-encodes the result, returning the new header
// value and the encoded credential token on its own (for the scrubber). The
// value is rewritten only when something resolved; otherwise the guest's bytes
// go out untouched, exactly as they arrived, including whatever spacing it used.
func substituteBasic(name, v string, resolve func(string) ([]byte, bool)) (string, string, int) {
	dec, ok := basicCredentials(name, v)
	if !ok || len(dec) < placeholderLen || len(dec) > maxBasicGuest {
		return v, "", 0
	}
	out, n, _ := substitutePass(dec, resolve)
	if n == 0 {
		return v, "", 0
	}
	token := base64.StdEncoding.EncodeToString([]byte(out))
	return v[:len("Basic")] + " " + token, token, n
}

// substitutePass walks `in` exactly once, left to right, writing to a separate
// output buffer.
//
// `i` indexes `in` and only ever increases; nothing appended to `out` is ever
// read again. That is what makes this immune to placeholder chaining — a
// credential whose bytes happen to spell another sandbox's placeholder is
// emitted as opaque output and never re-examined — and it is what keeps the
// pass linear, where a rescan-after-substitute loop is quadratic on input an
// attacker chooses.
//
// A placeholder resolve() declines (another sandbox's, a header it may not
// occupy, or one already spent this request) is forwarded VERBATIM, and COUNTED
// as the third return value. Not stripped: the proxy's output must not depend on
// the table's contents, which is a membership oracle the guest could probe with
// 36 bytes at a time. The count is how the caller learns it must refuse the whole
// request instead — a decision about the request, not an edit to it.
func substitutePass(in string, resolve func(placeholder string) ([]byte, bool)) (string, int, int) {
	if len(in) < placeholderLen {
		return in, 0, 0
	}
	var out []byte
	hits, declined, start, i := 0, 0, 0, 0
	for i+placeholderLen <= len(in) {
		j := strings.Index(in[i:], placeholderPrefix)
		if j < 0 {
			break
		}
		i += j
		if i+placeholderLen > len(in) {
			break
		}
		cand := in[i : i+placeholderLen]
		if !isPlaceholder(cand) {
			i++
			continue
		}
		v, ok := resolve(cand)
		if !ok {
			declined++
			i += placeholderLen
			continue
		}
		if out == nil {
			out = make([]byte, 0, len(in)+len(v))
		}
		out = append(out, in[start:i]...)
		out = append(out, v...)
		i += placeholderLen
		start = i
		hits++
	}
	if out == nil {
		return in, 0, declined
	}
	out = append(out, in[start:]...)
	return string(out), hits, declined
}

// ── request hygiene on an armed connection ──────────────────────────────────

// refusesWebsocket reports whether a ChatGPT login armed here is for this host.
func (a *armedSet) refusesWebsocket(host string) bool {
	if a == nil {
		return false
	}
	for _, b := range a.byPlaceholder {
		if b.refuseWebsocket && b.matches(host) {
			return true
		}
	}
	return false
}

// isWebsocketHandshake reports whether req opens a WebSocket: both the Upgrade
// token and the Connection option that makes it apply (RFC 6455 §4.1).
func isWebsocketHandshake(req *http.Request) bool {
	if !strings.EqualFold(strings.TrimSpace(req.Header.Get("Upgrade")), "websocket") {
		return false
	}
	for _, v := range req.Header.Values("Connection") {
		for _, tok := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), "upgrade") {
				return true
			}
		}
	}
	return false
}

// sanitizeArmedRequest strips everything that would let a response escape the
// scrubber, and reports whether the guest asked for a 100-continue (which the
// caller must answer itself, since the Expect is not forwarded).
//
// Applied to EVERY request on a sandbox with an armed binding, not only to
// requests that substitute: an unarmed follow-up read is exactly how a guest
// would retrieve what an armed write stored.
func sanitizeArmedRequest(req *http.Request) (wantsContinue bool) {
	// Conditional requests. An ETag the guest GUESSES turns a 304 into a
	// one-bit oracle for a body it was never shown — which is why stripping the
	// response's ETag is not enough on its own, and why 304 is refused as hard
	// as 206 is.
	req.Header.Del("If-None-Match")
	req.Header.Del("If-Match")
	req.Header.Del("If-Range")
	// Ranged reads defeat any streaming scrubber: two requests, each returning
	// one half of the credential, neither half matching anything. Stripping
	// Range costs a resumable download; leaving it costs the whole control. A
	// 206 that arrives anyway is still refused.
	req.Header.Del("Range")
	// A compressed body cannot be scrubbed without decompressing it, and
	// decompressing origin-chosen bytes inside the proxy is a zip bomb.
	req.Header.Set("Accept-Encoding", "identity")
	// A protocol switch leaves HTTP framing behind entirely; nothing after a
	// 101 could be scrubbed, so nothing may ask for one.
	req.Header.Del("Upgrade")
	req.Header.Del("TE")
	if c := req.Header.Get("Connection"); c != "" {
		var keep []string
		for _, tok := range strings.Split(c, ",") {
			t := strings.TrimSpace(tok)
			if t == "" || strings.EqualFold(t, "upgrade") {
				continue
			}
			keep = append(keep, t)
		}
		if len(keep) == 0 {
			req.Header.Del("Connection")
		} else {
			req.Header.Set("Connection", strings.Join(keep, ", "))
		}
	}
	// 1xx is hard-failed on an armed connection, so an Expect that would draw a
	// 100 out of the origin must not be forwarded. RFC 9110 §10.1.1 lets a
	// proxy answer the 100 itself in exactly the case where it did not forward
	// the Expect, which is what the caller does with this return value.
	for _, v := range req.Header.Values("Expect") {
		if strings.Contains(strings.ToLower(v), "100-continue") {
			wantsContinue = true
		}
	}
	if wantsContinue {
		req.Header.Del("Expect")
	}
	return wantsContinue
}

// ── response hygiene ────────────────────────────────────────────────────────

// armedStripHeaders hash, sign or measure the PRE-scrub bytes. Handing one to
// the guest hands it an offline brute-force oracle for the credential the
// scrubber just removed: an ETag is frequently MD5 of the stored object, and
// under transform-only that object may be a request header this proxy wrote.
//
// THIS IS A DENYLIST, AND DENYLISTS LOSE. Every entry below was added because
// somebody happened to know that particular vendor spelling; the next object
// store to invent a checksum header ships an oracle here by default, and nothing
// in the datapath will notice. It is kept because the alternative — strip every
// response header not on an allow-list — breaks ordinary HTTP for every armed
// sandbox, and because the streaming scrubber is the control that actually has
// to hold. Read this list as defence in depth with a known hole, not as a
// boundary. Adding a name is cheap; do it on sight.
//
// Names are in http.Header canonical form because that is how they are keyed.
var armedStripHeaders = []string{
	"Etag",
	"Digest", "Content-Digest", "Repr-Digest", "Want-Digest",
	"Content-Md5",
	"X-Amz-Content-Sha256", "X-Amz-Checksum-Crc32", "X-Amz-Checksum-Crc32c",
	"X-Amz-Checksum-Sha1", "X-Amz-Checksum-Sha256",
	// S3's newer default algorithm, and the Azure/OCI equivalents. Same
	// property as every line above: a digest over bytes the guest never saw.
	"X-Amz-Checksum-Crc64nvme",
	"X-Ms-Content-Crc64",
	// A registry's content-addressable digest of the manifest or layer it just
	// served — and an armed sandbox pulling from a private registry is exactly
	// the traffic this feature exists for.
	"Docker-Content-Digest",
	"X-Goog-Hash",
	// Trailers arrive AFTER the body, which is past the point where framing can
	// still be decided. Discarded rather than scrubbed.
	"Trailer",
}

// armedResponseGuard refuses the response shapes that cannot be made safe.
// Each one fails the exchange rather than degrading it: the failure mode in
// every case is "the credential leaves in a form the scrubber cannot see", and
// there is nothing to degrade to.
//
// Error text names the SHAPE, never anything derived from a value — and, since
// this error is the one refusal message built out of the RESPONSE rather than
// out of the request, never anything derived from the origin's bytes either.
// The content-coding branch used to quote the offending token: on an ARMED
// connection, against an origin that reflects a request header into
// Content-Encoding, that put the credential into the error, into the host log,
// and into a 502 body that pumpHTTP writes INSTEAD OF the response and so
// never runs through the scrubber. A reflecting origin was the whole
// requirement. The shape is "a coded body"; which coding it claimed is the
// origin's data and is worth nothing to anyone reading either sink.
func armedResponseGuard(resp *http.Response) error {
	// safeErrf, not fmt.Errorf: pumpHTTP relays this text to the guest, and the
	// type is what says it may. Every argument below is a status code this
	// proxy read out of a fixed set — nothing here is origin bytes, and that is
	// the property the type is standing in for.
	switch {
	case resp.StatusCode == http.StatusSwitchingProtocols:
		return safeErrf("the origin switched protocols (101); everything after that is opaque bytes")
	case resp.StatusCode/100 == 1:
		return safeErrf("the origin sent an informational response (%d) on a connection carrying an injected credential", resp.StatusCode)
	case resp.StatusCode == http.StatusPartialContent:
		return safeErrf("the origin returned partial content (206); a ranged read can split a credential across two responses")
	case resp.StatusCode == http.StatusNotModified:
		return safeErrf("the origin returned not-modified (304); a conditional response is a one-bit oracle for a body that was never shown")
	}
	for _, ce := range resp.Header.Values("Content-Encoding") {
		for _, tok := range strings.Split(ce, ",") {
			if t := strings.ToLower(strings.TrimSpace(tok)); t != "" && t != "identity" {
				return safeErrf("the origin returned a content-coded body after an identity-only request")
			}
		}
	}
	return nil
}

// scrubResponse rewrites resp in place so it can be handed to the guest, and
// returns an error only when a header echoed a credential from a binding whose
// onEcho is "block".
//
// Applied to EVERY response on a sandbox with an armed binding — not only to
// responses to armed requests. An unarmed follow-up read is how a guest
// retrieves what an armed write stored, and it would arrive with no
// substitution of its own to notice.
//
// It does NOT stop the OFF-box read: an allow-listed host the attacker can read
// from elsewhere still holds the plaintext. That residual is the price of the
// model; it is documented, not fixed.
func (a *armedSet) scrubResponse(resp *http.Response, req *http.Request) error {
	var mask uint64
	// A hostile origin can put bytes in the reason phrase too.
	if s, _, m := a.scrubString(resp.Status); m != 0 {
		resp.Status, mask = s, mask|m
	}
	// Location, Set-Cookie, WWW-Authenticate, and every X-* an origin invents:
	// a header value is as good a channel as a body, and a redirect is the
	// cheapest one to build.
	//
	// The NAME is scanned too, and a header whose name carries a credential is
	// DROPPED rather than renamed. This loop used to read `for _, vals :=
	// range` — the map key was never looked at — so an origin replying with
	//
	//	sk-live-0123456789abcdef: 1
	//
	// handed the whole value straight to the guest while the identical bytes in
	// X-Echo were correctly redacted. Go's canonicalization folds alphabetic
	// case, which costs an attacker a little entropy in a mixed-case
	// credential and none at all in a lowercase-hex or digit-bearing one.
	//
	// Dropped rather than re-keyed under a safe name because a header name is a
	// protocol token, not a datum: there is no reading of "the origin named a
	// field after the credential it was just sent" under which the field is
	// worth relaying, and re-keying would only move the same bytes into a
	// value. resp.Status is scrubbed two lines up for the same reason — a
	// hostile origin puts bytes wherever the parser will accept them.
	for name, vals := range resp.Header {
		if _, n, m := a.scrubString(name); n > 0 {
			mask |= m
			delete(resp.Header, name)
			continue
		}
		for i, v := range vals {
			if nv, n, m := a.scrubString(v); n > 0 {
				vals[i], mask = nv, mask|m
			}
		}
	}
	for _, name := range armedStripHeaders {
		resp.Header.Del(name)
	}
	resp.Trailer = nil
	if mask&a.blockMask != 0 {
		return errEchoBlocked
	}

	// Guest-facing HTTP is pinned to 1.1 (handleTLS offers only http/1.1 in
	// ALPN), so chunked is always legal — which matters because length parity
	// is impossible once bytes change, and a stale Content-Length in front of a
	// body of a different size is a desync, which is request smuggling.
	resp.Proto, resp.ProtoMajor, resp.ProtoMinor = "HTTP/1.1", 1, 1

	if !armedBodyExpected(resp, req) {
		// Nothing to scrub. Content-Length still describes an ENTITY though,
		// and on a HEAD of a stored object that entity may be a request header
		// this proxy wrote — the exact-length half of the ETag oracle §0 names.
		// Drop it. (Framing stays unambiguous: Go writes Content-Length: 0 and
		// no body, which is what a HEAD response is.)
		resp.ContentLength = 0
		resp.TransferEncoding = nil
		if resp.Body != nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		}
		return nil
	}

	resp.Body = a.scrubBody(resp.Body)
	resp.ContentLength = -1
	if req.ProtoAtLeast(1, 1) {
		// Set chunked EXPLICITLY. http.Response.Write's own handling of a -1
		// ContentLength is to set Close on its internal copy and frame by
		// connection close — which leaves resp.Close false out here, so
		// pumpHTTP would loop for another request while the guest waited for an
		// EOF that never came. Naming the encoding is both the correct framing
		// and the one that does not depend on that copy.
		resp.TransferEncoding = []string{"chunked"}
	} else {
		// An HTTP/1.0 guest cannot parse chunked. Frame by connection close
		// instead; pumpHTTP returns on resp.Close, so the socket actually does.
		resp.TransferEncoding = nil
		resp.Close = true
	}
	return nil
}

// armedBodyExpected reports whether the guest will read a body for this
// response. Mirrors RFC 9110 §6.4.1 — a HEAD, a 204/205, a 304 and every 1xx
// carry none, whatever the origin's framing headers claimed.
func armedBodyExpected(resp *http.Response, req *http.Request) bool {
	if req != nil && req.Method == http.MethodHead {
		return false
	}
	switch resp.StatusCode {
	case http.StatusNoContent, http.StatusResetContent, http.StatusNotModified:
		return false
	}
	return resp.StatusCode/100 != 1
}

// scrubString removes every credential occurrence from a short, complete string
// (a header value, a status line). One left-to-right pass, same as the request
// side and for the same reason.
func (a *armedSet) scrubString(s string) (string, int, uint64) {
	if a == nil || len(s) < 1 {
		return s, 0, 0
	}
	res, hits := scrubBufInto(nil, []byte(s), 0, a.values, make([]int, len(a.values)))
	if hits == 0 {
		return s, 0, 0
	}
	return string(append(res.buf, s[res.consumed:]...)), hits, res.mask
}

// ── streaming body scrubber ─────────────────────────────────────────────────

// scrubBody wraps a response body so no credential can pass through it, whole
// or split across any read boundary.
func (a *armedSet) scrubBody(src io.ReadCloser) io.ReadCloser {
	if src == nil {
		return src
	}
	return &bodyScrubber{
		src:       src,
		values:    a.values,
		blockMask: a.blockMask,
		maxLen:    a.maxLen,
		buf:       make([]byte, scrubChunk),
		cur:       make([]int, len(a.values)),
	}
}

type bodyScrubber struct {
	src       io.ReadCloser
	values    [][]byte
	blockMask uint64
	maxLen    int

	buf     []byte // read scratch
	pending []byte // read, scanned in part, NOT yet released
	scanned int    // index in pending below which no match can start
	out     []byte // scrubbed bytes ready for the guest
	outOff  int
	cur     []int // per-value cursor, reused across sweeps
	err     error
	hits    int
}

func (s *bodyScrubber) Read(p []byte) (int, error) {
	for {
		if s.outOff < len(s.out) {
			n := copy(p, s.out[s.outOff:])
			s.outOff += n
			if s.outOff == len(s.out) {
				s.out, s.outOff = s.out[:0], 0
			}
			return n, nil
		}
		if s.err != nil {
			return 0, s.err
		}
		s.fill()
	}
}

func (s *bodyScrubber) Close() error { return s.src.Close() }

// fill reads the next slice of origin output and releases whatever the carry
// allows. It waits for the fewest bytes that can produce a release and not one
// more.
//
// ── Why releasing on every short read is still safe ─────────────────────────
// The property is "no credential passes through, whole or split", and it comes
// from the RETAINED TAIL, not from the read size. After every sweep(false)
// pending holds exactly the last scrubCarry (=maxSecretValueLen-1) bytes, and
// s.scanned is left at scrubMinFill-maxLen — i.e. the earliest position in that
// tail at which a value could start and still be completed by bytes that have
// not arrived yet. Append N≥1 new bytes and the sweep re-scans from there to
// the end, so EVERY start position of every value that the new bytes could
// complete is examined. A value of the maximum length ending on the very last
// byte of the buffer starts at index N-1 ≥ 0 — inside the retained tail, at or
// above s.scanned, and therefore found.
//
// That argument does not mention how many bytes arrived, when they arrived, or
// how many sweeps the value straddled. So a slow-trickle origin — one byte per
// segment, arbitrary pauses, right up to a byte per second — cannot use the
// release schedule to walk a credential across a boundary: every byte it sends
// is scanned in the context of the 4095 bytes before it, exactly as if it had
// arrived in one 32 KiB read. What a trickle DOES change is the CPU cost, below.
//
// ── What the trickle costs, and why it is bounded ───────────────────────────
// The re-scan window is maxLen-1 bytes per sweep, so a 1-byte read costs
// O(maxLen × len(values)) instead of O(1) — the amplification the old quantum
// was there to cap. It is bounded by the transport rather than by this code:
// Read returns whatever is in the socket buffer, so an origin that sends faster
// than the scrubber consumes gets its bytes COALESCED by the kernel into large
// reads, and an origin that keeps reads at one byte must pace itself down to
// this loop's own rate. The work an origin can force is therefore capped at
// roughly one core per connection, and maxConnsPerSandbox is what caps the
// number of connections. A quantum here cannot be the answer regardless: it is
// paid by every well-behaved stream, and the origin picking the pathological
// pattern is the one it would not stop.
func (s *bodyScrubber) fill() {
	// The fewest bytes that make one more byte releasable. In steady state
	// len(pending) == scrubCarry, so this is 1 and ReadAtLeast degenerates to a
	// single Read that returns the moment the origin says anything. During the
	// initial ramp it is whatever is still missing before the carry is covered,
	// which is time the guest would have spent waiting either way.
	//
	// ReadAtLeast rather than a bare Read even at minRead=1 because it retries
	// the (0, nil) an io.Reader is permitted to return; a bare Read would spin
	// on it in the caller's loop.
	minRead := scrubMinFill - len(s.pending)
	if minRead < 1 {
		minRead = 1
	}
	if minRead > len(s.buf) {
		minRead = len(s.buf)
	}
	n, err := io.ReadAtLeast(s.src, s.buf, minRead)
	if n > 0 {
		s.pending = append(s.pending, s.buf[:n]...)
	}
	if err != nil {
		// EOF, a short final read, or a real failure: everything held is final,
		// so scan it whole and release all of it.
		s.sweep(true)
		switch {
		case s.err != nil: // a blocked echo wins over a clean EOF
		case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
			s.err = io.EOF
		default:
			s.err = err
		}
		return
	}
	s.sweep(false)
}

// sweep replaces every complete occurrence in pending, then releases everything
// except the CONSTANT carry.
func (s *bodyScrubber) sweep(final bool) {
	res, hits := scrubBufInto(s.out, s.pending, s.scanned, s.values, s.cur)
	s.out = res.buf
	s.hits += hits
	if res.consumed > 0 {
		s.pending = append(s.pending[:0], s.pending[res.consumed:]...)
		s.scanned = 0
	} else {
		s.scanned = res.scanned
	}
	if res.mask&s.blockMask != 0 {
		// onEcho=block. Drop everything held and end the stream: resp.Write
		// returns the error without a chunked terminator, so the guest gets a
		// truncated, unusable response and pumpHTTP closes the connection.
		s.out, s.outOff, s.pending = s.out[:0], 0, s.pending[:0]
		s.err = errEchoBlocked
		return
	}
	if final {
		s.out = append(s.out, s.pending...)
		s.pending, s.scanned = s.pending[:0], 0
		return
	}
	// Everything below is bookkeeping the guest can observe only as "bytes
	// arrive 4095 behind", which is data-INDEPENDENT — that is the whole point
	// of a constant carry.
	if k := len(s.pending) - s.maxLen + 1; k > s.scanned {
		s.scanned = k
	}
	if s.scanned < 0 {
		s.scanned = 0
	}
	if e := len(s.pending) - scrubCarry; e > 0 {
		s.out = append(s.out, s.pending[:e]...)
		s.pending = append(s.pending[:0], s.pending[e:]...)
		if s.scanned -= e; s.scanned < 0 {
			s.scanned = 0
		}
	}
}

// scrubResult carries what one sweep did to the input buffer.
type scrubResult struct {
	buf      []byte // output, appended to the caller's
	consumed int    // bytes of `in` already copied into buf
	scanned  int    // index in `in` below which no match can start
	mask     uint64 // bit i set if values[i] matched
}

// scrubBufInto is the shared one-pass matcher.
//
// It walks `in` from `from` to the end exactly once. Per-value cursors mean
// each value is searched FORWARD ONLY, so a sweep costs O(len(in)) per value no
// matter how many hits it contains — a naive "find the earliest, restart from
// the top" loop is quadratic, and the number of hits is chosen by the origin.
//
// Nothing already appended to `dst` is ever re-read.
//
// ── overlapping occurrences ─────────────────────────────────────────────────
// After replacing a match at [best, pos) every other cursor is advanced, and
// where it is advanced TO is the subtle part. Advancing to `pos` — which is
// what this did — skips any occurrence that STARTS inside the replaced region
// and RUNS PAST it, and skipping it means the caller emits its tail as raw
// bytes. With values "ZZAB" and "ABCDEFGH_REAL_SECRET", the body
// "xxxZZABCDEFGH_REAL_SECRETyyy" came out as "xxx" + token +
// "CDEFGH_REAL_SECRETyyy": 18 of the 20 bytes of the second value survived,
// which is not what "no credential passes through, whole or split" says.
//
// The rule below is that a cursor moves to the earliest occurrence that both
// starts after `best` and ENDS after `pos`, and an occurrence ends after `pos`
// exactly when it starts at or after pos-len(v)+1. So one bounded search per
// value per match, as before; occurrences wholly buried inside what was just
// replaced fall out for free (their tail is empty, so they cannot satisfy the
// second condition), and an occurrence with a visible tail is selected on the
// next iteration and redacted with a token of its own rather than emitted.
//
// The cost is that a match can now advance `emitted` by as little as one byte,
// where before it advanced by len(v). That needs a value with a border nearly
// its own length — "AAAA…" and nothing a real credential looks like — and the
// value is the operator's, not the origin's, so it is not a lever the origin
// can pull.
func scrubBufInto(dst, in []byte, from int, values [][]byte, cur []int) (scrubResult, int) {
	res := scrubResult{buf: dst, scanned: from}
	if len(values) == 0 || from >= len(in) {
		return res, 0
	}
	if len(cur) < len(values) {
		cur = make([]int, len(values))
	}
	for i, v := range values {
		cur[i] = indexFrom(in, v, from)
	}
	hits, emitted, pos := 0, 0, from
	for {
		best, bestLen, bestIdx := -1, 0, -1
		for i, v := range values {
			c := cur[i]
			if c < 0 {
				continue
			}
			if best < 0 || c < best || (c == best && len(v) > bestLen) {
				best, bestLen, bestIdx = c, len(v), i
			}
		}
		if best < 0 {
			break
		}
		// best < emitted is the overlapping case: the bytes up to `emitted`
		// are already replaced, and only this occurrence's tail is left to
		// account for. It gets its own token — constant length, so the two
		// tokens say nothing about how far the values overlapped.
		if best > emitted {
			res.buf = append(res.buf, in[emitted:best]...)
		}
		res.buf = append(res.buf, scrubToken...)
		if bestIdx < 64 {
			res.mask |= 1 << uint(bestIdx)
		}
		hits++
		if e := best + bestLen; e > emitted {
			emitted = e
		}
		pos = emitted
		for i, v := range values {
			if cur[i] < 0 || cur[i] >= pos {
				continue
			}
			// Earliest occurrence starting after `best` that still ends after
			// `pos`; anything ending at or before `pos` is entirely inside
			// bytes the guest will never see.
			start := pos - len(v) + 1
			if start < best+1 {
				start = best + 1
			}
			cur[i] = indexFrom(in, v, start)
		}
	}
	res.consumed = emitted
	res.scanned = pos
	return res, hits
}

func indexFrom(hay, needle []byte, from int) int {
	if len(needle) == 0 || from > len(hay) {
		return -1
	}
	i := bytes.Index(hay[from:], needle)
	if i < 0 {
		return -1
	}
	return i + from
}

// ── logging ─────────────────────────────────────────────────────────────────

// secretLog is the ONLY logger this file uses. Every call site passes counts,
// header names, hostnames and reasons — never a value, never a placeholder→
// value mapping, and never Policy.Fingerprint() (which embeds header values
// verbatim; FingerprintHash is the loggable form).
func secretLog(format string, args ...any) {
	log.Printf("[egress-secrets] "+format, args...)
}
