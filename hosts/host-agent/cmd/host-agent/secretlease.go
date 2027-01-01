package main

// Org Secrets — the host's LEASE CLIENT (design v2 §2, §6).
//
// The control plane never hands this host a credential it did not ask for, and
// never hands it one that lasts. The host polls
// POST /internal/hosts/:hostId/secrets/lease with the sandboxes it is running;
// the CP answers PER ITEM with a sealed bundle, an "unchanged", or a denial.
// The host opens each bundle into an mlock'd arena, arms it for a bounded
// window, and zeroizes it the moment any of six conditions stops holding.
//
// ── There is no 403 for a non-entitled sandbox ─────────────────────────────
// A whole-request 403 would fail a 64-id batch, so one sandbox that migrated
// away a second ago would strip credentials from 63 innocent, running,
// entitled ones. Denials are per item and carry ONE uniform reason string —
// per-item reasons would hand a machine credential sitting on hardware that
// runs untrusted guests a fleet-wide existence and placement oracle.
//
// ── Clock skew is a security property here, not an annoyance ───────────────
// A bundle carries BOTH `notAfter` (absolute) and `ttlSeconds` (relative), and
// both are in the AAD so neither can be edited into disagreement with the
// other. Absolute-only expiry means a host 10 minutes FAST sees every bundle as
// already dead and hot-loops the endpoint, while one 10 minutes SLOW serves
// credentials well past a revocation. So: arm min(monotonic now + ttl,
// wallclock notAfter), and refuse outright any bundle whose two expiries imply
// more than 60 s of disagreement.
//
// ── What `unchanged` means, and why re-arming on it is safe ────────────────
// `unchanged` carries no bundle. The host keeps the plaintext it already holds
// and re-arms it against the response's fresh notAfter/ttlSeconds — through the
// SAME skew check a bundle gets, so a skewed clock is refused either way.
//
// That is safe only because of an invariant on the CP side: EVERY change that
// could revoke a credential (bind, unbind, revoke, rotate, secret delete) bumps
// sandboxes.secrets_epoch in the same transaction, so a stale binding set can
// never come back `unchanged`. Org suspension is not epoch-driven and is
// handled a step earlier — a suspended org's sandbox fails entitlement and
// comes back `denied`. If either of those ever stops being true, extending on
// `unchanged` becomes an indefinite hold on a revoked credential.
//
// The re-armed window is NOT taken on the strength of TLS alone. An
// `unchanged` item carries `auth`, a detached authenticator sealed over the
// same five facts an `ok` bundle binds (host, sandbox, epoch, notAfter,
// ttlSeconds), and verifyUnchangedAuth here is the mirror of sealUnchangedAuth
// in apps/api/src/orgSecrets/seal.ts. Without it this verdict was the one path
// in the response that failed OPEN: anyone who could rewrite a CP response
// could extend a credential indefinitely by re-stating `unchanged` with a
// notAfter of his choosing, and the host would take it.
//
// What the authenticator does NOT stop is replay of a previously issued
// `unchanged` for the same (host, sandbox, epoch) — the bytes are identical. It
// does not need to: notAfter is absolute and inside the authenticated set, so a
// captured item is refused by armExpiry the moment its window passes. The hold
// is bounded by one lease window, the same bound an `ok` bundle has.
//
// An item with no `auth` (an older CP) is REFUSED, not honoured: the host
// declines to extend, the held lease runs down on the schedule it was armed
// with, and the next tick drops `have` and asks for a real sealed bundle. So
// rollout order does not matter in either direction — an old CP loses the
// re-arm optimisation and nothing else.
//
// ── What is NOT protected, stated plainly ──────────────────────────────────
// The sealed bundle's PLAINTEXT is produced by encoding/json, which means the
// per-binding metadata (ids, allow lists, header names) transits the Go heap
// and is collected, not wiped. The credential VALUES do not: they are carried
// as json.RawMessage, unquoted by hand straight into the arena, and their
// RawMessage backing arrays are zeroed. So a heap dump of this process can
// yield which secrets a sandbox holds; it should not yield their values. The
// bundle ciphertext is decrypted into an arena scratch slot that is wiped
// before the parse returns.

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/crypto/hkdf"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// Wire constants. Must equal apps/api/src/orgSecrets/seal.ts.
const (
	sealVersion     = 1
	sealAlg         = "X25519-HKDF-SHA256-AES-256-GCM"
	sealAadDomain   = "pt.secret.seal.v1"
	sealNonceBytes  = 12
	sealTagBytes    = 16
	sealKeyBytes    = 32
	sealCommitBytes = 32
	// unchangedAuthPlaintext is what an `unchanged` item's authenticator seals.
	// A constant: everything worth binding is already in the AAD, and a
	// plaintext carrying a second copy of it would be a second place for the two
	// to disagree. Mirrors UNCHANGED_AUTH_PLAINTEXT in seal.ts.
	unchangedAuthPlaintext = "pt.secret.lease.unchanged.v1"
)

// Tunables. None of these is an env knob: every one of them is a security
// boundary, and a boundary an operator can widen from host.env is not one.
const (
	// secretLeaseTick — how often the host reconciles its leases with the CP.
	// This is also the revocation latency floor: a binding revoked in the
	// dashboard is gone from the datapath within one tick plus one round trip.
	secretLeaseTick = 15 * time.Second
	// secretRenewWindow — renew (i.e. stop asserting `have`) once a lease has
	// less than this left. Wide enough to survive several failed ticks of
	// backoff before anything expires.
	secretRenewWindow = 180 * time.Second
	// secretHealthMinLeft — a lease with less than this left is not "healthy"
	// even though it is still armed. Keeps a request that starts inside the
	// health check from finishing after the credential is gone.
	secretHealthMinLeft = 30 * time.Second
	// maxLeaseSkew — the largest disagreement between the bundle's two
	// expiries the host will tolerate.
	maxLeaseSkew = 60 * time.Second
	// maxLeaseWindow — the longest window this host will arm from ANY response,
	// sealed or not.
	//
	// The skew check alone does not bound it. It compares notAfter against
	// ttlSeconds, so a party who can set BOTH — which is anyone who can rewrite
	// a CP response, and was anyone at all on the `unchanged` path before it
	// carried an authenticator — sends notAfter=+10y with ttlSeconds=10y, agrees
	// with itself perfectly, and pins a revoked credential in the arena until
	// the process restarts. Revocation latency is the whole product here, so
	// there has to be a ceiling that no field in the response can raise.
	//
	// 1 h is the CP's own maximum: PT_SECRET_LEASE_TTL_S defaults to 300 s and
	// is clamped to 3600 (apps/api/src/api/hosts.ts). Anything past it is not a
	// window this fleet issues.
	maxLeaseWindow = time.Hour
	// leaseBatchMax mirrors LEASE_MAX_IDS on the CP.
	leaseBatchMax = 64
	// secretsEpochFeedMax mirrors SECRETS_EPOCH_FEED_MAX in
	// apps/api/src/orgSecrets/lease.ts — the ceiling on how many entries the
	// heartbeat's epoch feed carries. See noteSecretsEpochFeed for why the host
	// needs to know the number and not just read the truncation flag.
	secretsEpochFeedMax = 512
)

// The per-sandbox binding cap and the per-value length cap are owned by
// egresssecrets.go (maxBindingsPerSandbox, maxSecretValueLen) — one definition
// for the whole feature. This file only asserts that the arena's slot is at
// least as large as the value cap, so a value the datapath would accept can
// never be one the arena cannot hold.
const _ = uint(secretValueSlotBytes - maxSecretValueLen) // compile-time: slot >= cap

// ───────────────────────────── the arena ───────────────────────────────────
//
// ONE mmap'd, mlock'd, KSM-excluded region, split into two fixed-slot pools.
// Fixed slots rather than a general allocator because the only thing that could
// go wrong with a general allocator here — fragmentation leaving a live
// credential straddling a slot that gets reused — is exactly the failure mode
// that must not exist.

const (
	secretValueSlotBytes   = 4096
	secretValueSlots       = 256
	secretScratchSlotBytes = 128 * 1024
	secretScratchSlots     = 2
	secretArenaBytes       = secretValueSlotBytes*secretValueSlots + secretScratchSlotBytes*secretScratchSlots
)

// arenaRef points at one value slot. slot < 0 is "no value".
type arenaRef struct {
	slot int
	n    int
}

var noRef = arenaRef{slot: -1}

type secretPool struct {
	base []byte
	slot int
	free []int
}

func (p *secretPool) init(mem []byte, slotBytes, slots int) {
	p.base = mem
	p.slot = slotBytes
	p.free = make([]int, slots)
	for i := range p.free {
		p.free[i] = slots - 1 - i // pop from the end → hand out 0,1,2,…
	}
}

func (p *secretPool) take() (int, bool) {
	if len(p.free) == 0 {
		return 0, false
	}
	i := p.free[len(p.free)-1]
	p.free = p.free[:len(p.free)-1]
	return i, true
}

func (p *secretPool) put(i int) {
	zeroBytes(p.at(i))
	p.free = append(p.free, i)
}

func (p *secretPool) at(i int) []byte { return p.base[i*p.slot : (i+1)*p.slot] }

// secretMemAllocFn is the arena's allocator. A package var, in the same style
// as l2iso.go's runNft, purely so a test can substitute unpinned memory — the
// production path never reassigns it and there is a source fence saying so.
var secretMemAllocFn = secretMemAlloc

var arena = struct {
	sync.Mutex
	mem     []byte
	values  secretPool
	scratch secretPool
	ready   bool
	err     error
	tried   bool
}{}

// arenaInit maps and pins the arena. Idempotent; the first failure is sticky,
// because a host that could not pin memory at boot will not be able to five
// minutes later and re-attempting on every lease would just be noise.
func arenaInit() error {
	arena.Lock()
	defer arena.Unlock()
	if arena.tried {
		return arena.err
	}
	arena.tried = true
	mem, err := secretMemAllocFn(secretArenaBytes)
	if err != nil {
		arena.err = fmt.Errorf("credential arena: %w", err)
		return arena.err
	}
	if failed := secretMemAdvise(mem); len(failed) > 0 {
		// Not fatal. MADV_UNMERGEABLE in particular fails EINVAL on a kernel
		// built without CONFIG_KSM — where the side channel it closes does not
		// exist either. Logged every boot so it is visible if it ever appears
		// on a host where KSM IS on.
		log.Printf("[secrets] WARN credential arena advice not applied: %s", strings.Join(failed, " "))
	}
	arena.mem = mem
	arena.values.init(mem[:secretValueSlotBytes*secretValueSlots], secretValueSlotBytes, secretValueSlots)
	arena.scratch.init(mem[secretValueSlotBytes*secretValueSlots:], secretScratchSlotBytes, secretScratchSlots)
	arena.ready = true
	log.Printf("[secrets] credential arena armed: %d KiB pinned (%d value slots of %d B, %d scratch of %d KiB)",
		secretArenaBytes/1024, secretValueSlots, secretValueSlotBytes, secretScratchSlots, secretScratchSlotBytes/1024)
	return nil
}

func arenaPutValue(b []byte) (arenaRef, error) {
	if len(b) == 0 {
		return noRef, errors.New("empty credential")
	}
	if len(b) > secretValueSlotBytes {
		return noRef, fmt.Errorf("credential is %d bytes, over the %d-byte arena slot", len(b), secretValueSlotBytes)
	}
	arena.Lock()
	defer arena.Unlock()
	if !arena.ready {
		return noRef, errors.New("credential arena is not armed")
	}
	i, ok := arena.values.take()
	if !ok {
		return noRef, errors.New("credential arena is full")
	}
	copy(arena.values.at(i), b)
	return arenaRef{slot: i, n: len(b)}, nil
}

// arenaValue returns the live bytes for a ref. The slice aliases pinned memory
// and is valid ONLY while the caller holds secretStore's read lock — every
// release path takes the write lock first, which is what makes that safe.
func arenaValue(r arenaRef) []byte {
	if r.slot < 0 {
		return nil
	}
	return arena.values.at(r.slot)[:r.n]
}

func arenaRelease(r arenaRef) {
	if r.slot < 0 {
		return
	}
	arena.Lock()
	defer arena.Unlock()
	if !arena.ready {
		return
	}
	arena.values.put(r.slot)
}

func arenaTakeScratch() (int, []byte, error) {
	arena.Lock()
	defer arena.Unlock()
	if !arena.ready {
		return -1, nil, errors.New("credential arena is not armed")
	}
	i, ok := arena.scratch.take()
	if !ok {
		return -1, nil, errors.New("credential arena scratch is busy")
	}
	return i, arena.scratch.at(i), nil
}

func arenaFreeScratch(i int) {
	if i < 0 {
		return
	}
	arena.Lock()
	defer arena.Unlock()
	if arena.ready {
		arena.scratch.put(i)
	}
}

// ───────────────────────── advertised capability ───────────────────────────

// secretsWireVersion is the org-secret DELIVERY wire version this agent
// implements: the lease protocol, the seal format, the arena, and the egress
// substitution that turns a placeholder into a credential.
//
// Mirrors SECRETS_WIRE_VERSION in apps/api/src/orgSecrets/lease.ts. It is NOT
// netPolicyVersion, and the difference is the whole reason it exists. A
// transform rule is a v2 network-policy feature, so every host in the fleet
// already advertises netPolicyV >= 2 — including one whose binary predates this
// file. Place a credential-bearing sandbox there and the agent accepts the
// placeholder-bearing rule, applies it, reports success, and writes the LITERAL
// `pt_secret_…` into the outbound header, because nothing in that binary
// substitutes it and nothing in that binary fails the request closed when it
// cannot. The credential silently does not work and a bearer capability for the
// sandbox goes to the origin.
//
// So the control plane refuses to place a credential on any host advertising
// less than its own SECRETS_WIRE_VERSION, and a MISSING value is 0.
//
// v3 adds placeholder mode: a rule's `substitute` header names, the lease's
// per-binding `mode`, and the request pass that resolves a placeholder the
// GUEST wrote (egresssecrets.go, substituteGuestRequest). A v2 binary drops a
// substitute-only rule and then rejects the policy's proxy flag, so the CP
// places a placeholder-mode binding only on a host advertising >= 3
// (SECRETS_PLACEHOLDER_WIRE_VERSION). Header-mode bindings still need only 2,
// which is why advertising 3 is safe against any CP.
const secretsWireVersion = 3

// secretsDatapathUp is set once the credential path is actually running:
// hardening passed, a sealing identity exists, and the lease loop is starting.
// Until then this agent CANNOT arm anything, so it advertises 0 and the CP
// places credential-bearing sandboxes elsewhere.
//
// This is why the capability is not a compile-time constant on the wire. A host
// whose LimitCORE is wrong, or whose sealing key will not load, runs the same
// binary as a healthy one and would otherwise attract sandboxes whose every
// credentialed request then fails closed for the life of the box.
var secretsDatapathUp atomic.Bool

var acceptedSecretsCapabilityLog = struct {
	sync.Mutex
	seen bool
	last int
}{}

// noteAcceptedSecretsCapability records only capability transitions that the
// control plane accepted. The rollout gate consumes this line. Logging before
// the request would prove local intent, not that the authoritative host row
// received the value.
func noteAcceptedSecretsCapability(v int) {
	acceptedSecretsCapabilityLog.Lock()
	if acceptedSecretsCapabilityLog.seen && acceptedSecretsCapabilityLog.last == v {
		acceptedSecretsCapabilityLog.Unlock()
		return
	}
	acceptedSecretsCapabilityLog.seen = true
	acceptedSecretsCapabilityLog.last = v
	acceptedSecretsCapabilityLog.Unlock()
	log.Printf("[secrets] capability heartbeat accepted: secretsV=%d", v)
}

// secretsCapability is what /register and every heartbeat advertise as
// `secretsV`.
func secretsCapability() int {
	// Source-address anti-spoofing is part of the datapath capability, not just
	// a per-request health check. proxyLookup identifies a tenant by source IP,
	// so a host in the default L2 audit mode cannot safely carry credentials.
	// Read this live on every heartbeat: if reconciliation disarms anti-spoof,
	// the advertised capability must fall on that beat and stop new placements.
	if secretsDatapathUp.Load() && antispoofEnforcing() {
		return secretsWireVersion
	}
	return 0
}

// ───────────────────────── boot-time hardening gate ────────────────────────

// secretsBootHardening runs the process-wide hygiene that must be in place
// BEFORE any credential exists, and records why secrets are unavailable if it
// could not be.
//
// The core-file assertion is the one that is easy to skip and expensive to
// skip. PR_SET_DUMPABLE=0 stops the kernel dumping THIS process, but a non-zero
// RLIMIT_CORE is a statement that somebody in the unit file, the shell, or
// /etc/security/limits.conf expects core files from it, and any future code
// path that re-enables dumpability (a library calling PR_SET_DUMPABLE=1, a
// setuid transition) turns that expectation into a plaintext credential file.
// Refusing to arm is the honest response: no credential is delivered and the
// operator sees exactly one line explaining what to change.
var (
	secretsHardenOnce sync.Once
	secretsHardenErr  error
)

func secretsBootHardening() error {
	secretsHardenOnce.Do(func() {
		if err := setNotDumpable(); err != nil {
			secretsHardenErr = fmt.Errorf("PR_SET_DUMPABLE: %w", err)
			return
		}
		limits, err := os.ReadFile("/proc/self/limits")
		if err != nil {
			secretsHardenErr = fmt.Errorf("read /proc/self/limits: %w", err)
			return
		}
		if soft, hard, ok := parseCoreLimit(string(limits)); !ok {
			secretsHardenErr = errors.New("/proc/self/limits has no 'Max core file size' row")
			return
		} else if soft != "0" {
			secretsHardenErr = fmt.Errorf("core file size limit is soft=%s hard=%s, want 0 — set LimitCORE=0 in platinum-host-agent.service", soft, hard)
			return
		}
		secretsHardenErr = arenaInit()
	})
	return secretsHardenErr
}

// parseCoreLimit pulls the soft/hard "Max core file size" out of
// /proc/self/limits. Split out from the read so it is testable anywhere.
//
// The row is fixed-width columns, not whitespace-delimited fields, because the
// name itself contains spaces: "Max core file size        0    unlimited  bytes".
func parseCoreLimit(s string) (soft, hard string, ok bool) {
	for _, line := range strings.Split(s, "\n") {
		if !strings.HasPrefix(line, "Max core file size") {
			continue
		}
		f := strings.Fields(strings.TrimPrefix(line, "Max core file size"))
		if len(f) < 2 {
			return "", "", false
		}
		return f[0], f[1], true
	}
	return "", "", false
}

// ───────────────────────────── the lease store ─────────────────────────────

// SecretBindingView is the non-secret half of an armed binding: everything the
// egress proxy needs to make a ROUTING decision, and nothing it needs to keep.
//
// The credential value is deliberately absent. It is reachable only through
// secretLookup, only inside a callback, and only as a []byte aliasing pinned
// memory — so there is exactly one place in the process where a plaintext
// credential can be copied, and it is a call site a reviewer can find.
type SecretBindingView struct {
	BindingID   string
	Placeholder string
	EnvName     string
	SecretID    string
	Gen         int
	// Allow — EXACT destination hostnames, lowercased, no wildcards. The CP
	// validates this; the host re-checks the no-wildcard rule because `allow`
	// decides where the plaintext goes.
	Allow []string
	// Headers — lowercased request-header names the value may be Set into.
	Headers []string
	// OnEcho — "block" | "redact". What to do when the value appears in a
	// response on the way back to the guest.
	OnEcho string
	// Mode — secretModeHeader (the proxy Sets the value into one of Headers,
	// via a transform rule that carries this placeholder) or
	// secretModePlaceholder (the guest holds the placeholder in its env and
	// writes it into one of Headers itself; the proxy swaps it in place).
	// Normalized: an absent wire field is secretModeHeader, which is what
	// every CP before placeholder mode meant.
	Mode string
	// FallbackFor — set on a further key of another binding: that binding's
	// placeholder. Used in FallbackRank order (egressfailover.go).
	FallbackFor  string
	FallbackRank int
	// RefuseWebsocket — a ChatGPT login: a WebSocket handshake to its hosts is
	// answered 426 (egressproxy.go).
	RefuseWebsocket bool
}

const (
	secretModeHeader      = "header"
	secretModePlaceholder = "placeholder"
)

type secretBinding struct {
	view SecretBindingView
	ref  arenaRef
}

type secretLease struct {
	sandboxID string
	epoch     int64
	bindings  []secretBinding
	issuedAt  time.Time
	// expiry is min(monotonic issue + ttl, wallclock notAfter), anchored to a
	// time.Time that carries a monotonic reading so a wall-clock step cannot
	// extend it.
	expiry time.Time
	// ttl is the last window the CP issued for this lease. Only used to scale
	// the renewal threshold — a CP handing out 60 s leases must not have every
	// one of them treated as permanently "about to expire".
	ttl time.Duration
}

// renewFloor is how much time must remain before this host stops asserting
// `have` and demands a fresh bundle. Half the issued window, capped at the
// 180 s default so a very long TTL still gets several reconcile attempts before
// it lapses.
func (l *secretLease) renewFloor() time.Duration {
	f := secretRenewWindow
	if l.ttl > 0 && l.ttl/2 < f {
		f = l.ttl / 2
	}
	return f
}

var secretStore = struct {
	sync.RWMutex
	leases map[string]*secretLease
	// cpEpoch is the last epoch the CONTROL PLANE asserted for a sandbox, from
	// either a lease response or a heartbeat. The health gate compares the
	// armed lease's epoch against it; a mismatch means the binding set moved
	// and this host is holding a superseded credential.
	cpEpoch map[string]int64
	// cpEpochFeed records that the HEARTBEAT has delivered a complete epoch
	// map at least once. Only the heartbeat sets it, because only the
	// heartbeat's map is complete — a lease response speaks about the batch it
	// was asked about and nothing else. See secretSweep for what it unlocks.
	cpEpochFeed bool
	// cpEpochFeedPartial says the last feed was TRUNCATED, i.e. it is a subset
	// and silence in it means nothing. It cancels the narrowing that
	// cpEpochFeed unlocks. See noteSecretsEpochFeed.
	cpEpochFeedPartial bool
}{leases: map[string]*secretLease{}, cpEpoch: map[string]int64{}}

// ───────────── the accessors the egress proxy calls (the contract) ─────────

// secretLookup is THE accessor for a substitution, keyed by BOTH the sandbox
// and the placeholder.
//
// Keyed by the pair and never by the placeholder alone: a placeholder is a
// bearer capability, and a guest that observes or guesses another sandbox's
// placeholder must get it forwarded unchanged, not substituted with the
// neighbour's credential.
//
// `fn` receives a slice aliasing pinned arena memory. It MUST NOT retain it
// past return — the store's read lock is held for the duration of the call,
// which is the only thing preventing a concurrent zeroize from wiping the bytes
// underneath it.
//
// Returns false when there is no armed binding for the pair, when the lease has
// expired, or when the sandbox is failing closed (see secretsBlocked). The
// caller must treat false as "do not substitute" and, if the request contained
// a placeholder, refuse the request rather than forward it bare.
func secretLookup(sandboxID, placeholder string, fn func(SecretBindingView, []byte)) bool {
	secretStore.RLock()
	defer secretStore.RUnlock()
	l := secretStore.leases[sandboxID]
	if l == nil || time.Now().After(l.expiry) {
		return false
	}
	for i := range l.bindings {
		b := &l.bindings[i]
		// Byte-exact, case-sensitive, no normalization: placeholder.ts mints a
		// fixed-length opaque token, so any normalization here would only
		// widen what matches.
		if subtle.ConstantTimeCompare([]byte(b.view.Placeholder), []byte(placeholder)) != 1 {
			continue
		}
		fn(b.view, arenaValue(b.ref))
		return true
	}
	return false
}

// secretBindingsFor returns the non-secret view of every armed binding for a
// sandbox. This is what the proxy uses to decide whether the sandbox is armed
// at all, and to build the union of allow[] it must force RuleFor non-empty
// over before it may terminate TLS.
//
// Returns nil for an unarmed or expired sandbox. Never returns a value.
func secretBindingsFor(sandboxID string) []SecretBindingView {
	secretStore.RLock()
	defer secretStore.RUnlock()
	l := secretStore.leases[sandboxID]
	if l == nil || time.Now().After(l.expiry) {
		return nil
	}
	out := make([]SecretBindingView, 0, len(l.bindings))
	for i := range l.bindings {
		out = append(out, l.bindings[i].view)
	}
	return out
}

// secretsArmed is the cheap "is this sandbox in the secrets datapath at all?"
// predicate for the proxy's hot path.
func secretsArmed(sandboxID string) bool {
	secretStore.RLock()
	defer secretStore.RUnlock()
	l := secretStore.leases[sandboxID]
	return l != nil && len(l.bindings) > 0 && time.Now().Before(l.expiry)
}

// secretsBlocked reports that a substituting request for this sandbox must FAIL
// CLOSED — the proxy answers 503 and forwards nothing.
//
// The reason is for the host's own log. It must never be returned to the guest:
// "your host has not finished rehydrating" and "your lease expired" are
// different facts about the platform, and a guest that can tell them apart can
// time an attack against the window.
//
// True in exactly three situations:
//   - the sandbox is still UNHYDRATED after an agent restart, so this host does
//     not yet know the canonical egress policy or lease for it;
//   - the sandbox is armed but one of the six health conditions has stopped
//     holding; and
//   - `carriesPlaceholder`: the transform rule about to be applied to THIS
//     request would put a placeholder on the wire and the sandbox is not armed
//     at all.
//
// The third one is the state the other two cannot see, and it is not exotic. A
// lease that expires, or fails its health check once, is DELETED by secretSweep
// — so a sandbox arrives here armed=false, hydrated, and holding a policy that
// still carries a placeholder in a transform rule. Without this case the request
// is forwarded bare: it goes to the origin unauthenticated with a literal
// pt_secret_… in the header, which lands in the origin's logs and presents to
// the tenant as a bad key. The placeholder is not itself a credential, so this
// is not a disclosure — it is the silent-failure mode the gate was written to
// prevent, and the caller cannot distinguish it from a working request.
//
// A sandbox that simply has no secrets and no placeholder in its policy is NOT
// blocked — it never enters either map, and its traffic is none of this file's
// business.
func secretsBlocked(sandboxID string, carriesPlaceholder bool) (bool, string) {
	if unhydrated, why := hydrationPending(sandboxID); unhydrated {
		return true, why
	}
	if !secretsArmed(sandboxID) {
		if carriesPlaceholder {
			return true, "the request would carry a credential (a placeholder in a transform rule, or one the guest wrote into a granted header) but none is armed"
		}
		return false, ""
	}
	if ok, why := secretsHealthy(sandboxID); !ok {
		return true, why
	}
	return false, ""
}

// ───────────────────────────── the health gate ─────────────────────────────

// secretsHealthy is the six-condition gate from design v2 §6. All six, every
// time; there is no fast path that skips one.
//
//  1. an armed lease with more than secretHealthMinLeft remaining
//  2. a proxy registry entry for the sandbox
//  3. the proxy listener actually bound
//  4. the armed epoch matches the last epoch the CP asserted
//  5. the per-sandbox CA present when the policy needs one
//  6. antispoofInstalled AND l2Mode() == enforce
//
// Condition 6 is the one that looks like it belongs to a different subsystem
// and does not. proxyLookup(srcIP) is the proxy's ONLY tenant identification,
// and ensureAntispoof self-disables whenever a bridge port is unaccounted for
// (documented there as never schedulability-gating, which is correct for
// egress filtering and wrong for credentials). Under transform-only an attacker
// who forges the victim's IP and MAC gets the victim's credential written onto
// HIS request, with no placeholder and no binding of his own. So when the
// anti-spoof rules go away, the credentials go with them.
func secretsHealthy(sandboxID string) (bool, string) {
	// Everything the gate needs is copied out under the lock. Nothing below
	// dereferences the lease: zeroizeSandbox mutates a lease's bindings after
	// dropping it from the map, so holding the pointer past the unlock would be
	// a race with the very path this gate exists to trigger.
	secretStore.RLock()
	l := secretStore.leases[sandboxID]
	var (
		epoch     int64
		expiry    time.Time
		nBindings int
		views     []SecretBindingView
	)
	if l != nil {
		epoch, expiry, nBindings = l.epoch, l.expiry, len(l.bindings)
		views = leaseViews(l)
	}
	cpEpoch, haveCPEpoch := secretStore.cpEpoch[sandboxID]
	secretStore.RUnlock()

	if l == nil {
		return false, "no lease"
	}
	if left := time.Until(expiry); left < secretHealthMinLeft {
		return false, fmt.Sprintf("lease has %s left", left.Round(time.Second))
	}
	if haveCPEpoch && cpEpoch != epoch {
		return false, fmt.Sprintf("epoch %d superseded by %d", epoch, cpEpoch)
	}
	if !antispoofEnforcing() {
		return false, "anti-spoof not installed or L2 isolation not enforcing"
	}
	if !proxyListenerBound() {
		return false, "egress proxy listener not bound"
	}
	ent := secretsProxyEntry(sandboxID)
	if ent == nil {
		return false, "no egress proxy registry entry"
	}
	if ent.ca != nil && ent.caPending {
		return false, "guest CA trust is not ready"
	}
	if nBindings == 0 {
		return false, "lease carries no bindings"
	}
	// A superset of "CA installed if needed": secretsPolicySupportsArming
	// checks the authority AND that the applied policy still terminates TLS for
	// every host each binding may reach. An operator narrowing the domain list
	// mid-lease trips this on the next sweep.
	if err := secretsPolicySupportsArming(views, ent); err != nil {
		return false, "policy no longer supports arming: " + err.Error()
	}
	return true, ""
}

// antispoofEnforcing reads l2iso.go's state under its own lock. Both halves
// matter: an installed rule set running in `audit` mode is counters only, which
// is indistinguishable from no rules at all as far as a forged source address
// is concerned. An exempt port (a guest with no binding) counts as not
// enforcing: it can forge a credential-bearing neighbour's address.
func antispoofEnforcing() bool {
	l2Mu.Lock()
	installed := antispoofInstalled && len(antispoofExempt) == 0
	l2Mu.Unlock()
	return installed && l2Mode() == l2iso.ModeEnforce
}

func proxyListenerBound() bool {
	proxyStartMu.Lock()
	defer proxyStartMu.Unlock()
	return proxyLn != nil
}

// ─────────────── the handoff to the datapath (egresssecrets.go) ────────────

// leaseViews is the non-secret view of every binding in a lease, in order.
// This is what egresssecrets.go validates and builds its per-request armed set
// from; the values themselves only ever leave through secretLookup.
func leaseViews(l *secretLease) []SecretBindingView {
	out := make([]SecretBindingView, 0, len(l.bindings))
	for i := range l.bindings {
		out = append(out, l.bindings[i].view)
	}
	return out
}

// secretsProxyEntry resolves a sandbox id to its egress-proxy registry entry.
// The registry is keyed by guest IP — all a redirected socket carries — so this
// is a scan. It runs once per lease install and once per health check, never
// per request.
func secretsProxyEntry(sandboxID string) *proxyEntry {
	proxyReg.RLock()
	defer proxyReg.RUnlock()
	for _, e := range proxyReg.byIP {
		if e != nil && e.sandboxID == sandboxID {
			// Field by field, NOT `snapshot := *e`.
			//
			// proxyEntry carries spliceGen, an atomic the datapath Stores into
			// after the entry is published. Copying the struct copies that
			// counter into a detached one: `go vet` rejects it, and — worse — a
			// caller that ever read spliceGen off this snapshot would sit on a
			// frozen generation and miss exactly the re-apply and pre-arm-sweep
			// bumps the counter exists to publish. The live trackers (active,
			// live) are left out for the same reason: a snapshot of a mutable
			// set is a lie, and callers here have never wanted one.
			//
			// What IS carried is the publish-time configuration the callers of
			// this function read, under the RLock that the caPending writers in
			// egress.go take. Adding a field is therefore a deliberate act, not
			// something a future struct member inherits by accident.
			return &proxyEntry{
				sandboxID: e.sandboxID,
				tap:       e.tap,
				policy:    e.policy,
				ca:        e.ca,
				caPending: e.caPending,
				caSyncing: e.caSyncing,

				carriesPlaceholder: e.carriesPlaceholder,
				policyGen:          e.policyGen,
			}
		}
	}
	return nil
}

// ───────────────────────────── zeroization ─────────────────────────────────

// zeroizeSandbox wipes and releases every credential armed for one sandbox.
//
// Triggers, all of which call through here: teardown, sandbox.stop, lease
// expiry, epoch change, a per-item denial or a 403/410 from the lease endpoint,
// a health-gate flip, and graceful shutdown.
//
// The log line carries the sandbox id, a COUNT and a reason. Never a
// placeholder (a bearer capability for its sandbox), never a value, never a
// binding's allow list.
func zeroizeSandbox(sandboxID, reason string) {
	// Deleting the lease from the store is what stops substitution: the proxy's
	// armedFor() snapshot is built from secretBindingsFor on every request, so
	// a sandbox with no lease has no armed set the moment this returns. The
	// arena wipe follows, outside the store lock, after nothing can reach it.
	secretStore.Lock()
	l := secretStore.leases[sandboxID]
	delete(secretStore.leases, sandboxID)
	secretStore.Unlock()
	if l == nil {
		return
	}
	for i := range l.bindings {
		arenaRelease(l.bindings[i].ref)
		l.bindings[i].ref = noRef
	}
	log.Printf("[secrets] zeroized %d credential(s) for %s (%s)", len(l.bindings), sandboxID, reason)
}

// zeroizeAllSecrets wipes every credential on the host. Used for graceful
// shutdown and for the host-level lease refusals (403/410), where the CP has
// said this host may not hold credentials at all.
func zeroizeAllSecrets(reason string) {
	secretStore.Lock()
	all := secretStore.leases
	secretStore.leases = map[string]*secretLease{}
	secretStore.Unlock()
	n := 0
	for _, l := range all {
		for i := range l.bindings {
			arenaRelease(l.bindings[i].ref)
			n++
		}
	}
	if n > 0 {
		log.Printf("[secrets] zeroized %d credential(s) across %d sandbox(es) (%s)", n, len(all), reason)
	}
}

// ─────────────────────── opening one sealed bundle ─────────────────────────

type sealedBundle struct {
	V          int    `json:"v"`
	Alg        string `json:"alg"`
	KidH       string `json:"kid_h"`
	Epk        string `json:"epk"`
	N          string `json:"n"`
	C          string `json:"c"`
	Commit     string `json:"commit"`
	Epoch      int64  `json:"epoch"`
	NotAfter   string `json:"notAfter"`
	TTLSeconds int64  `json:"ttlSeconds"`
}

// sealAad reproduces sealAad() in apps/api/src/orgSecrets/seal.ts byte for
// byte. It is used as BOTH the HKDF info and the GCM AAD — defence in depth,
// not two independent guarantees: an attacker who can change one can change the
// other. Binding in `info` makes a mismatch fail at key derivation, before any
// ciphertext is touched; binding in `aad` makes it fail at the tag.
func sealAad(hostID, sandboxID string, epoch int64, notAfter string, ttlSeconds int64) []byte {
	var out []byte
	out = append(out, lp([]byte(sealAadDomain))...)
	out = append(out, lp([]byte(sealAlg))...)
	out = append(out, lp([]byte(hostID))...)
	out = append(out, lp([]byte(sandboxID))...)
	out = append(out, lp([]byte(strconv.FormatInt(epoch, 10)))...)
	out = append(out, lp([]byte(notAfter))...)
	out = append(out, lp([]byte(strconv.FormatInt(ttlSeconds, 10)))...)
	return out
}

// armExpiry turns the bundle's two expiries into one deadline, and refuses the
// bundle when they disagree by more than maxLeaseSkew or when they agree on a
// window longer than maxLeaseWindow.
//
// The two refusals catch different things and neither subsumes the other. Skew
// catches a host whose clock disagrees with the CP's. The ceiling catches a
// RESPONSE that is internally consistent and still absurd — see maxLeaseWindow
// for why "the two fields agree" is not evidence about a party that writes both.
//
// `now` must carry a monotonic reading (i.e. come from time.Now()); the
// returned deadline inherits it, so a later wall-clock step — ntp, an operator,
// a VM migration — cannot extend a live lease.
func armExpiry(now time.Time, notAfter time.Time, ttl time.Duration) (time.Time, error) {
	remainingWall := notAfter.Sub(now)
	skew := remainingWall - ttl
	if skew < 0 {
		skew = -skew
	}
	if skew > maxLeaseSkew {
		return time.Time{}, fmt.Errorf("bundle expiries disagree by %s (notAfter implies %s left, ttl says %s) — host clock is off by more than %s",
			skew.Round(time.Second), remainingWall.Round(time.Second), ttl, maxLeaseSkew)
	}
	d := ttl
	if remainingWall < d {
		d = remainingWall
	}
	if d <= 0 {
		return time.Time{}, fmt.Errorf("bundle is already expired (%s left)", d.Round(time.Second))
	}
	if d > maxLeaseWindow {
		return time.Time{}, fmt.Errorf("bundle window is %s, over the %s ceiling this host will arm", d.Round(time.Second), maxLeaseWindow)
	}
	return now.Add(d), nil
}

// leasePayload is the bundle PLAINTEXT. Mirrors LeasePayload in
// apps/api/src/orgSecrets/lease.ts.
//
// `value` is json.RawMessage, not string, on purpose: a Go string is immutable
// and unreachable by the GC's user, so a credential decoded into one can never
// be wiped. RawMessage is a []byte we own, unquote by hand into the arena, and
// zero.
type leasePayload struct {
	SandboxID string `json:"sandboxId"`
	Epoch     int64  `json:"epoch"`
	// Optional. The AAD already binds notAfter, so the tag check covers it;
	// this is the belt to that braces, enforced when the CP sends it.
	NotAfter *string            `json:"notAfter,omitempty"`
	Bindings []leasePayloadBind `json:"bindings"`
}

type leasePayloadBind struct {
	BindingID   string          `json:"bindingId"`
	Placeholder string          `json:"placeholder"`
	EnvName     string          `json:"envName"`
	SecretID    string          `json:"secretId"`
	Gen         int             `json:"gen"`
	Allow       []string        `json:"allow"`
	Headers     []string        `json:"headers"`
	OnEcho      string          `json:"onEcho"`
	Mode        string          `json:"mode,omitempty"`
	FallbackFor string          `json:"fallbackFor,omitempty"`
	Rank        int             `json:"fallbackRank,omitempty"`
	RefuseWS    bool            `json:"refuseWebsocket,omitempty"`
	Value       json.RawMessage `json:"value"`
}

// openLeaseBundle decrypts one bundle and turns it into an armed lease.
//
// Order is load-bearing and every step is fail-closed:
//
//	version/alg → shapes → X25519 → HKDF(64) → KEY COMMITMENT (constant time)
//	→ AES-GCM open with AAD → clock-skew arming → inner-field agreement
//	→ copy values into the arena
//
// The commitment is checked BEFORE any ciphertext is processed. AES-GCM is not
// key-committing, so without it a ciphertext could be made to open under two
// different keys; binding the key's identity in the AAD is recipient binding,
// which is a different (and weaker) property.
func openLeaseBundle(b *sealedBundle, sandboxID string, now time.Time) (*secretLease, error) {
	if b == nil {
		return nil, errors.New("no bundle")
	}
	// Version selects the scheme. There is deliberately no "try the other one".
	if b.V != sealVersion {
		return nil, fmt.Errorf("unsupported sealed-bundle version %d", b.V)
	}
	if b.Alg != sealAlg {
		return nil, fmt.Errorf("unsupported sealed-bundle alg %q", b.Alg)
	}
	if sandboxID == "" {
		return nil, errors.New("no sandbox id")
	}
	if b.Epoch < 0 {
		return nil, fmt.Errorf("bundle epoch %d is negative", b.Epoch)
	}
	if b.TTLSeconds <= 0 || b.TTLSeconds > 86400 {
		return nil, fmt.Errorf("bundle ttlSeconds %d out of range", b.TTLSeconds)
	}
	notAfter, err := time.Parse(time.RFC3339, b.NotAfter)
	if err != nil {
		return nil, fmt.Errorf("bundle notAfter %q: %w", b.NotAfter, err)
	}

	epk, err := base64.StdEncoding.DecodeString(b.Epk)
	if err != nil || len(epk) != x25519KeyBytes {
		return nil, fmt.Errorf("bundle epk must be base64 of %d bytes", x25519KeyBytes)
	}
	nonce, err := base64.StdEncoding.DecodeString(b.N)
	if err != nil || len(nonce) != sealNonceBytes {
		return nil, fmt.Errorf("bundle nonce must be base64 of %d bytes", sealNonceBytes)
	}
	ct, err := base64.StdEncoding.DecodeString(b.C)
	if err != nil || len(ct) < sealTagBytes+1 {
		return nil, errors.New("bundle ciphertext is too short")
	}
	claimedCommit, err := base64.StdEncoding.DecodeString(b.Commit)
	if err != nil || len(claimedCommit) != sealCommitBytes {
		return nil, fmt.Errorf("bundle commitment must be base64 of %d bytes", sealCommitBytes)
	}
	if plen := len(ct) - sealTagBytes; plen > secretScratchSlotBytes {
		return nil, fmt.Errorf("bundle plaintext would be %d bytes, over the %d-byte scratch slot", plen, secretScratchSlotBytes)
	}

	priv, err := sealingIdentity()
	if err != nil {
		return nil, err
	}
	// Derive our own public half rather than trusting kid_h: the HKDF salt must
	// be the REAL recipient key, and kid_h is an unauthenticated header hint.
	hostPub := priv.PublicKey().Bytes()
	if b.KidH != "" && !strings.EqualFold(b.KidH, sealingKid(priv)) {
		return nil, errors.New("bundle is addressed to a different sealing key")
	}
	epkPub, err := ecdh.X25519().NewPublicKey(epk)
	if err != nil {
		return nil, fmt.Errorf("bundle epk is not a usable X25519 point: %w", err)
	}
	// Go's X25519 ECDH returns an error for an all-zero output, which is the
	// backstop against a small-order or degenerate ephemeral.
	shared, err := priv.ECDH(epkPub)
	if err != nil {
		return nil, fmt.Errorf("bundle epk is not a usable X25519 point: %w", err)
	}
	defer zeroBytes(shared)

	aad := sealAad(hostID, sandboxID, b.Epoch, b.NotAfter, b.TTLSeconds)
	salt := append(append([]byte{}, epk...), hostPub...)
	okm := make([]byte, sealKeyBytes+sealCommitBytes)
	if _, err := io.ReadFull(hkdf.New(sha256.New, shared, salt, aad), okm); err != nil {
		return nil, fmt.Errorf("hkdf: %w", err)
	}
	defer zeroBytes(okm)

	// KEY COMMITMENT FIRST, constant time.
	if subtle.ConstantTimeCompare(okm[sealKeyBytes:], claimedCommit) != 1 {
		return nil, errors.New("sealed bundle failed key commitment")
	}

	block, err := aes.NewCipher(okm[:sealKeyBytes])
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	scratchSlot, scratch, err := arenaTakeScratch()
	if err != nil {
		return nil, err
	}
	defer arenaFreeScratch(scratchSlot) // zeroes the slot on release
	pt, err := gcm.Open(scratch[:0], nonce, ct, aad)
	if err != nil {
		// Uniform message: never say WHICH bound field disagreed.
		return nil, errors.New("sealed bundle failed authentication")
	}

	// Arm the clock BEFORE parsing, so a skewed host burns no arena slots.
	expiry, err := armExpiry(now, notAfter, time.Duration(b.TTLSeconds)*time.Second)
	if err != nil {
		return nil, err
	}

	var p leasePayload
	if err := json.Unmarshal(pt, &p); err != nil {
		return nil, fmt.Errorf("bundle plaintext is not a lease payload: %w", err)
	}
	defer func() {
		for i := range p.Bindings {
			zeroBytes(p.Bindings[i].Value)
		}
	}()

	// The inner fields must agree with what the AAD bound. Redundant with the
	// tag by construction — which is exactly why a disagreement means something
	// is wrong in a way this code did not anticipate, and the right response to
	// that is to refuse.
	if p.SandboxID != sandboxID {
		return nil, fmt.Errorf("bundle payload is for a different sandbox")
	}
	if p.Epoch != b.Epoch {
		return nil, fmt.Errorf("bundle payload epoch %d disagrees with header %d", p.Epoch, b.Epoch)
	}
	if p.NotAfter != nil && *p.NotAfter != b.NotAfter {
		return nil, errors.New("bundle payload notAfter disagrees with header")
	}
	if len(p.Bindings) > maxBindingsPerSandbox {
		return nil, fmt.Errorf("bundle carries %d bindings, over the %d cap", len(p.Bindings), maxBindingsPerSandbox)
	}

	l := &secretLease{
		sandboxID: sandboxID, epoch: b.Epoch, issuedAt: now, expiry: expiry,
		ttl: time.Duration(b.TTLSeconds) * time.Second,
	}
	for i := range p.Bindings {
		pb := &p.Bindings[i]
		view, err := viewFromPayload(pb)
		if err != nil {
			// One malformed binding must not cost the sandbox its other
			// credentials; drop it, keep the rest, say so without naming it.
			log.Printf("[secrets] %s: dropping one binding from the lease: %v", sandboxID, err)
			continue
		}
		buf := make([]byte, len(pb.Value))
		n, err := jsonUnquoteInto(pb.Value, buf)
		if err != nil {
			zeroBytes(buf)
			log.Printf("[secrets] %s: dropping one binding from the lease: %v", sandboxID, err)
			continue
		}
		ref, err := arenaPutValue(buf[:n])
		zeroBytes(buf)
		if err != nil {
			// Arena exhaustion is a host-level fault, not a per-binding one:
			// releasing what we already took and failing the whole bundle keeps
			// the invariant "an armed lease is complete".
			for j := range l.bindings {
				arenaRelease(l.bindings[j].ref)
			}
			return nil, err
		}
		l.bindings = append(l.bindings, secretBinding{view: view, ref: ref})
	}
	return l, nil
}

// viewFromPayload validates the routing half of one binding. The host re-checks
// what the CP already validated because `allow` and `headers` decide where the
// plaintext goes, and "the other side checked" is not a property this side can
// observe.
func viewFromPayload(pb *leasePayloadBind) (SecretBindingView, error) {
	v := SecretBindingView{
		BindingID:   pb.BindingID,
		Placeholder: pb.Placeholder,
		EnvName:     pb.EnvName,
		SecretID:    pb.SecretID,
		Gen:         pb.Gen,
		OnEcho:      pb.OnEcho,

		FallbackFor:  pb.FallbackFor,
		FallbackRank: pb.Rank,

		RefuseWebsocket: pb.RefuseWS,
	}
	if v.BindingID == "" || v.Placeholder == "" {
		return v, errors.New("binding is missing an id or placeholder")
	}
	if v.OnEcho != "block" && v.OnEcho != "redact" {
		return v, fmt.Errorf("binding onEcho %q is not block|redact", v.OnEcho)
	}
	switch pb.Mode {
	case "", secretModeHeader:
		v.Mode = secretModeHeader
	case secretModePlaceholder:
		v.Mode = secretModePlaceholder
	default:
		// An unknown mode is a contract this binary does not implement. Refusing
		// it refuses the lease, which is loud; guessing "header" would arm a
		// binding against a datapath that does not express what the CP meant.
		return v, fmt.Errorf("binding mode %q is not header|placeholder", pb.Mode)
	}
	if len(pb.Allow) == 0 {
		return v, errors.New("binding has an empty allow list")
	}
	for _, d := range pb.Allow {
		d = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(d), "."))
		if d == "" || strings.HasPrefix(d, "*.") || strings.ContainsAny(d, "*/ ") {
			// v2 §0: every wildcard form that passed v1 validation handed the
			// attacker a destination he legitimately owns.
			return v, errors.New("binding allow list is not exact hostnames")
		}
		v.Allow = append(v.Allow, d)
	}
	if len(pb.Headers) == 0 {
		return v, errors.New("binding has an empty header list")
	}
	for _, h := range pb.Headers {
		h = strings.ToLower(strings.TrimSpace(h))
		if h == "" || strings.ContainsAny(h, " \t\r\n:") {
			return v, errors.New("binding header list is not header names")
		}
		v.Headers = append(v.Headers, h)
	}
	return v, nil
}

// jsonUnquoteInto decodes a JSON string literal into dst without ever producing
// a Go string. dst must be at least len(raw) — a decoded JSON string is never
// longer than its literal.
//
// Written out rather than delegated to encoding/json because every route
// through encoding/json for a string field produces an immutable, unwipeable
// heap string, and this is the ONE field where that matters.
func jsonUnquoteInto(raw, dst []byte) (int, error) {
	if len(raw) < 2 || raw[0] != '"' || raw[len(raw)-1] != '"' {
		return 0, errors.New("credential is not a JSON string")
	}
	body := raw[1 : len(raw)-1]
	n := 0
	for i := 0; i < len(body); {
		c := body[i]
		if c != '\\' {
			if n >= len(dst) {
				return 0, errors.New("credential does not fit")
			}
			dst[n] = c
			n++
			i++
			continue
		}
		i++
		if i >= len(body) {
			return 0, errors.New("credential ends in a dangling escape")
		}
		var lit byte
		switch body[i] {
		case '"':
			lit = '"'
		case '\\':
			lit = '\\'
		case '/':
			lit = '/'
		case 'b':
			lit = '\b'
		case 'f':
			lit = '\f'
		case 'n':
			lit = '\n'
		case 'r':
			lit = '\r'
		case 't':
			lit = '\t'
		case 'u':
			r, adv, err := jsonUnescapeRune(body[i:])
			if err != nil {
				return 0, err
			}
			i += adv
			if n+utf8.RuneLen(r) > len(dst) {
				return 0, errors.New("credential does not fit")
			}
			n += utf8.EncodeRune(dst[n:], r)
			continue
		default:
			return 0, errors.New("credential has an invalid escape")
		}
		if n >= len(dst) {
			return 0, errors.New("credential does not fit")
		}
		dst[n] = lit
		n++
		i++
	}
	return n, nil
}

// jsonUnescapeRune decodes a \uXXXX (plus a trailing surrogate pair, if any)
// starting at s[0]=='u'. Returns the rune and how many bytes of s it consumed.
func jsonUnescapeRune(s []byte) (rune, int, error) {
	hex4 := func(b []byte) (rune, bool) {
		if len(b) < 4 {
			return 0, false
		}
		var v rune
		for _, c := range b[:4] {
			v <<= 4
			switch {
			case c >= '0' && c <= '9':
				v |= rune(c - '0')
			case c >= 'a' && c <= 'f':
				v |= rune(c-'a') + 10
			case c >= 'A' && c <= 'F':
				v |= rune(c-'A') + 10
			default:
				return 0, false
			}
		}
		return v, true
	}
	r, ok := hex4(s[1:])
	if !ok {
		return 0, 0, errors.New("credential has a malformed \\u escape")
	}
	adv := 5
	if utf16.IsSurrogate(r) {
		if len(s) >= 11 && s[5] == '\\' && s[6] == 'u' {
			if r2, ok2 := hex4(s[7:]); ok2 {
				if dec := utf16.DecodeRune(r, r2); dec != utf8.RuneError {
					return dec, 11, nil
				}
			}
		}
		return utf8.RuneError, adv, nil
	}
	return r, adv, nil
}

// ───────────────────────────── the lease client ────────────────────────────

type leaseRequest struct {
	SandboxIDs []string         `json:"sandboxIds"`
	Have       map[string]int64 `json:"have"`
	// KeyEvents: keys of these sandboxes that ran out or were switched since the
	// last request (egressfailover.go). A CP that predates it ignores it.
	KeyEvents []keyEvent `json:"keyEvents,omitempty"`
}

type leaseItem struct {
	SandboxID string        `json:"sandboxId"`
	Status    string        `json:"status"`
	Epoch     int64         `json:"epoch"`
	Reason    string        `json:"reason,omitempty"`
	Bundle    *sealedBundle `json:"bundle,omitempty"`
	// Per-item expiry, for an `unchanged` item. Optional: the CP issues one
	// window per response today, so these are normally empty and the
	// response-level pair is used.
	NotAfter   string `json:"notAfter,omitempty"`
	TTLSeconds int64  `json:"ttlSeconds,omitempty"`
	// Auth is the detached authenticator over an `unchanged` item's window and
	// epoch. Same seal, same AAD, same key-commitment as a bundle; the plaintext
	// is the fixed unchangedAuthPlaintext, because everything worth binding is
	// already in the AAD.
	//
	// It is the reason this verdict is not the response's one fail-open path,
	// and it has to be DECLARED to be read: encoding/json silently discards a
	// field the struct does not name, so a host missing it verifies the epoch
	// and arms whatever window the response asked for. `ok` items carry no
	// `auth` (the bundle IS the authenticator) and `denied` items need none
	// (they fail safe), so it belongs on the item rather than on the response.
	Auth *sealedBundle `json:"auth,omitempty"`
}

// verifyUnchangedAuth checks an `unchanged` item's detached authenticator. The
// mirror of openUnchangedAuth in apps/api/src/orgSecrets/seal.ts, and it runs
// the SAME steps in the same order as openLeaseBundle — version/alg, shapes,
// X25519, HKDF, key commitment (constant time), AES-GCM with the AAD — because
// two different implementations of one scheme in one file is how the two drift.
//
// The header-covers-the-item check comes first and is not optional. The
// authenticator is a bearer proof about ONE (host, sandbox, epoch, notAfter,
// ttlSeconds) tuple; without comparing its header against the item it is
// attached to, an attacker re-states a genuine authenticator next to a forged
// item body and the host arms the forged window.
//
// Failures are uniform: nothing here says WHICH check failed to anyone but the
// host's own log, and the caller turns every one of them into "do not extend".
func verifyUnchangedAuth(b *sealedBundle, sandboxID string, epoch int64, notAfter string, ttlSeconds int64) error {
	if b == nil {
		return errors.New("item carries no authenticator")
	}
	if b.Epoch != epoch || b.NotAfter != notAfter || b.TTLSeconds != ttlSeconds {
		return errors.New("authenticator does not cover the item it is attached to")
	}
	if b.V != sealVersion {
		return fmt.Errorf("unsupported authenticator version %d", b.V)
	}
	if b.Alg != sealAlg {
		return fmt.Errorf("unsupported authenticator alg %q", b.Alg)
	}
	if sandboxID == "" {
		return errors.New("no sandbox id")
	}
	epk, err := base64.StdEncoding.DecodeString(b.Epk)
	if err != nil || len(epk) != x25519KeyBytes {
		return fmt.Errorf("authenticator epk must be base64 of %d bytes", x25519KeyBytes)
	}
	nonce, err := base64.StdEncoding.DecodeString(b.N)
	if err != nil || len(nonce) != sealNonceBytes {
		return fmt.Errorf("authenticator nonce must be base64 of %d bytes", sealNonceBytes)
	}
	ct, err := base64.StdEncoding.DecodeString(b.C)
	// EXACT length, not a lower bound: the plaintext is a compile-time constant,
	// so anything else is not this scheme and there is no reason to hand it to
	// gcm.Open. It also means the buffer below is sized by this file and never
	// by the response.
	if err != nil || len(ct) != sealTagBytes+len(unchangedAuthPlaintext) {
		return errors.New("authenticator ciphertext is the wrong length")
	}
	claimedCommit, err := base64.StdEncoding.DecodeString(b.Commit)
	if err != nil || len(claimedCommit) != sealCommitBytes {
		return fmt.Errorf("authenticator commitment must be base64 of %d bytes", sealCommitBytes)
	}

	priv, err := sealingIdentity()
	if err != nil {
		return err
	}
	// Derive our own public half rather than trusting kid_h: the HKDF salt must
	// be the REAL recipient key, and kid_h is an unauthenticated header hint.
	hostPub := priv.PublicKey().Bytes()
	if b.KidH != "" && !strings.EqualFold(b.KidH, sealingKid(priv)) {
		return errors.New("authenticator is addressed to a different sealing key")
	}
	epkPub, err := ecdh.X25519().NewPublicKey(epk)
	if err != nil {
		return fmt.Errorf("authenticator epk is not a usable X25519 point: %w", err)
	}
	shared, err := priv.ECDH(epkPub)
	if err != nil {
		return fmt.Errorf("authenticator epk is not a usable X25519 point: %w", err)
	}
	defer zeroBytes(shared)

	aad := sealAad(hostID, sandboxID, epoch, notAfter, ttlSeconds)
	salt := append(append([]byte{}, epk...), hostPub...)
	okm := make([]byte, sealKeyBytes+sealCommitBytes)
	if _, err := io.ReadFull(hkdf.New(sha256.New, shared, salt, aad), okm); err != nil {
		return fmt.Errorf("hkdf: %w", err)
	}
	defer zeroBytes(okm)
	if subtle.ConstantTimeCompare(okm[sealKeyBytes:], claimedCommit) != 1 {
		return errors.New("authenticator failed key commitment")
	}

	block, err := aes.NewCipher(okm[:sealKeyBytes])
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	// A plain heap buffer, not an arena scratch slot. The arena exists to keep
	// CREDENTIALS off the collectable heap; this plaintext is a public constant
	// that is in this file's source, and taking a scratch slot here would let a
	// burst of `unchanged` items fail with "scratch is busy" on a path whose
	// failure mode is dropping every lease it touches.
	pt, err := gcm.Open(make([]byte, 0, len(unchangedAuthPlaintext)), nonce, ct, aad)
	if err != nil {
		return errors.New("authenticator failed authentication")
	}
	if subtle.ConstantTimeCompare(pt, []byte(unchangedAuthPlaintext)) != 1 {
		// Reachable only if some other bundle sealed under this exact AAD is
		// pasted in as an authenticator — domain separation, cheap to keep.
		return errors.New("authenticator carries the wrong plaintext")
	}
	return nil
}

// leaseResponse accepts BOTH shapes the contract has been described in: a flat
// `items[]` carrying a per-item `status`, and the split `leases[]` / `revoked[]`
// / `unchanged[]`. Tolerating both costs twelve lines and removes an entire
// class of "the two halves shipped a week apart" outage; normalize() collapses
// them into one list so nothing downstream knows there were two.
type leaseResponse struct {
	Items     []leaseItem `json:"items"`
	Leases    []leaseItem `json:"leases"`
	Revoked   []leaseItem `json:"revoked"`
	Unchanged []leaseItem `json:"unchanged"`
	// The window this response issues. One per response — sealLeaseItems takes
	// a single {notAfter, ttlSeconds} for the whole batch — so an `unchanged`
	// item re-arms against these.
	NotAfter   string `json:"notAfter,omitempty"`
	TTLSeconds int64  `json:"ttlSeconds,omitempty"`
}

// normalize collapses whichever shape arrived into one list and pushes the
// response-level window down onto any item that did not carry its own.
func (r *leaseResponse) normalize() []leaseItem {
	fill := func(it leaseItem) leaseItem {
		if it.NotAfter == "" {
			it.NotAfter = r.NotAfter
		}
		if it.TTLSeconds == 0 {
			it.TTLSeconds = r.TTLSeconds
		}
		return it
	}
	out := make([]leaseItem, 0, len(r.Items)+len(r.Leases)+len(r.Unchanged)+len(r.Revoked))
	for _, it := range r.Items {
		out = append(out, fill(it))
	}
	for _, it := range r.Leases {
		if it.Status == "" {
			if it.Bundle != nil {
				it.Status = "ok"
			} else {
				it.Status = "unchanged"
			}
		}
		out = append(out, fill(it))
	}
	for _, it := range r.Unchanged {
		it.Status = "unchanged"
		out = append(out, fill(it))
	}
	for _, it := range r.Revoked {
		it.Status = "denied"
		out = append(out, fill(it))
	}
	return out
}

// cpPostStatus is postJSON with the status code returned rather than folded
// into an error string. The lease path needs to tell 403/410 (zeroize
// everything) from 423 (the sealing soak; wait) from a transport blip (do
// nothing and let expiry decide).
func cpPostStatus(path string, body, out any, timeout time.Duration) (int, error) {
	return cpPostStatusCtx(context.Background(), path, body, out, timeout)
}

func cpPostStatusCtx(ctx context.Context, path string, body, out any, timeout time.Duration) (int, error) {
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			return 0, err
		}
	}
	rctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(rctx, "POST", cpURL+path, &buf)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Transport: cpTransport}).Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return resp.StatusCode, fmt.Errorf("status=%d body=%s", resp.StatusCode, bytes.TrimSpace(b))
	}
	if out != nil {
		return resp.StatusCode, json.NewDecoder(resp.Body).Decode(out)
	}
	return resp.StatusCode, nil
}

// noteCPEpochs records the epochs the control plane asserts for sandboxes on
// this host. Fed from the lease response and (once the CP ships the field) from
// the heartbeat, which is the faster channel — a heartbeat runs every 5 s
// against the lease loop's 15 s.
func noteCPEpochs(m map[string]int64) {
	if len(m) == 0 {
		return
	}
	secretStore.Lock()
	for k, v := range m {
		secretStore.cpEpoch[k] = v
	}
	secretStore.Unlock()
}

// noteCPEpochFeed is the pre-truncation-flag entry point, kept so the host-agent
// builds against a main.go that has not learned to read `secretsEpochsTruncated`
// yet. It relies entirely on the cap fence in noteSecretsEpochFeed; the call
// site should pass the CP's own flag.
func noteCPEpochFeed(m map[string]int64) { noteSecretsEpochFeed(m, false) }

// noteSecretsEpochFeed is the HEARTBEAT's entry point. A non-nil map — even an
// empty one — is the CP saying "here is every sandbox on you that has secrets",
// which is a stronger statement than any lease response can make, and it is
// what lets secretSweep stop asking about sandboxes that have none.
//
// nil means the CP predates the field. The host then keeps asking about every
// sandbox it runs, which is correct and merely wasteful.
//
// ── truncated is not a hint ─────────────────────────────────────────────────
// The CP caps the feed at SECRETS_EPOCH_FEED_MAX (512, sorted by id so the same
// 512 win every beat) and sets `secretsEpochsTruncated` when it drops any. A
// host that took a truncated map as complete would stop asking about every
// sandbox past the 512th FOREVER — deterministically the same ones — so a
// binding added to one of them is never leased and its egress fails closed with
// no signal anywhere. Not a slow-fleet edge case either: 512 micro-VMs is one
// busy bare-metal box.
//
// The cap fence (len(m) >= secretsEpochFeedMax) is checked as well as the flag,
// and is the one that does not depend on a field arriving. A feed sitting
// exactly ON the cap is either truncated or a coincidence, and the cost of
// treating the coincidence as truncated is that the host asks about everything
// for one tick — which is the fail-open direction this whole feed already
// documents itself as taking. The flag makes it exact; the fence makes it
// correct without it.
func noteSecretsEpochFeed(m map[string]int64, truncated bool) {
	if m == nil {
		return
	}
	secretStore.Lock()
	changed := !secretStore.cpEpochFeed
	secretStore.cpEpochFeed = true
	// Assigned, not OR'd: the flag describes the LAST feed. A host that grew
	// past the cap and then shrank back under it must get its narrowing back.
	partial := truncated || len(m) >= secretsEpochFeedMax
	if partial != secretStore.cpEpochFeedPartial {
		changed = true
	}
	secretStore.cpEpochFeedPartial = partial
	if !partial {
		// A complete heartbeat feed is set membership, not a patch. Replace
		// stale epochs for bindings that were detached; held leases are still
		// kept in leaseWorthAsking long enough to receive the CP's denial.
		if len(secretStore.cpEpoch) != len(m) {
			changed = true
		} else {
			for k, v := range m {
				if secretStore.cpEpoch[k] != v {
					changed = true
					break
				}
			}
		}
		secretStore.cpEpoch = make(map[string]int64, len(m))
	}
	for k, v := range m {
		if partial {
			old, ok := secretStore.cpEpoch[k]
			if !ok || old != v {
				changed = true
			}
		}
		secretStore.cpEpoch[k] = v
	}
	secretStore.Unlock()
	if changed {
		// Epoch changes are rotations/revocations. Wake the single serialized
		// lease owner now; the 15 s timer remains only the lost-event fallback.
		wakeSecretLeaseReconcile()
	}
}

// applyLeaseItems installs, refreshes or zeroizes per the CP's per-item verdict.
func applyLeaseItems(items []leaseItem, now time.Time) {
	epochs := map[string]int64{}
	for i := range items {
		it := &items[i]
		if it.SandboxID == "" {
			continue
		}
		switch it.Status {
		case "denied":
			// Uniform reason by design; nothing to learn from it, so nothing is
			// logged from it beyond the zeroize line.
			zeroizeSandbox(it.SandboxID, "revoked by the control plane")
			markLeaseHydrated(it.SandboxID)
		case "unchanged":
			epochs[it.SandboxID] = it.Epoch
			markLeaseHydrated(it.SandboxID)
			if err := rearmLease(it, now); err != nil {
				// A window the host will not accept is not a reason to keep
				// serving on the old one: refusing the extension and letting
				// the current lease run out is the fail-closed direction.
				log.Printf("[secrets] %s: refusing the re-armed window: %v", it.SandboxID, err)
			}
		case "ok":
			epochs[it.SandboxID] = it.Epoch
			l, err := openLeaseBundle(it.Bundle, it.SandboxID, now)
			if err != nil {
				// A bundle that will not open is never a reason to keep the
				// previous one: the CP has moved on, so the old lease is at
				// best stale and at worst revoked.
				zeroizeSandbox(it.SandboxID, "sealed bundle refused")
				log.Printf("[secrets] %s: sealed bundle refused: %v", it.SandboxID, err)
				captureErr(err, "secretlease.open", map[string]string{"sandbox": it.SandboxID})
				continue
			}
			// A no-binding sandbox is a valid answer during restart hydration,
			// not a lease to retain. Keeping an empty lease makes
			// leaseWorthAsking select an ordinary sandbox every 15 seconds and
			// produces an endless "armed 0" loop. Mark the CP half hydrated and
			// leave no state behind; a stale local placeholder policy still
			// keeps itself selected (and fail-closed) until policy recovery
			// clears it.
			if len(l.bindings) == 0 {
				markLeaseHydrated(it.SandboxID)
				continue
			}
			// The datapath must be able to PROTECT these bindings before any
			// of them is installed. secretsPolicySupportsArming proves the
			// applied policy terminates TLS for every host in every binding's
			// allow-list, denies by default, and carries a transform rule that
			// actually places this binding's placeholder. Installing first and
			// checking later would leave a window in which secretBindingsFor
			// answers, armedFor builds a set, and the proxy substitutes onto a
			// connection it was about to splice.
			//
			// The usual failure here is pure ordering: a lease that beat
			// startVM's applyEgressPolicyToTap, or a rehydration still in
			// flight. It self-heals — the lease is not installed, so the next
			// tick sends no `have` for this sandbox and gets a fresh bundle.
			if err := secretsPolicySupportsArming(leaseViews(l), secretsProxyEntry(it.SandboxID)); err != nil {
				for i := range l.bindings {
					arenaRelease(l.bindings[i].ref)
				}
				zeroizeSandbox(it.SandboxID, "egress policy does not support arming")
				log.Printf("[secrets] %s: not arming — %v", it.SandboxID, err)
				continue
			}
			// Epoch change is a zeroize trigger in its own right — release the
			// old slots before the new lease takes their place.
			zeroizeSandbox(it.SandboxID, "superseded by a fresh lease")
			secretStore.Lock()
			secretStore.leases[it.SandboxID] = l
			secretStore.Unlock()
			markLeaseHydrated(it.SandboxID)
			// Drop connections spliced BEFORE this lease existed. Termination is
			// decided from the applied policy, so a placeholder-carrying policy
			// already forces every :443 connection through the proxy — but a
			// sandbox can be registered before its policy carries anything, and
			// a connection admitted in that window is raw for its whole life
			// (up to spliceMaxLifetime). Arming is the moment that stops being
			// acceptable: from here there is a credential to protect, so the
			// grandfathered ones have to go and be re-made under the terminating
			// path. The guest sees a dropped connection and reconnects.
			if n := closeSplicesFor(it.SandboxID); n > 0 {
				secretLog("closed %d pre-arm spliced connection(s) for %s", n, it.SandboxID)
			}
			log.Printf("[secrets] armed %d credential(s) for %s (epoch=%d, %s)",
				len(l.bindings), it.SandboxID, l.epoch, time.Until(l.expiry).Round(time.Second))
		default:
			log.Printf("[secrets] %s: unknown lease status %q — ignoring", it.SandboxID, it.Status)
		}
	}
	noteCPEpochs(epochs)
}

// rearmLease extends a held lease against a fresh window, applying exactly the
// same clock-skew refusal a sealed bundle gets. An item with no window (an
// older CP that answers `unchanged` with nothing else) leaves the lease alone,
// so it runs out on the schedule it was armed with.
//
// The epoch is asserted, not ignored: `unchanged` is only meaningful for the
// epoch the host asserted in `have`, and re-arming a lease whose epoch the CP
// has already moved past would be exactly the anti-rollback failure the epoch
// exists to prevent.
//
// The window is AUTHENTICATED before any of that. An item whose `auth` is
// missing or does not verify is refused here and nowhere else: the lease is
// left exactly as it was, NOT zeroized. That is the self-healing direction —
// the credential the guest is using keeps working until its armed window runs
// out, and once it enters the renewal window leaseOnce stops asserting `have`,
// so the CP answers with a real sealed bundle instead. Zeroizing on a refused
// extension would turn "the CP is one version behind" into a fleet-wide outage
// for every armed sandbox.
func rearmLease(it *leaseItem, now time.Time) error {
	if it.NotAfter == "" || it.TTLSeconds <= 0 {
		return nil
	}
	if err := verifyUnchangedAuth(it.Auth, it.SandboxID, it.Epoch, it.NotAfter, it.TTLSeconds); err != nil {
		return fmt.Errorf("re-arm window is not authenticated: %w", err)
	}
	notAfter, err := time.Parse(time.RFC3339, it.NotAfter)
	if err != nil {
		return fmt.Errorf("notAfter %q: %w", it.NotAfter, err)
	}
	expiry, err := armExpiry(now, notAfter, time.Duration(it.TTLSeconds)*time.Second)
	if err != nil {
		return err
	}
	secretStore.Lock()
	defer secretStore.Unlock()
	l := secretStore.leases[it.SandboxID]
	if l == nil {
		return nil
	}
	if l.epoch != it.Epoch {
		return fmt.Errorf("held epoch %d, response says %d", l.epoch, it.Epoch)
	}
	l.ttl = time.Duration(it.TTLSeconds) * time.Second
	if expiry.After(l.expiry) {
		l.expiry = expiry
	}
	return nil
}

// leaseOnce runs one reconcile pass. Returns an error only for a transport or
// host-level failure the caller should back off on.
//
// `have` is asserted for every held lease that is NOT about to expire, which is
// what lets the CP answer `unchanged` and skip re-sealing. See the header for
// why extending on `unchanged` is sound.
//
// Dropping `have` inside the renewal window is the FALLBACK, not the normal
// path: against a CP that re-arms, a lease never gets that close to expiry, so
// `have` is asserted continuously and nothing is ever re-sealed. Against one
// that answers `unchanged` with no window — an older CP, or one whose window
// this host refused for skew — the lease would otherwise expire while the host
// dutifully kept saying "I already have it". Dropping `have` forces a fresh
// sealed bundle instead, which is the only way back to an armed state.
func leaseOnce(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	now := time.Now()
	have := map[string]int64{}
	secretStore.RLock()
	for _, id := range ids {
		if l := secretStore.leases[id]; l != nil && time.Until(l.expiry) > l.renewFloor() {
			have[id] = l.epoch
		}
	}
	secretStore.RUnlock()

	for start := 0; start < len(ids); start += leaseBatchMax {
		end := start + leaseBatchMax
		if end > len(ids) {
			end = len(ids)
		}
		batch := ids[start:end]
		req := leaseRequest{SandboxIDs: batch, Have: map[string]int64{}, KeyEvents: takeKeyEvents(batch)}
		for _, id := range batch {
			if e, ok := have[id]; ok {
				req.Have[id] = e
			}
		}
		var resp leaseResponse
		code, err := cpPostStatusCtx(ctx, "/internal/hosts/"+hostID+"/secrets/lease", req, &resp, 20*time.Second)
		if err != nil {
			returnKeyEvents(req.KeyEvents)
		}
		switch {
		case err == nil:
			applyLeaseItems(resp.normalize(), now)
		case code == http.StatusForbidden || code == http.StatusGone:
			// The CP says this host may not hold credentials at all. That is
			// host-level, so it applies to every sandbox, not just this batch.
			zeroizeAllSecrets(fmt.Sprintf("control plane returned %d", code))
			return err
		case code == http.StatusLocked:
			// 423: the sealing key is not trusted yet (enrolment, or the soak
			// after a rotation). Expected, retryable, and NOT a reason to strip
			// live credentials — they expire on their own if it persists.
			return err
		default:
			return err
		}
	}
	return nil
}

// secretLeaseLoop is the whole steady-state of this file.
//
// Every tick, in this order: drop leases whose sandbox is gone, drop expired
// ones, drop unhealthy ones, then reconcile the rest with the CP. Sweeping
// before asking means a health flip or an expiry takes effect even when the CP
// is unreachable — the sweep is local and unconditional, and the network call
// is the only part that can fail.
//
// Backoff on failure is 1, 2, 4, 8, 16 s then every 30 s. A failed tick never
// zeroizes: a transient CP blip must not strip credentials from every sandbox
// on the host, and lease expiry is already the bound on how long a partitioned
// host can keep serving.
func secretLeaseLoop(ctx context.Context) {
	backoff := time.Duration(0)
	for {
		wait := secretLeaseTick
		if backoff > 0 {
			wait = backoff
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			zeroizeAllSecrets("graceful shutdown")
			return
		case <-secretLeaseWake:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
		case <-timer.C:
		}
		ids := secretSweep()
		if err := leaseOnce(ctx, ids); err != nil {
			if ctx.Err() != nil {
				continue
			}
			backoff = nextLeaseBackoff(backoff)
			log.Printf("[secrets] lease reconcile failed (%v) — retrying in %s", err, backoff)
			continue
		}
		backoff = 0
	}
}

// secretLeaseWake makes lifecycle/policy events a fast path without creating a
// second lease owner. The channel is deliberately size one: many events
// coalesce, and the 15 s timer remains the convergence/revocation fallback.
var secretLeaseWake = make(chan struct{}, 1)

func wakeSecretLeaseReconcile() {
	select {
	case secretLeaseWake <- struct{}{}:
	default:
	}
}

// nextLeaseBackoff is the failure schedule: 1, 2, 4, 8, 16 s then every 30 s.
// Extracted so the schedule is asserted by a test rather than by reading a
// switch inside a select inside a loop.
func nextLeaseBackoff(cur time.Duration) time.Duration {
	switch {
	case cur <= 0:
		return time.Second
	case cur < 16*time.Second:
		return cur * 2
	default:
		return 30 * time.Second
	}
}

// secretSweep applies every LOCAL zeroize trigger and returns the sandbox ids
// worth asking the CP about, in a stable order.
func secretSweep() []string {
	vmsMu.Lock()
	running := make(map[string]struct{}, len(vms))
	ids := make([]string, 0, len(vms))
	for id := range vms {
		running[id] = struct{}{}
		ids = append(ids, id)
	}
	vmsMu.Unlock()
	sort.Strings(ids)
	secretStore.RLock()
	held := make([]string, 0, len(secretStore.leases))
	expired := make([]string, 0, 4)
	nowT := time.Now()
	for id, l := range secretStore.leases {
		held = append(held, id)
		if nowT.After(l.expiry) {
			expired = append(expired, id)
		}
	}
	secretStore.RUnlock()

	for _, id := range held {
		if _, ok := running[id]; !ok {
			zeroizeSandbox(id, "sandbox no longer running on this host")
		}
	}
	for _, id := range expired {
		zeroizeSandbox(id, "lease expired")
	}
	// The health flip. Checked every tick precisely because condition 6
	// (anti-spoof) is owned by a 60 s reconciler in another file that can
	// disarm itself at any time without telling anyone.
	secretStore.RLock()
	held = held[:0]
	for id := range secretStore.leases {
		held = append(held, id)
	}
	secretStore.RUnlock()
	for _, id := range held {
		if ok, why := secretsHealthy(id); !ok {
			zeroizeSandbox(id, "health gate: "+why)
		}
	}
	return leaseWorthAsking(ids)
}

// leaseWorthAsking narrows the reconcile set.
//
// Asking the CP about every sandbox on the host every tick means a full authz
// chain plus a binding lookup per sandbox per 15 s, forever, for a fleet where
// almost nothing has a secret bound. Once the heartbeat has told us which
// sandboxes have a non-zero secrets_epoch, ask about those — plus anything
// whose APPLIED local policy carries a placeholder, anything we currently hold
// a lease for (so a revocation is still seen), and anything still unhydrated
// (so a restart still resolves).
//
// Local policy closes the heartbeat race without a timed "new sandbox" grace:
// policy registration happens before the redirect and directly wakes this
// loop. It also means an old or truncated CP feed costs no background lease
// requests for the ordinary epoch-0 majority. This is only an efficiency
// filter; entitlement is still decided by the CP on every request.
func leaseWorthAsking(ids []string) []string {
	secretStore.RLock()
	keep := make([]string, 0, len(ids))
	for _, id := range ids {
		if secretStore.cpEpoch[id] > 0 || secretStore.leases[id] != nil {
			keep = append(keep, id)
			continue
		}
		// The applied local policy is authoritative about whether a request can
		// carry a credential placeholder. This works even with an old/truncated
		// heartbeat feed and avoids asking the CP forever about every ordinary
		// epoch-0 sandbox on the host.
		if sandboxPolicyCarriesPlaceholder(id) {
			keep = append(keep, id)
			continue
		}
		if pending, _ := hydrationPendingLocked(id); pending {
			keep = append(keep, id)
		}
	}
	secretStore.RUnlock()
	return keep
}

func sandboxPolicyCarriesPlaceholder(sandboxID string) bool {
	proxyReg.RLock()
	defer proxyReg.RUnlock()
	for _, ent := range proxyReg.byIP {
		if ent != nil && ent.sandboxID == sandboxID {
			return ent.carriesPlaceholder
		}
	}
	return false
}

// ─────────────────────── restart hydration (design v2, part 3) ─────────────

// hydration tracks the sandboxes recovered from disk at agent start that have
// not yet had BOTH halves of their state re-established: the canonical egress
// policy re-applied to the kernel, and a first lease answer from the CP.
//
// Until both land the sandbox is UNHYDRATED and any substituting request for it
// must fail closed. The alternative — forward it bare — is the failure this
// whole mechanism exists to prevent: a request that should have carried a
// credential going out without one, to a destination that may log the failure
// along with everything else about it.
//
// Steady state is an empty map: an entry is deleted the moment both halves are
// true, so the hot-path lookup is one map read on an empty map.
type hydrationState struct {
	policy bool
	lease  bool
}

var hydration = struct {
	sync.RWMutex
	m map[string]*hydrationState
}{m: map[string]*hydrationState{}}

func markHydrationPending(ids []string) {
	hydration.Lock()
	for _, id := range ids {
		if _, ok := hydration.m[id]; !ok {
			hydration.m[id] = &hydrationState{}
		}
	}
	hydration.Unlock()
}

func markPolicyHydrated(id string) { markHydrated(id, true, false) }
func markLeaseHydrated(id string)  { markHydrated(id, false, true) }

func markHydrated(id string, policy, lease bool) {
	hydration.Lock()
	defer hydration.Unlock()
	st, ok := hydration.m[id]
	if !ok {
		return
	}
	st.policy = st.policy || policy
	st.lease = st.lease || lease
	if st.policy && st.lease {
		delete(hydration.m, id)
	}
}

// hydrationPending reports whether a sandbox is still unhydrated, and which
// half is missing (for the host's log only).
func hydrationPending(id string) (bool, string) { return hydrationPendingLocked(id) }

// hydrationPendingLocked takes only the hydration lock, never secretStore's, so
// it is safe to call with secretStore held.
func hydrationPendingLocked(id string) (bool, string) {
	hydration.RLock()
	defer hydration.RUnlock()
	st, ok := hydration.m[id]
	if !ok {
		return false, ""
	}
	switch {
	case !st.policy && !st.lease:
		return true, "unhydrated after restart (egress policy + lease)"
	case !st.policy:
		return true, "unhydrated after restart (egress policy)"
	default:
		return true, "unhydrated after restart (lease)"
	}
}

// policyHydrationPending reports whether any recovered sandbox is still waiting
// for its egress policy. Only that half matters to the network: guest IPv6
// stays off until it is false (guestip6.go).
func policyHydrationPending() bool {
	hydration.RLock()
	defer hydration.RUnlock()
	for _, st := range hydration.m {
		if !st.policy {
			return true
		}
	}
	return false
}

// pendingHydrationIDs lists the sandboxes still waiting on either half.
func pendingHydrationIDs() []string {
	hydration.RLock()
	defer hydration.RUnlock()
	out := make([]string, 0, len(hydration.m))
	for id := range hydration.m {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// hydrateSecretLeases is boot step 1.53: one blocking lease pass for the
// sandboxes recovered from disk, then the steady-state loop.
//
// It MUST run after recoverEgressPolicies (1.51): the health gate requires a
// proxy registry entry and a bound listener, both of which only exist once the
// policy has been re-applied, so a lease armed before that would be zeroized by
// its own first health check.
//
// Best-effort and time-boxed. A CP that is slow or down at host boot must not
// hold the agent out of its poll loop — the sandboxes simply stay unhydrated
// (i.e. fail closed) until the loop gets an answer.
func hydrateSecretLeases(ctx context.Context) {
	if err := secretsBootHardening(); err != nil {
		log.Printf("[secrets] DISABLED: %v — no credential will be delivered on this host", err)
		return
	}
	if _, err := sealingIdentity(); err != nil {
		log.Printf("[secrets] DISABLED: %v — no credential will be delivered on this host", err)
		return
	}
	// Everything the datapath needs is in place, so start ADVERTISING the
	// capability. Set here and nowhere else: before this line the two DISABLED
	// returns above are still reachable, and a host that advertises a datapath
	// it does not have is exactly the failure the capability exists to prevent.
	// The synchronous minimal heartbeat below publishes it before any recovered
	// lease is requested; the regular 5-second heartbeat keeps it current.
	secretsDatapathUp.Store(true)
	startSealingAdvertiser()
	// Register necessarily advertised secretsV=0: at that point recovered VM
	// state and anti-spoofing did not exist yet, so claiming source-address
	// identity was safe would have been false. Publish the now-proven
	// capability synchronously before the boot lease pass instead of waiting
	// for the 5-second heartbeat. This removes the deterministic 423/fail-closed
	// window on every rolling host-agent restart.
	if err := publishSecretsCapability(); err != nil {
		log.Printf("[secrets] initial capability heartbeat failed: %v — recovered credentials stay fail closed until the regular heartbeat succeeds", err)
	}

	ids := secretSweep()
	if len(ids) > 0 {
		hctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		if err := leaseOnce(hctx, ids); err != nil {
			log.Printf("[secrets] boot lease pass failed (%v) — %d sandbox(es) stay unhydrated and fail closed until the loop succeeds",
				err, len(pendingHydrationIDs()))
		}
		cancel()
	}
	go func() { defer guard("secretLeaseLoop"); secretLeaseLoop(ctx) }()
}

// publishSecretsCapability is a deliberately minimal immediate heartbeat. It
// carries the full owned set because the heartbeat endpoint treats that field
// as authoritative for host ownership; sending only secretsV could make an
// otherwise valid recovery look empty to control-plane implementations that
// validate the two together. The regular heartbeat loop starts later and owns
// all expensive telemetry and stale-jail cleanup.
func publishSecretsCapability() error {
	owned, _ := ownedSandboxSnapshot()

	var resp struct {
		SecretsEpochs          map[string]int64 `json:"secretsEpochs"`
		SecretsEpochsTruncated bool             `json:"secretsEpochsTruncated"`
	}
	advertisedSecretsV := secretsCapability()
	body := map[string]any{
		"ownedSandboxes": owned,
		"secretsV":       advertisedSecretsV,
		// This is a heartbeat like any other as far as the control plane is
		// concerned, and every capability the CP REPLACES from the beat must be
		// on it. hosts.cas_trash_v reads absent as 0, so a minimal beat that
		// left this out would retract the quarantine-reader capability and
		// close the chunk sweep's gate every time secrets are republished.
		"casTrashV": cas.TrashWireVersion,
		// The CP deletes metadata.runnerKinds from a beat that omits it, so a
		// secret republish dropped this host to microVM-only placement until
		// the next 5 s beat.
		"runnerKinds": advertisedRunnerKinds(),
	}
	volBeatFields(body)
	if err := postJSON("/internal/hosts/"+hostID+"/heartbeat", body, &resp); err != nil {
		return err
	}
	noteAcceptedSecretsCapability(advertisedSecretsV)
	noteSecretsEpochFeed(resp.SecretsEpochs, resp.SecretsEpochsTruncated)
	return nil
}
