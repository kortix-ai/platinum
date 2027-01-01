// Org Secrets — the lease DECISION (design v2 §2).
//
// Everything in this file is PURE: rows in, decisions out, no db import, no
// Hono, no clock of its own. The HTTP handler in api/hosts.ts does the queries
// and the sealing; this decides who gets what. That split exists so the authz
// chain can be tested exhaustively without standing up a Postgres a live
// host-agent is polling (*.int.test.ts is forbidden here for exactly that
// reason), and so "does this step fail closed?" is answerable by reading one
// function instead of a 200-line route.
//
// ── THERE IS NO 403 FOR A NON-ENTITLED SANDBOX ─────────────────────────────
// v1 contradicted itself: §2 step 7 put non-entitled ids in `revoked[]`, step 8
// returned 403. A 403 fails the WHOLE batch. A host asks for up to 64 sandboxes
// at once, so a single id that migrated away one second ago would strip
// credentials from 63 innocent, running, entitled sandboxes — a self-inflicted
// outage triggered by the most ordinary event in the system. Results are
// therefore PER ITEM, and the response is 200 whenever the HOST-level gates
// pass.
//
// ── One uniform denial reason ──────────────────────────────────────────────
// Every non-entitled case answers the same string. Distinguishing "no such
// sandbox" from "belongs to another host" from "deleted" from "org suspended"
// hands any host — a machine credential sitting on hardware that runs untrusted
// guests — a fleet-wide existence and placement oracle it has no other way to
// obtain. It is one constant, `LEASE_DENY_REASON`, and there is a test that
// walks every denial path and asserts they are indistinguishable.

import { canonicalAllow, canonicalHeaders } from './crypto';
import type { SecretMode, SecretOnEcho } from './crypto';
import { isChatgptProvider, PROVIDERS } from '../agentProfiles/catalog';
import { chatgptSignInEnabled } from '../config';

/** The ONLY reason string a denied item ever carries. See header. */
export const LEASE_DENY_REASON = 'not-entitled';

/** Batch bound. 1..64 ids per request; the host-agent pages beyond that. */
export const LEASE_MIN_IDS = 1;
export const LEASE_MAX_IDS = 64;

/**
 * Sandbox states a credential may be leased for.
 *
 * `stopping` is in the set and v1 omitted it: /pause sets it IMMEDIATELY, long
 * before the VM is actually down, so leaving it out means a paused-but-still-
 * running box has its credentials stripped mid-request. `provisioning` is in
 * for the mirror-image reason — the binding must be armed before the guest's
 * first outbound packet, not after.
 *
 * Deliberately OUT: stopped, archived, failed-start, deleted, and anything
 * unknown. Unknown is out by construction (this is an allowlist), which is what
 * makes a future state default to no-credentials.
 */
export const LEASEABLE_SANDBOX_STATES: ReadonlySet<string> = new Set([
  'provisioning', 'starting', 'running', 'resuming', 'restoring', 'stopping',
]);

/**
 * Host states that may hold a lease. `draining` is included: a draining host is
 * still running every VM it holds, and cutting their credentials is an outage,
 * not a safety measure. `quarantined`, `lost`, `gone`, `installing`,
 * `verifying` are all out.
 */
export const LEASEABLE_HOST_STATES: ReadonlySet<string> = new Set(['ready', 'draining']);

/** A heartbeat older than this means we cannot claim to know what the host is doing. */
export const HEARTBEAT_MAX_AGE_MS = 30_000;

// ---------------------------------------------------------------------------
// Row shapes (exactly the columns the decision needs — nothing else is read)
// ---------------------------------------------------------------------------

export type HostGateRow = {
  id: string;
  state: string;
  lastHeartbeat: Date | null;
  sealingState: string;
  sealingPubkey: string | null;
  sealingTrustedAt: Date | null;
  /** End of the current key's trust soak, or null when there is none to serve
   *  (a host's FIRST key). See hosts.sealing_soak_until in db/schema.ts. */
  sealingSoakUntil: Date | null;
  /** hosts.secret_policy_v — see hostSupportsSecrets. NOT optional: an optional
   *  field is one a caller forgets to select, and a forgotten capability read
   *  fails OPEN. */
  secretPolicyV: number | null;
};

/** The columns any capability decision needs, and nothing else. Every gate —
 *  placement, bind, lease — takes exactly this. */
type HostCapabilityRow = { secretPolicyV: number | null };

// ---------------------------------------------------------------------------
// Host capability — can this host DELIVER a credential at all?
// ---------------------------------------------------------------------------

/**
 * The org-secret delivery wire version this control plane speaks.
 *
 * Mirrors `secretsWireVersion` in hosts/host-agent/cmd/host-agent/secretlease.go.
 * Bump BOTH when the lease/seal/substitute contract changes shape, and bump the
 * host first: the gate below refuses placement on anything that advertises less
 * than this, so the CP is always the last thing rolled.
 */
// v2 decouples credential transforms from the sandbox's default network
// verdict. Hosts must understand rule-only overlays on default-open policies;
// selecting a v1 host would accept the sandbox and then refuse to arm it.
export const SECRETS_WIRE_VERSION = 2;

/**
 * The delivery version a host must advertise to carry a PLACEHOLDER-mode
 * binding (org_secrets.mode = 'placeholder').
 *
 * v3 hosts understand a policy rule's `substitute` header names and the lease's
 * per-binding `mode`, and resolve a placeholder the guest wrote
 * (egresssecrets.go, substituteGuestRequest). A v2 binary drops a
 * substitute-only rule and then rejects the policy's proxy flag — the whole
 * policy, so every later start of the sandbox fails — which is why this is a
 * floor of its own rather than a bump of SECRETS_WIRE_VERSION: header-mode
 * sandboxes keep placing on every v2+ host while the fleet rolls, and only the
 * new mode waits for it. Mirrors `secretsWireVersion` in secretlease.go, which
 * TestWireVersionMatchesTheControlPlane pins.
 */
export const SECRETS_PLACEHOLDER_WIRE_VERSION = 3;

/** The one code every "this host cannot carry a credential" refusal answers. */
export const SECRETS_UNSUPPORTED_HOST = 'secrets_unsupported_host';

/**
 * The delivery version a host has been observed to advertise, floored at 0.
 *
 * Read from hosts.secret_policy_v, which the heartbeat rewrites from the beat's
 * `secretsV` on every tick (api/hosts.ts). The agent advertises the version it
 * implements AND has running — it reports 0 until its boot hardening and
 * sealing identity are in place, because until then it cannot arm anything.
 *
 * MISSING IS ZERO, and that is the entire point: null/absent is exactly what an
 * un-upgraded agent looks like, and an un-upgraded agent is the case this
 * function exists to catch. Anything unparseable (NaN, negative, a hand-edited
 * row) reads as 0 for the same reason — every ambiguity resolves to "cannot",
 * never to "probably can".
 */
export function hostSecretsWireV(host: HostCapabilityRow | null | undefined): number {
  const v = Number(host?.secretPolicyV ?? 0);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * May a sandbox that carries a credential live on this host?
 *
 * The gap this closes is not theoretical, and `netPolicyV` does not close it.
 * A transform rule is a v2 network-policy feature, so EVERY host in the fleet
 * already satisfies `netPolicyV >= 2` — including one whose binary predates the
 * secrets datapath entirely. Such a host accepts the placeholder-bearing rule,
 * applies it, reports success, and then writes the LITERAL PLACEHOLDER into the
 * outbound header, because the layer that would substitute the credential (and
 * the layer that would fail the request closed when it cannot) does not exist in
 * that binary. The credential silently does not work and `pt_secret_…` — a
 * bearer capability for the sandbox — goes to the origin.
 *
 * So the capability is advertised SEPARATELY from the policy version, and it is
 * advertised by the half of the system that would have to implement it.
 *
 * Soak is deliberately NOT part of this. A host whose sealing key is inside its
 * trust soak is fully capable and will be serving credentials in under 15
 * minutes; refusing placement on it would drop a slice of fleet capacity after
 * every rotation, and the honest report for that state is `arming` (the lease
 * gate answers 423 and the state derivation reads it as not-yet-armed), not a
 * placement failure.
 */
export function hostSupportsSecrets(host: HostCapabilityRow | null | undefined): boolean {
  return hostSecretsWireV(host) >= SECRETS_WIRE_VERSION;
}

/** The delivery version a sandbox's bindings need from its host: 0 with none,
 *  the placeholder floor if any binding is placeholder mode, else the header
 *  floor. One function so every placement path (create, start, resume, move,
 *  bind) asks the same question. */
export function requiredSecretsWireV(modes: readonly (SecretMode | null | undefined)[]): number {
  if (modes.length === 0) return 0;
  return modes.some((m) => m === 'placeholder') ? SECRETS_PLACEHOLDER_WIRE_VERSION : SECRETS_WIRE_VERSION;
}

/** May a sandbox whose bindings need `required` live on this host? */
export function hostCarriesSecretsAt(host: HostCapabilityRow | null | undefined, required: number): boolean {
  return required <= 0 || hostSecretsWireV(host) >= required;
}

export type SandboxRow = {
  id: string;
  hostId: string | null;
  orgId: string;
  state: string;
  deletedAt: Date | null;
  secretsEpoch: number;
};

export type BindingRow = {
  id: string;
  sandboxId: string;
  orgId: string;
  secretId: string;
  envName: string;
  placeholder: string;
  revokedAt: Date | null;
  /** Set on a fallback key: the env name it stands in for, and its order. */
  fallbackFor?: string | null;
  fallbackRank?: number | null;
};

export type SecretRow = {
  id: string;
  orgId: string;
  currentGen: number;
  allow: string[];
  headers: string[];
  onEcho: SecretOnEcho;
  /** Absent reads as 'header' (a row fetched by a caller that predates it). */
  mode?: SecretMode;
  deletedAt: Date | null;
};

/** What actually gets sealed, per sandbox. The credential values live ONLY here. */
/** The env names a ChatGPT login is bound under, and nothing else a profile holds. */
const CHATGPT_ENVS = new Set(PROVIDERS.filter((p) => isChatgptProvider(p.id)).map((p) => p.env));

type LeasePayload = {
  sandboxId: string;
  epoch: number;
  bindings: Array<{
    bindingId: string;
    placeholder: string;
    envName: string;
    secretId: string;
    gen: number;
    allow: string[];
    headers: string[];
    onEcho: SecretOnEcho;
    /** Sent only for placeholder mode; a host reads its absence as 'header'. */
    mode?: SecretMode;
    /** A fallback key: the placeholder it stands in for, and its order. A host
     *  that predates it arms the binding and never uses it. */
    fallbackFor?: string;
    fallbackRank?: number;
    /** A ChatGPT login: the host answers 426 to a WebSocket handshake on its
     *  hosts, so Codex uses HTTPS at once (egressproxy.go). */
    refuseWebsocket?: true;
    value: string;
  }>;
};

/**
 * How long a host may keep one lease armed.
 *
 * BOTH halves are mandatory and neither is redundant. The host arms
 * `min(monotonic_now + ttlSeconds, wallclock notAfter)` and refuses a window
 * whose two expiries disagree by more than 60s, because the CP does not control
 * the host's clock: a host 10 minutes FAST reads every absolute expiry as
 * already past and hot-loops the lease endpoint, and a host 10 minutes SLOW
 * serves credentials ~15 minutes past a revocation. See seal.ts.
 */
export type LeaseWindow = {
  /** Absolute expiry, ISO-8601 UTC. Compared as the exact STRING it is sent as. */
  notAfter: string;
  /** Relative expiry in seconds, for the host's monotonic clock. */
  ttlSeconds: number;
};

/**
 * Per-item outcome. Three statuses, and the host's obligation for each:
 *
 *   denied     zeroize everything held for this sandbox, now.
 *   unchanged  the binding SET you hold is still current — re-arm the plaintext
 *              you already have against the response's fresh notAfter/ttl. This
 *              is safe to extend indefinitely because EVERY change that could
 *              revoke a credential bumps secrets_epoch in the same transaction
 *              (bind, unbind, revoke, rotate, secret delete), so a stale set can
 *              never come back `unchanged`. Suspension is not epoch-driven, and
 *              is handled a step earlier: a suspended org's sandbox fails
 *              entitlement and comes back `denied`, never `unchanged`.
 *   ok         replace the held set with EXACTLY the bundle's bindings; anything
 *              you hold that is not in it is revoked and must be zeroized.
 */
export type PlannedItem =
  | { sandboxId: string; status: 'denied'; reason: typeof LEASE_DENY_REASON }
  | { sandboxId: string; status: 'unchanged'; epoch: number }
  | { sandboxId: string; status: 'ok'; epoch: number; payload: LeasePayload };

// ---------------------------------------------------------------------------
// Host-level gate
// ---------------------------------------------------------------------------

type HostGateDenial = {
  status: 403 | 423 | 503;
  error: string;
  /** Machine-readable reason, where one exists. Only the capability refusal has
   *  one: it is the single denial an OPERATOR fixes (roll the agent) rather
   *  than waits out, and the same code answers a create or a bind that names a
   *  host with no datapath, so the three surfaces are greppable as one thing. */
  code?: typeof SECRETS_UNSUPPORTED_HOST;
};

/**
 * The host-level half of the chain, applied BEFORE any per-sandbox work.
 *
 * Runs after (and does not replace) the three gates that live outside this
 * module and must stay outside it, because each is enforced at a layer this
 * function cannot see:
 *   1. role === 'host'                  — the route
 *   2. hostConfinement ALLOWED          — the global auth middleware
 *   3. hostSelfGuard(:hostId == caller) — the route
 *
 * A failure here is a whole-request status, not a per-item one: these are facts
 * about the CALLER, so there is no innocent sibling to protect and nothing to
 * disclose (the host already knows its own state).
 *
 * 423 for the sealing gate specifically, so a host can tell "you are not
 * trusted yet, come back later" (retryable, expected during the soak) from
 * "you are not in a state to hold credentials at all" (503).
 *
 * The soak is read from `sealingSoakUntil` and NOT computed from
 * `sealingTrustedAt`. A window inferred from the trust timestamp applies to
 * every key a host ever advertises, including its FIRST — where there is no
 * prior key to protect, no rotation alert to beat, and therefore nothing the
 * delay buys except a freshly installed host that cannot serve a credential for
 * 15 minutes. The soak is a property of a key CHANGE, so it is stored as one.
 */
export function hostLeaseGate(host: HostGateRow | undefined, now: Date): HostGateDenial | null {
  if (!host) return { status: 403, error: 'unknown host' };
  if (!LEASEABLE_HOST_STATES.has(host.state)) {
    return { status: 503, error: `host state ${host.state} may not hold secret leases` };
  }
  const hb = host.lastHeartbeat?.getTime();
  if (hb === undefined || Number.isNaN(hb) || now.getTime() - hb > HEARTBEAT_MAX_AGE_MS) {
    return { status: 503, error: 'host heartbeat is stale' };
  }
  // The capability gate, and 423 rather than 403/410 on purpose. The agent
  // treats 403/410 as "you may not hold credentials at all" and zeroizes
  // EVERYTHING on the host (leaseOnce), so grading a capability mismatch that
  // way would strip live credentials from every armed sandbox the moment a CP
  // that knows about `secretsV` meets a fleet that does not yet advertise it.
  // 423 is the retryable "not yet" the sealing soak already uses: no new bundle
  // is sealed, nothing armed is torn down, and what is held expires on its own
  // window if the host really has lost the datapath (a rollback).
  if (!hostSupportsSecrets(host)) {
    return {
      status: 423,
      // Name BOTH causes. secretsCapability() is an AND of two things — the
      // datapath being up and anti-spoof actually enforcing — and a host whose
      // agent is new enough still advertises 0 while PT_L2_ISOLATION is left at
      // its 'audit' default. "upgrade the host agent" sent a real operator to
      // roll binaries that were already current, while a bound sandbox retried
      // this 423 every 30s. A message that names one of two causes is worse
      // than one that names neither, because it is followed.
      error:
        `host does not advertise the org-secret datapath (secretsV ${hostSecretsWireV(host)} < ${SECRETS_WIRE_VERSION}). ` +
        `Either the host agent predates it, or PT_L2_ISOLATION is not 'enforce' on that host ` +
        `(anti-spoof must drop, not audit, before a credential can be delivered).`,
      code: SECRETS_UNSUPPORTED_HOST,
    };
  }
  if (host.sealingState !== 'trusted' || !host.sealingPubkey || !host.sealingTrustedAt) {
    return { status: 423, error: 'host has no trusted sealing key' };
  }
  // The soak. Set only by a pubkey CHANGE, so a first-time key passes straight
  // through and a rotation is quarantined for the whole window. `> now` and not
  // `>=`: the boundary instant is usable, which is what makes `usableAt` in the
  // advertisement response a promise the gate actually keeps.
  if (host.sealingSoakUntil && host.sealingSoakUntil.getTime() > now.getTime()) {
    return { status: 423, error: 'host sealing key is within its trust soak' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Per-sandbox / per-binding decision
// ---------------------------------------------------------------------------

/**
 * Is this sandbox one the calling host may hold credentials for?
 *
 * Every branch returns the same false, and the caller turns every false into
 * the same string. Do not "improve" this by returning a reason.
 */
export function sandboxEntitled(hostId: string, sbx: SandboxRow | undefined, suspendedOrgs: ReadonlySet<string>): boolean {
  if (!sbx) return false;                                   // unknown id
  if (sbx.deletedAt !== null) return false;                 // soft-deleted
  if (sbx.hostId !== hostId) return false;                  // placed elsewhere (or nowhere)
  if (!LEASEABLE_SANDBOX_STATES.has(sbx.state)) return false;
  if (suspendedOrgs.has(sbx.orgId)) return false;           // org frozen or deleted (api/hosts.ts)
  return true;
}

/**
 * Is this binding still spendable, and does the org identity hold ACROSS all
 * three rows?
 *
 * The org triple-assert (binding.orgId === secret.orgId === sandbox.orgId) is
 * the check v1's chain did not have: it verified host placement and liveness
 * only. Without it, one bad INSERT into sandbox_secret_bindings — a table whose
 * sandbox_id deliberately carries no FK, because db/schema.ts re-exports this
 * module and an FK would close an import cycle — hands org A's credential to
 * org B's sandbox, with every other gate passing. It is cheap, it is the last
 * line, and it is not redundant with anything above it.
 */
export function bindingEntitled(b: BindingRow, secret: SecretRow | undefined, sbx: SandboxRow): boolean {
  if (b.revokedAt !== null) return false;
  if (!secret) return false;
  if (secret.deletedAt !== null) return false;
  if (b.orgId !== secret.orgId) return false;
  if (b.orgId !== sbx.orgId) return false;
  return true;
}

export type PlanInput = {
  hostId: string;
  /** Request order, already deduped by planLease. */
  sandboxIds: readonly string[];
  /** Host's claimed current epoch per sandbox. Purely an optimisation. */
  have: Readonly<Record<string, number>>;
  sandboxes: ReadonlyMap<string, SandboxRow>;
  /** Live bindings keyed by sandbox id. May contain revoked rows; they are filtered. */
  bindings: ReadonlyMap<string, readonly BindingRow[]>;
  secrets: ReadonlyMap<string, SecretRow>;
  suspendedOrgs: ReadonlySet<string>;
  /**
   * Decrypt one binding's credential. Returns null when the envelope will not
   * open (wrong keyring, a hand-edited allow[] that no longer matches the AAD,
   * a missing version row). A null DROPS the binding — it never fails the
   * sandbox and it never surfaces a reason, because "this secret's ciphertext
   * is broken" is not something a host may learn.
   */
  open: (secret: SecretRow, binding: BindingRow) => string | null;
};

/**
 * Turn a batch of sandbox ids into per-item decisions.
 *
 * Ordering note: the `have`/unchanged shortcut is evaluated AFTER entitlement,
 * never before. Checking it first would let a host skip the authz chain for any
 * sandbox by asserting the right epoch, which is precisely backwards — the
 * cheap path must never be the unauthenticated one.
 *
 * A sandbox that is entitled but has zero live bindings comes back `ok` with an
 * empty payload rather than `denied`. The host zeroizes either way, but `ok`
 * keeps the denial signal meaning exactly one thing, and it discloses nothing:
 * the host already knows which sandboxes it is running.
 */
export function planLease(input: PlanInput): PlannedItem[] {
  const seen = new Set<string>();
  const out: PlannedItem[] = [];

  for (const rawId of input.sandboxIds) {
    if (seen.has(rawId)) continue;      // dedupe, first-seen order preserved
    seen.add(rawId);

    const sbx = input.sandboxes.get(rawId);
    if (!sandboxEntitled(input.hostId, sbx, input.suspendedOrgs)) {
      out.push({ sandboxId: rawId, status: 'denied', reason: LEASE_DENY_REASON });
      continue;
    }
    // sandboxEntitled proved it non-undefined.
    const sandbox = sbx as SandboxRow;
    const epoch = sandbox.secretsEpoch;

    if (Object.prototype.hasOwnProperty.call(input.have, rawId) && input.have[rawId] === epoch) {
      out.push({ sandboxId: rawId, status: 'unchanged', epoch });
      continue;
    }

    const payload: LeasePayload = { sandboxId: rawId, epoch, bindings: [] };
    const rows = input.bindings.get(rawId) ?? [];
    for (const b of rows) {
      const secret = input.secrets.get(b.secretId);
      if (!bindingEntitled(b, secret, sandbox)) continue;
      // A fallback with nothing to stand in for is not worth handing out.
      const first = b.fallbackFor
        ? rows.find((r) => r.envName === b.fallbackFor && !r.fallbackFor && bindingEntitled(r, input.secrets.get(r.secretId), sandbox))
        : undefined;
      if (b.fallbackFor && !first) continue;
      const s = secret as SecretRow;
      const value = input.open(s, b);
      if (value === null) continue;
      payload.bindings.push({
        bindingId: b.id,
        placeholder: b.placeholder,
        envName: b.envName,
        secretId: s.id,
        gen: s.currentGen,
        // CANONICALIZED, never the raw stored column. The AAD authenticates
        // canonList(allow) / canonList(headers) — the normalized, deduped set —
        // so shipping `s.allow` verbatim means the bytes the host ENFORCES are
        // not the bytes the tag AUTHENTICATED, and the gap is exactly the size
        // of the difference between the two sides' notions of whitespace.
        //
        // Concretely: `UPDATE org_secrets SET allow='["﻿api.stripe.com"]'`.
        // JS String.trim strips U+FEFF, so canonList sees "api.stripe.com", the
        // AAD is byte-identical, and openSecret SUCCEEDS with no alert. Go's
        // egresspolicy.NormalizeHost trims by unicode.IsSpace, which does not
        // include U+FEFF — so the host would receive "﻿api.stripe.com",
        // match nothing, count the binding unresolved, and fail every
        // credentialed request closed. A silent, un-diagnosable denial produced
        // by precisely the DB edit the AAD exists to catch.
        //
        // Sending the canonical form makes enforced == authenticated by
        // construction, so there is no second normalization to keep in sync.
        // (The two implementations still sort differently above U+FFFF —
        // Buffer.compare vs UTF-16 code units — which is immaterial: allow and
        // headers are SETS to the matcher, and the set is identical.)
        allow: canonicalAllow(s.allow),
        headers: canonicalHeaders(s.headers),
        onEcho: s.onEcho,
        // Omitted for header mode so a header-mode payload stays byte-identical
        // to what every host has always parsed.
        ...(s.mode === 'placeholder' ? { mode: 'placeholder' as const } : {}),
        ...(first ? { fallbackFor: first.placeholder, fallbackRank: b.fallbackRank ?? 0 } : {}),
        ...(s.mode === 'placeholder' && CHATGPT_ENVS.has(b.fallbackFor ?? b.envName) && chatgptSignInEnabled(b.orgId) ? { refuseWebsocket: true as const } : {}),
        value,
      });
    }
    out.push({ sandboxId: rawId, status: 'ok', epoch, payload });
  }
  return out;
}

// ---------------------------------------------------------------------------
// What the host ACKNOWLEDGES holding
// ---------------------------------------------------------------------------

/**
 * The epoch each sandbox's host asserts it currently HOLDS, from this request.
 *
 * ── Why this is not "the epoch we just sent" ────────────────────────────────
 * sandboxes.secrets_leased_epoch used to be advanced whenever the CP SEALED a
 * bundle. Sending is not holding. Between the two the host still has to decrypt
 * the bundle, verify the key commitment, refuse it on clock skew, prove its
 * applied egress policy can actually carry every placeholder, install it in the
 * arena and drop the connections that predate it — and it can fail, or die, at
 * any of those. So GET /v1/sandboxes/:id/secrets reported `armed` for a
 * credential that answered 503 for several more seconds (observed twice in live
 * testing, probed 5 s and 8 s after the CP said `armed`).
 *
 * `have` is the host's own statement that it HOLDS an epoch: the agent builds
 * it from `secretStore.leases`, which is populated only after an arm fully
 * succeeds, and the request carrying it is authenticated by the host
 * credential and pinned to this host id. That makes it the acknowledgement the
 * column was always supposed to record.
 *
 * ── It does not freeze one epoch behind ─────────────────────────────────────
 * The agent re-asserts `have` on every 15 s tick for as long as it holds the
 * lease, so the steady state after a bind at epoch N is: tick 1 answers `ok`
 * with the N bundle and acknowledges nothing (the box reports `arming`); the
 * host arms it; tick 2 asserts have=N, gets `unchanged`, and N is recorded (the
 * box reports `armed`). The truthful cost is up to one tick of `arming` after a
 * bind, which is what was actually happening all along.
 *
 * ── An assertion ABOVE the planned epoch is dropped, not clamped ────────────
 * A host that asserts an epoch the CP never issued gets `ok` (planLease only
 * answers `unchanged` on an exact match), and stamping the planned epoch for it
 * would re-create the exact lie this function removes — the host does not hold
 * that set, it is being handed it right now. An assertion BELOW the planned
 * epoch is recorded as asserted: it is true, and it is the honest "the datapath
 * holds N-1 while we want N" reading that makes `arming` mean something.
 *
 * `denied` is excluded: the host is being told to zeroize, whatever it claims.
 *
 * One consequence worth naming: a sandbox whose LAST binding was removed is
 * answered `ok` with an empty bundle forever, and the agent's health gate calls
 * a zero-binding lease unhealthy, so it never asserts `have` for it and its
 * leased epoch stops advancing. That is not a lie — there is nothing armed to
 * acknowledge — and the reported `state` is unaffected: with no bindings the
 * roll-up is `armed` (the datapath carries exactly what we want it to, which is
 * nothing) rather than something derived from this number.
 */
export function leaseAcknowledgements(
  items: readonly PlannedItem[],
  have: Readonly<Record<string, number>>,
): Array<{ sandboxId: string; epoch: number }> {
  const out: Array<{ sandboxId: string; epoch: number }> = [];
  for (const it of items) {
    if (it.status === 'denied') continue;
    if (!Object.prototype.hasOwnProperty.call(have, it.sandboxId)) continue;
    const asserted = Number(have[it.sandboxId]);
    if (!Number.isFinite(asserted) || asserted <= 0) continue;
    if (asserted > it.epoch) continue;           // never issued — see header
    out.push({ sandboxId: it.sandboxId, epoch: Math.floor(asserted) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The heartbeat epoch feed
// ---------------------------------------------------------------------------

/**
 * Ceiling on `secretsEpochs` in one heartbeat response.
 *
 * The feed is an OPTIMISATION, never an authorization input: it lets the host
 * narrow its 15s lease reconcile to the sandboxes that actually have a binding
 * instead of asking about every VM it holds, forever, on a fleet where almost
 * nothing has a secret bound. Entitlement is still decided per request by the
 * lease chain, so a wrong or missing feed costs load and nothing else.
 *
 * It is capped because the heartbeat is a 5s loop and an uncapped map is one
 * more thing that grows with the biggest host in the fleet. Past the cap the CP
 * says so (`secretsEpochsTruncated`) rather than silently shipping a partial
 * map: a host that treated a truncated map as complete would stop asking about
 * every sandbox that fell off the end, and a binding added to one of those
 * would never be armed. Truncated ⇒ the host must fall back to asking about
 * everything, which is exactly what it does when the field is absent.
 */
export const SECRETS_EPOCH_FEED_MAX = 512;

/**
 * Shape the heartbeat's epoch feed: sorted, deduped, capped.
 *
 * Sorted by id so the cap is deterministic — the same over-cap host gets the
 * same 512 sandboxes on every beat rather than a query-order lottery that would
 * make "which sandboxes are being fed" unreproducible during an incident.
 */
export function epochFeed(
  rows: readonly { id: string; secretsEpoch: number }[],
  max: number = SECRETS_EPOCH_FEED_MAX,
): { epochs: Record<string, number>; truncated: boolean } {
  const byId = new Map<string, number>();
  for (const r of rows) byId.set(r.id, Number(r.secretsEpoch ?? 0));
  const ids = Array.from(byId.keys()).sort();
  const kept = ids.slice(0, Math.max(0, max));
  const epochs: Record<string, number> = {};
  for (const id of kept) epochs[id] = byId.get(id)!;
  return { epochs, truncated: kept.length < ids.length };
}

/**
 * The audit metadata for a lease. Binding ids and gens ONLY.
 *
 * No value, no placeholder, no secret name, no allowlist. A placeholder is a
 * BEARER CAPABILITY for its sandbox (placeholder.ts), so an audit row carrying
 * one turns the audit log — which is readable by every org admin — into a
 * credential store. The binding id and gen are enough to answer "what was
 * delivered, and which version" during an incident, which is the entire job.
 */
export function leaseAuditMetadata(hostId: string, items: readonly PlannedItem[]): Record<string, unknown> {
  const issued: Array<{ b: string; g: number }> = [];
  let denied = 0;
  let unchanged = 0;
  for (const it of items) {
    if (it.status === 'denied') { denied++; continue; }
    if (it.status === 'unchanged') { unchanged++; continue; }
    for (const b of it.payload.bindings) issued.push({ b: b.bindingId, g: b.gen });
  }
  return {
    host_id: hostId,
    requested: items.length,
    denied,
    unchanged,
    sealed: items.filter((i) => i.status === 'ok').length,
    bindings: issued,
  };
}
