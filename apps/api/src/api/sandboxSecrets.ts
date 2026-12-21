// Org Secrets, addressed BY SANDBOX — the discovery + declarative-set surface.
//
// /v1/secrets owns the credential inventory (create, rotate, edit routing,
// delete) and a pair of imperative bind/unbind calls keyed on a binding id.
// Those stay exactly as they are: SDKs ship them, and this file adds nothing to
// them and removes nothing from them.
//
// What lives HERE is the other half of the question, the one an agent runtime
// actually asks:
//
//     GET    /v1/sandboxes/:id/secrets          what can this box spend, and is it live?
//     PUT    /v1/sandboxes/:id/secrets          make the set be exactly this
//     DELETE /v1/sandboxes/:id/secrets/:alias   drop one, by the name I gave it
//
// ── WHY A DECLARATIVE SET AND NOT MORE VERBS ───────────────────────────────
// Attaching credentials is configuration, and configuration converges. A caller
// that redeploys with three secrets should not have to diff against whatever the
// box happens to hold, work out which two to bind and which one to unbind, and
// get the ORDER right (unbind-then-bind and bind-then-unbind differ, because the
// header a secret lands in is claimed first-come). PUT computes that diff from
// the rows, in one transaction, with one epoch bump — so re-sending the same set
// is genuinely a no-op rather than a re-mint that forces every armed host to
// re-lease.
//
// ── THE AUTHORIZATION TRAP THIS FILE EXISTS INSIDE ─────────────────────────
// api/secrets.ts is mounted at TOP-LEVEL /v1/secrets on purpose: sandboxesRoute
// is mounted by four dispatch planes and two of them (the apps rollout loopback
// and the apps route loopback) run NO scope gate at all, and requiredScope()
// grades everything under /v1/sandboxes/… as `sandboxes:read|write`. So these
// routes are reachable:
//   * by a `sandbox:<id>` key — the credential handed to the agent INSIDE the
//     box, which is the one principal the whole transform-only design exists to
//     keep the credential away from, and
//   * through a loopback that grades nothing at all.
// Neither can be fixed by a path override (see requiredScope's own comment).
// Therefore EVERY MUTATING HANDLER HERE re-runs the three checks api/secrets.ts
// applies, in the same order and with the same bodies: keyringConfigured (503),
// canManageSecrets (403 owner_admin_only), hasSecretsUse (403
// insufficient_scope). A `sandbox:<id>` key fails the third — `secrets:use` is
// implied by nothing except '*' and 'secrets:*' — so a box can never arm itself.
//
// The GET is deliberately NOT gated that way. It returns DESCRIPTORS ONLY: no
// value, no placeholder, not even a redaction marker standing in for one. That
// is the whole point of it — an agent that cannot find out whether its
// credential is armed, and for which host, debugs a 503 from inside the box with
// no information at all.

import { Hono } from 'hono';
import { ulid } from 'ulid';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from '../db/global';
import { sandboxes, hosts } from '../db/schema';
import { orgSecrets, sandboxSecretBindings } from '../orgSecrets/schema';
import { keyringConfigured } from '../orgSecrets/crypto';
import { mint } from '../orgSecrets/placeholder';
import {
  LEASEABLE_SANDBOX_STATES,
  SECRETS_WIRE_VERSION,
  hostSecretsWireV,
  hostCarriesSecretsAt,
  requiredSecretsWireV,
} from '../orgSecrets/lease';
import {
  defaultPlaceholderEnvName, placeholderEnvConflictMessage, syncPlaceholderEnv,
} from '../orgSecrets/placeholderEnv';
import { fallbackAlias } from '../orgSecrets/keyFailover';
import {
  ALL_TRAFFIC, boundSecretHosts, deriveRules, derivedForSandbox, lockSandboxPolicy,
  secretTrustEnvConflicts, storedPolicy, unplacedBindings, withDerivedRules,
  PolicyCapError, policyCapCode,
  type DerivedForSandbox, type NetworkPolicy,
} from './network';
import {
  MAX_BINDINGS_PER_SANDBOX, SecretInputError, armWhenRunning, bumpSecretsEpoch,
  confirmRestoredPolicy, denyUnlessManager, handle, hasSecretsUse,
  isSecretId, jsonBody, parseAlias, parsePlaceholderEnvName, policyTarget, pushEffectivePolicy,
  POLICY_APPLY_WAIT_MS, readAlias, UNKNOWN_POLICY_STATE_MESSAGE,
} from './secrets';
import { agentProfilesEnabled } from '../config';
import { orgScope } from './_helpers';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { secretBindPaceWait, secretBindPacedResponse, spendSecretBindPace } from '../secretBindPace';

/**
 * Drop this control plane's cached row and env for a sandbox whose env a committed transaction here just changed
 * (syncPlaceholderEnv adds or removes a placeholder-mode binding's variable). /exec reads env_version and
 * metadata.envUnset from loadSbxCached's row (sandboxes.ts, 1 s), so a command sent right after a detach still saw the
 * removed variable, and right after an attach did not see the new one: the release gate on 1fa9ae80b (2026-12-07)
 * failed secrets.placeholder_env_substituted_on_egress on exactly that ("GIGA_PM_KEY is still in new commands' env
 * after detach"). Every other env write in sandboxes.ts calls invalidateSbx; these did not. Imported at call time:
 * sandboxes.ts imports this module.
 */
async function forgetCachedSandbox(id: string): Promise<void> {
  const { invalidateSbx } = await import('./sandboxes');
  invalidateSbx(id);
}

// ---------------------------------------------------------------------------
// The attach spec — ONE parser, shared with POST /v1/sandboxes
// ---------------------------------------------------------------------------

/** One requested attachment, after syntax validation but before the secret it
 *  names has been resolved. `ref` is a secret id OR a secret name. */
export type AttachSpec = {
  ref: string;
  /** Absent ⇒ default to the secret's own name once it is resolved. */
  alias: string | null;
  header: string | null;
  /** The alias of another entry this one is a further key for. Array order is
   *  the order the keys are used in (orgSecrets/keyFailover.ts). As the caller
   *  sent it: resolveAttachSet checks it, and drops it like any unknown field
   *  for an org without agent profiles, the only thing that asks for it. */
  fallbackFor?: unknown;
};

/** A spec whose `ref` resolved to a live secret in the caller's org. */
export type ResolvedAttach = {
  spec: AttachSpec;
  alias: string;
  header: string | null;
  fallbackFor?: string | null;
  fallbackRank?: number | null;
  secret: { id: string; name: string; allow: string[]; headers: string[]; currentGen: number; onEcho: string; mode: string };
};

/**
 * Parse the `secrets:` array both this file's PUT and POST /v1/sandboxes accept.
 *
 * Pure, and exported, because it is the whole of the request-shape contract and
 * every one of its refusals is something a caller has to be able to hit in a
 * test without a database.
 *
 * A bare string is the common case (`"secrets": ["stripe"]`) and means "this
 * secret, under its own name, in whichever header it permits". The object form
 * exists for the two things that cannot be defaulted: a second binding of the
 * same secret shape under a different key, and an explicit header when two
 * secrets compete for the same one on the same host.
 *
 * Refusals are ordered so the message names the first thing wrong with the
 * REQUEST rather than the first thing wrong with the database — a duplicate
 * alias is a typo the caller can see, while an unresolvable ref needs a query.
 */
export function parseAttachSpecs(raw: unknown, field = 'secrets'): AttachSpec[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new SecretInputError(`${field} must be an array`);
  if (raw.length > MAX_BINDINGS_PER_SANDBOX) {
    throw new SecretInputError(
      `a sandbox may hold at most ${MAX_BINDINGS_PER_SANDBOX} secret bindings (got ${raw.length})`,
      'binding_limit',
    );
  }
  const out: AttachSpec[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      if (entry.trim() === '') throw new SecretInputError(`${field}: empty entry`);
      out.push({ ref: entry.trim(), alias: null, header: null });
      continue;
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new SecretInputError(`${field}: every entry must be a secret id/name or an object`);
    }
    const e = entry as Record<string, unknown>;
    const ref = e.secret ?? e.secret_id ?? e.secretId ?? e.name;
    if (typeof ref !== 'string' || ref.trim() === '') {
      throw new SecretInputError(`${field}: every entry needs a secret id or name`);
    }
    // readAlias is what makes `alias` / `env_name` / `envName` one field with
    // three spellings — and makes two of them DISAGREEING a 400 rather than a
    // silent precedence rule.
    const aliasRaw = readAlias(e);
    const header = e.header ?? e.header_name ?? e.headerName;
    if (header !== undefined && header !== null && typeof header !== 'string') {
      throw new SecretInputError(`${field}: header must be a string`);
    }
    const fallbackFor = e.fallback_for ?? e.fallbackFor;
    out.push({
      ref: ref.trim(),
      ...(fallbackFor === undefined || fallbackFor === null ? {} : { fallbackFor }),
      alias: aliasRaw === undefined ? null : parseAlias(aliasRaw),
      // Lowercased because HTTP field names are case-insensitive and the
      // secret's `headers[]` is stored lowercased — comparing the two without
      // normalizing would refuse `Authorization` as "not permitted".
      header: header === undefined || header === null ? null : String(header).trim().toLowerCase(),
    });
  }
  return out;
}

/**
 * Resolve every spec against the org's live secrets in ONE query, then settle
 * the rest in memory.
 *
 * One query rather than one per entry: a 16-entry set inside a create
 * transaction is 16 round trips that all have to succeed before any capacity is
 * reserved, and each of them is a lock-holding read on the hot path.
 *
 * Every refusal here is SYNCHRONOUS and fatal to the request that carried it. A
 * sandbox that exists but cannot spend the credential it was created with is the
 * exact failure this whole surface is meant to kill — so an unresolvable name
 * fails the create rather than producing a box with a silently-missing secret.
 *
 * ── `forUpdate`: WHY THE BINDING PATH MUST LOCK ────────────────────────────
 * With no lock this is a read, and a read cannot carry a decision across the
 * write that acts on it. DELETE /v1/secrets/:id (which revokes and ERASES) and
 * PATCH /v1/secrets/:id (which rewrites allow[]/headers[] and rewraps) both take
 * the secret row FOR UPDATE, so a resolve that does not can be overtaken by
 * either one between "this secret exists and its headers permit this" and the
 * INSERT that binds it. The sandbox is then billed, running, and attached to a
 * credential that was erased, or one whose routing no longer places it — which
 * is the exact failure attach-at-create exists to prevent, arriving through the
 * one door it left open. Every caller that is about to WRITE a binding from this
 * result passes `forUpdate`; the cheap pre-checks (which only decide whether to
 * keep building) do not, and must not, because a pre-check holding a row lock
 * across a template build is its own outage.
 */
export async function resolveAttachSet(
  dbOrTx: any, orgId: string, specs: readonly AttachSpec[],
  opts: { forUpdate?: boolean } = {},
): Promise<ResolvedAttach[]> {
  if (specs.length === 0) return [];
  // WHERE THE SECRET ROWS ARE READ, AND WHY THE LOCK CAN VANISH.
  //
  // org_secrets is GLOBAL; the bindings this resolution feeds are REGIONAL
  // (db/ownership.ts). On a regional control plane the caller's transaction is
  // regional, so resolving there reads a replica — and `FOR UPDATE` on a
  // replicated copy needs UPDATE rights the regional role deliberately does not
  // have. Attaching a secret at create answered "permission denied for table
  // org_secrets" (us-east, 2026-09-17).
  //
  // So the read moves to the database that owns the rows, and the lock is
  // dropped there rather than faked: a lock in the global database could not
  // hold the regional binding insert anyway. What the lock bought — no delete
  // slipping between resolution and binding — is covered by the delete path's
  // ordering: it revokes the bindings FIRST and erases after, so a bind racing
  // a delete ends up revoked, and a lease that resolves nothing fails closed.
  const readFrom: any = GLOBAL_DB_IS_SEPARATE ? dbGlobal : dbOrTx;
  const lock = (q: any): any => (opts.forUpdate && !GLOBAL_DB_IS_SEPARATE ? q.for('update') : q);
  const refs: string[] = [...new Set(specs.map((s) => s.ref))];
  // Ids and names share one namespace at the API (`isSecretId` decides which a
  // ref is), so both columns are searched and matched back in memory. Each half
  // is SKIPPED when its list is empty rather than padded with a sentinel: an
  // empty ANY() binding is a version-dependent footgun (matches nothing, or
  // errors) and every other query here guards it the same way.
  const refIds = refs.filter((r) => isSecretId(r));
  const refNames = refs.filter((r) => !isSecretId(r));
  const byIdRows: Array<typeof orgSecrets.$inferSelect> = refIds.length
    ? await lock(readFrom.select().from(orgSecrets).where(and(
        eq(orgSecrets.orgId, orgId),               // resolution is ALWAYS in-org
        isNull(orgSecrets.deletedAt),
        inArray(orgSecrets.id, refIds),
      )))
    : [];
  const byNameRows: Array<typeof orgSecrets.$inferSelect> = refNames.length
    ? await lock(readFrom.select().from(orgSecrets).where(and(
        eq(orgSecrets.orgId, orgId),
        isNull(orgSecrets.deletedAt),
        inArray(orgSecrets.name, refNames),
      )))
    : [];
  const idMap = new Map(byIdRows.map((r) => [r.id, r]));
  const nameMap = new Map(byNameRows.map((r) => [r.name, r]));

  const profiles = agentProfilesEnabled(orgId);
  const out: ResolvedAttach[] = [];
  const seenSecret = new Set<string>();
  const seenAlias = new Set<string>();
  const ranks = new Map<string, number>();
  for (const spec of specs) {
    const row = isSecretId(spec.ref) ? idMap.get(spec.ref) : nameMap.get(spec.ref);
    if (!row) {
      throw new SecretInputError(`no such secret in this organization: ${JSON.stringify(spec.ref)}`, 'secret_not_found', 404);
    }
    if (seenSecret.has(row.id) && !(row.mode === 'placeholder' && profiles)) {
      // Two bindings of ONE secret on one sandbox is never what the caller
      // meant: the host substitutes each binding at most once per request, so
      // the second one lands in a second header on the same hosts and every
      // origin sees two copies of the same credential. Placeholder mode is
      // exempt: the proxy writes nothing there, so a second alias is the same
      // key under another env name, for a client that reads that one. Only
      // agent profiles ask for it, so without them it stays refused.
      throw new SecretInputError(`secret ${JSON.stringify(spec.ref)} is listed twice`, 'duplicate_secret');
    }
    seenSecret.add(row.id);
    const placeholderMode = row.mode === 'placeholder';
    // In placeholder mode the alias IS the env var the guest reads, so its
    // default is the secret's name as one (`openai-key` → OPENAI_KEY) and an
    // explicit one has to be a valid, unreserved env var name.
    const fallbackFor = profiles && spec.fallbackFor !== undefined ? parseAlias(spec.fallbackFor, 'fallback_for') : null;
    const fallbackRank = fallbackFor ? (ranks.get(fallbackFor) ?? 0) + 1 : null;
    if (fallbackFor) ranks.set(fallbackFor, fallbackRank!);
    const alias = fallbackFor ? spec.alias ?? fallbackAlias(fallbackFor, fallbackRank!) : placeholderMode
      ? parsePlaceholderEnvName(spec.alias ?? defaultPlaceholderEnvName(row.name))
      : spec.alias ?? row.name;
    if (placeholderMode && spec.header) {
      // A header claim says which header the PROXY writes into. In placeholder
      // mode the proxy writes nothing — the client decides where its own
      // variable goes, among the secret's headers — so a claim has no meaning.
      throw new SecretInputError(
        `secret ${JSON.stringify(row.name)} is placeholder mode: the client puts the variable in a header itself, so \`header\` does not apply`,
        'header_not_applicable',
      );
    }
    if (seenAlias.has(alias)) {
      throw new SecretInputError(
        `two entries resolve to the alias ${JSON.stringify(alias)} — give one of them an explicit alias`,
        'alias_conflict',
      );
    }
    seenAlias.add(alias);
    const headers = (row.headers ?? []) as string[];
    if (spec.header && !headers.includes(spec.header)) {
      // The AAD binds `headers[]`, so a header outside it is a destination the
      // ciphertext does not authorize. Refused here rather than at the derive,
      // where it would silently read as "this binding has nowhere to land".
      throw new SecretInputError(
        `secret ${JSON.stringify(row.name)} may not be written into ${JSON.stringify(spec.header)} — it permits ${headers.join(', ')}`,
        'header_not_permitted',
      );
    }
    out.push({
      spec, alias, header: spec.header, fallbackFor, fallbackRank,
      secret: {
        id: row.id, name: row.name, allow: (row.allow ?? []) as string[],
        headers, currentGen: row.currentGen, onEcho: row.onEcho, mode: row.mode ?? 'header',
      },
    });
  }
  for (const r of out) {
    if (!r.fallbackFor) continue;
    const first = out.find((o) => o.alias === r.fallbackFor && !o.fallbackFor);
    if (!first || first.secret.mode !== 'placeholder' || r.secret.mode !== 'placeholder') {
      throw new SecretInputError(
        `secret ${JSON.stringify(r.secret.name)}: fallback_for must name the alias of another entry in this list, and both secrets must be in placeholder mode`,
        'invalid_fallback',
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The read model
// ---------------------------------------------------------------------------

/** Is this credential in force on the datapath, on its way, or not going to be? */
type BindingState = 'armed' | 'arming' | 'unavailable';

/** Sandbox states in which a credential can be armed at all. Anything else means
 *  there is no live TAP and no proxy, so nothing is or will shortly be carrying
 *  it — which is `unavailable`, not `arming`. */
const ARMABLE_STATES = new Set(['running', ...LEASEABLE_SANDBOX_STATES]);

/**
 * The per-binding verdict, and the ONE definition of it.
 *
 * `armed`      the host has leased this sandbox's set at the epoch the control
 *              plane wants, the policy carries this binding's placeholder, and
 *              the sandbox is up. This is the only value that means "spend it".
 * `arming`     everything is consistent but the datapath has not caught up:
 *              still booting, or the lease cycle (~15s) has not run since the
 *              last change. Retry, do not reconfigure.
 * `unavailable` the host will refuse this credential and waiting will not help:
 *              the secret was deleted, the header it needs is taken by another
 *              binding, or the sandbox's egress policy cannot carry a credential
 *              at all. Something has to change before it can ever arm.
 *
 * The distinction is the entire value of this endpoint. "It isn't working" is
 * three completely different problems with three completely different fixes, and
 * from inside the box all three look like an HTTP 503.
 */
function bindingStateFor(args: {
  sandboxState: string;
  policyGaps: number;
  secretMissing: boolean;
  unplaced: boolean;
  epoch: number;
  leasedEpoch: number;
}): BindingState {
  if (args.secretMissing || args.unplaced || args.policyGaps > 0) return 'unavailable';
  if (!ARMABLE_STATES.has(args.sandboxState)) return 'unavailable';
  if (args.sandboxState !== 'running') return 'arming';
  return args.leasedEpoch >= args.epoch ? 'armed' : 'arming';
}

/** Worst-case roll-up. Zero bindings is `armed`: the datapath carries exactly
 *  what the control plane wants it to, which is nothing. */
function rollUp(states: readonly BindingState[]): BindingState {
  if (states.includes('unavailable')) return 'unavailable';
  if (states.includes('arming')) return 'arming';
  return 'armed';
}

/**
 * Everything GET /:id/secrets answers, built from rows the caller already has.
 *
 * Split out from the handler so the create path can reuse it verbatim for its
 * 201 body — a caller must not have to learn two shapes for the same fact, and
 * a second projection is how the two drift into disagreeing.
 *
 * NOTHING SECRET CROSSES THIS BOUNDARY. Not the value (which never leaves the
 * control plane at all), not the placeholder (a bearer capability for this
 * sandbox — whatever can put bytes on its egress can spend the credential), and
 * not a redaction marker standing in for one. `implied_egress` reports the
 * DOMAINS and the header NAMES, which are the two facts a developer needs to
 * understand why a request is or is not being intercepted, and which the
 * read-back of /:id/network already exposes.
 */
function describeSandboxSecrets(args: {
  sandboxId: string;
  sandboxState: string;
  epoch: number;
  leasedEpoch: number;
  policy: NetworkPolicy | null;
  derived: DerivedForSandbox;
  bindings: Array<{
    id: string; secretId: string; envName: string; headerName: string | null; placeholder: string;
    fallbackFor: string | null; fallbackRank: number | null; exhaustedUntil: Date | null;
  }>;
  secrets: Map<string, { name: string; allow: string[]; headers: string[]; currentGen: number; onEcho: string; mode?: string | null }>;
}): Record<string, unknown> {
  // Secret transforms are valid on both default-open and restricted bases.
  // Network reachability is represented by the composed overlay, not as a
  // binding-level blocked state.
  const gaps: string[] = [];
  const unplacedIds = new Set(unplacedBindings(args.derived).map((u) => u.bindingId));
  const items = args.bindings.map((b) => {
    const s = args.secrets.get(b.secretId);
    const state = bindingStateFor({
      sandboxState: args.sandboxState,
      policyGaps: gaps.length,
      secretMissing: !s,
      unplaced: unplacedIds.has(b.id),
      epoch: args.epoch,
      leasedEpoch: args.leasedEpoch,
    });
    // The header actually resolved by the derive, not the one requested: with no
    // explicit claim the derive picks the first free one, and reporting the
    // request instead of the outcome is how a caller ends up debugging a header
    // that was never written.
    const resolved = args.derived.rules
      .map((r) => Object.entries(r.headers).find(([, v]) => v === b.placeholder)?.[0])
      .find((h) => h !== undefined) ?? null;
    const placeholderMode = s?.mode === 'placeholder';
    return {
      binding_id: b.id,
      secret_id: b.secretId,
      secret_name: s?.name ?? null,
      alias: b.envName,
      env_name: b.envName,              // same field, the spelling SDKs ship
      mode: s?.mode ?? 'header',
      // Placeholder mode: the variable the guest reads. Never its value — the
      // placeholder is a capability for this sandbox and the sandbox already
      // has it in its own env.
      ...(placeholderMode && !b.fallbackFor ? { env: b.envName } : {}),
      // A further key for another alias, and its order.
      ...(b.fallbackFor ? { fallback_for: b.fallbackFor, fallback_rank: b.fallbackRank } : {}),
      ...(b.exhaustedUntil && b.exhaustedUntil > new Date() ? { exhausted_until: b.exhaustedUntil.toISOString() } : {}),
      hosts: s?.allow ?? [],
      // Header mode: the one header the proxy writes. Placeholder mode: none —
      // the client picks among `headers`.
      header: placeholderMode ? null : resolved ?? b.headerName ?? null,
      ...(placeholderMode ? { headers: s?.headers ?? [] } : {}),
      on_echo: s?.onEcho ?? null,
      gen: s?.currentGen ?? null,
      state,
    };
  });
  return {
    sandbox_id: args.sandboxId,
    epoch: args.epoch,
    leased_epoch: args.leasedEpoch,
    state: rollUp(items.map((i) => i.state as BindingState)),
    // With no requested bindings there is nothing for the policy to block.
    // This matters after final detach: the CP may deliberately remove its
    // synthesized bootstrap policy, and reporting that ordinary open sandbox
    // as "policy_blocked" would contradict the armed empty-set state.
    ...(items.length > 0 && gaps.length ? { policy_blocked: gaps } : {}),
    // Separate credential destinations from reachability exceptions. In open
    // mode the binding adds only transforms; claiming it also added a domain
    // allow would misdescribe the user's unchanged network posture.
    implied_egress: {
      network_mode: args.policy?.deny.includes(ALL_TRAFFIC) ? 'restricted' : 'open',
      credential_hosts: boundSecretHosts(args.derived),
      network_exceptions: args.policy?.deny.includes(ALL_TRAFFIC) ? boundSecretHosts(args.derived) : [],
      // Compatibility spelling: `domains` now means actual reachability
      // exceptions, not every destination carrying a transform.
      domains: args.policy?.deny.includes(ALL_TRAFFIC) ? boundSecretHosts(args.derived) : [],
      rules: Object.fromEntries(args.derived.rules.map((r) => [r.host, Object.keys(r.headers).sort()])),
      // Placeholder mode: per host, the header names a guest-written placeholder
      // may be swapped in. Absent when no binding is placeholder mode.
      ...(args.derived.rules.some((r) => r.substitute?.length)
        ? { substitute: Object.fromEntries(args.derived.rules.filter((r) => r.substitute?.length).map((r) => [r.host, r.substitute])) }
        : {}),
      proxy: args.derived.rules.length > 0,
    },
    secrets: items,
  };
}

// ---------------------------------------------------------------------------
// Shared handler plumbing
// ---------------------------------------------------------------------------

/** The three checks a MUTATING route here has to make for itself, because
 *  requiredScope() grades this path as `sandboxes:write` and cannot see that it
 *  is really a secrets operation. Same order and same bodies as api/secrets.ts,
 *  so the two surfaces refuse identically. */
function denyMutation(c: any, auth: AuthCtx): Response | null {
  if (!keyringConfigured()) {
    return c.json({
      error: 'org secrets are not configured on this control plane — set PT_SECRETS_ACTIVE_KID and PT_SECRETS_KEY_<KID>',
      code: 'secrets_unavailable',
    }, 503);
  }
  const deny = denyUnlessManager(c, auth);
  if (deny) return deny;
  if (!hasSecretsUse(auth)) {
    // The check that stops the `sandbox:<id>` key handed to the agent INSIDE the
    // box from arming itself: `secrets:use` is implied by nothing except '*' and
    // 'secrets:*', and a sandbox-scoped key carries neither.
    return c.json({
      error: "attaching an org secret requires the 'secrets:use' scope — it authorizes the egress proxy to "
        + 'write the credential onto this sandbox\'s outbound requests',
      code: 'insufficient_scope',
      required: 'secrets:use',
    }, 403);
  }
  return null;
}

/** Load the sandbox this route is about, org-scoped exactly as every other
 *  /v1/sandboxes/:id route is. `forUpdate` for the mutating paths, which need it
 *  to serialize two concurrent set-replaces on the same box. */
async function loadTarget(dbOrTx: any, c: any, forUpdate = false) {
  const auth = c.get('auth') as AuthCtx;
  const id = c.req.param('id');
  const q = dbOrTx.select({
    id: sandboxes.id, orgId: sandboxes.orgId, state: sandboxes.state, hostId: sandboxes.hostId,
    metadata: sandboxes.metadata, envVars: sandboxes.envVars, deletedAt: sandboxes.deletedAt,
    secretsEpoch: sandboxes.secretsEpoch, secretsLeasedEpoch: sandboxes.secretsLeasedEpoch,
  }).from(sandboxes).where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1);
  const [row] = forUpdate ? await q.for('update') : await q;
  return { id, auth, row };
}

const noSandbox = (c: any) => c.json({ error: 'sandbox not found', code: 'sandbox_not_found' }, 404);

/** The live binding rows + the secrets they name, for one sandbox. */
async function liveSet(dbOrTx: any, sandboxId: string) {
  const bindings = await dbOrTx.select({
    id: sandboxSecretBindings.id, secretId: sandboxSecretBindings.secretId,
    envName: sandboxSecretBindings.envName, headerName: sandboxSecretBindings.headerName,
    placeholder: sandboxSecretBindings.placeholder,
    fallbackFor: sandboxSecretBindings.fallbackFor, fallbackRank: sandboxSecretBindings.fallbackRank,
    exhaustedUntil: sandboxSecretBindings.exhaustedUntil,
  }).from(sandboxSecretBindings)
    .where(and(eq(sandboxSecretBindings.sandboxId, sandboxId), isNull(sandboxSecretBindings.revokedAt)));
  const ids: string[] = [...new Set(bindings.map((b: { secretId: string }) => b.secretId))] as string[];
  const rows = ids.length
    ? await dbOrTx.select({
        id: orgSecrets.id, name: orgSecrets.name, allow: orgSecrets.allow,
        headers: orgSecrets.headers, currentGen: orgSecrets.currentGen, onEcho: orgSecrets.onEcho,
        mode: orgSecrets.mode,
      }).from(orgSecrets).where(and(inArray(orgSecrets.id, ids), isNull(orgSecrets.deletedAt)))
    : [];
  const secrets = new Map<string, { name: string; allow: string[]; headers: string[]; currentGen: number; onEcho: string; mode: string }>(
    rows.map((r: any) => [r.id, {
      name: r.name, allow: (r.allow ?? []) as string[], headers: (r.headers ?? []) as string[],
      currentGen: r.currentGen, onEcho: r.onEcho, mode: r.mode ?? 'header',
    }]),
  );
  return { bindings, secrets };
}

/** The diff key. Two entries are THE SAME BINDING iff all three agree — the
 *  secret (what is spent), the alias (how it is addressed) and the header (where
 *  it lands). Any difference is a different attachment and gets a fresh row and
 *  a fresh placeholder. A fallback key also differs by what it stands in for and
 *  its order.
 *
 *  NUL separated, not space or colon separated: alias accepts '-' and '_' and
 *  header accepts every RFC 7230 token character, so a printable separator can
 *  be produced by the fields themselves and two different triples would collide
 *  onto one key — which in a set-replace means silently keeping the wrong row. */
const attachKey = (secretId: string, alias: string, header: string | null, fallbackFor?: string | null, rank?: number | null) =>
  `${secretId}\u0000${alias}\u0000${header ?? ''}${fallbackFor ? `\u0000${fallbackFor}\u0000${rank}` : ''}`;

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const sandboxSecretsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // Credential-adjacent responses are never cached, exactly as /v1/secrets does
  // it, and on errors too.
  .use('/:id/secrets', async (c, next) => {
    await next();
    try { c.res.headers.set('Cache-Control', 'no-store'); } catch { /* already sent */ }
  })
  .use('/:id/secrets/*', async (c, next) => {
    await next();
    try { c.res.headers.set('Cache-Control', 'no-store'); } catch { /* already sent */ }
  })

  // ── GET: the discovery answer ────────────────────────────────────────────
  //
  // Graded `sandboxes:read`, and deliberately readable by the `sandbox:<id>` key
  // inside the box. That key can already reach every other read on this sandbox,
  // and what it gets here is strictly less than GET /:id/network already gives
  // it: host names and header names, with no value and no placeholder.
  //
  // NOT gated on keyringConfigured. A control plane whose keyring was removed
  // still has binding rows, and "what is attached to this box" is exactly the
  // question an operator has in that situation.
  .get('/:id/secrets', handle(async (c) => {
    const { id, row } = await loadTarget(db, c);
    if (!row || row.deletedAt) return noSandbox(c);
    const [{ bindings, secrets }, derived] = await Promise.all([
      liveSet(db, id),
      derivedForSandbox(db, id),
    ]);
    return c.json(describeSandboxSecrets({
      sandboxId: id,
      sandboxState: row.state,
      epoch: Number(row.secretsEpoch ?? 0),
      leasedEpoch: Number(row.secretsLeasedEpoch ?? 0),
      policy: storedPolicy(row as { metadata?: unknown }),
      derived, bindings, secrets,
    }));
  }))

  // ── PUT: make the set be exactly this ────────────────────────────────────
  //
  // ── WHY AN UNCHANGED ENTRY KEEPS ITS ROW ──────────────────────────────────
  // The lazy implementation is revoke-everything-then-insert-everything, and it
  // is wrong in a way that is invisible in a test and expensive in production: a
  // new row means a new placeholder, a new placeholder means a different applied
  // policy, and the epoch bump makes every host holding this sandbox drop its
  // sealed bundle and re-lease. Re-sending a config that has not changed would
  // therefore disarm and re-arm every credential on the box — a multi-second
  // window on every deploy, for a request that changed nothing. So the diff is
  // computed on (secret, alias, header) and an unchanged entry is left strictly
  // alone.
  //
  // ONE transaction for the whole diff, and ONE epoch bump for the whole set.
  // Per-change bumps would make an N-change replace look like N separate
  // configurations to the host, each of which it would try to arm.
  .put('/:id/secrets', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyMutation(c, auth);
    if (deny) return deny;
    const paced = secretBindPaceWait(auth);
    if (paced !== null) return secretBindPacedResponse(paced);

    const body = await jsonBody(c);
    const specs = parseAttachSpecs(Array.isArray(body.secrets) ? body.secrets : body.secrets ?? [], 'secrets');

    const out = await db.transaction(async (tx) => {
      // The policy lock FIRST, before any row lock, so the acquisition order is
      // identical to bind's and no pair of these can deadlock.
      await lockSandboxPolicy(tx, c.req.param('id'));

      // ── THE SECRET ROWS BEFORE THE SANDBOX ROW ─────────────────────────────
      // FOR UPDATE, because what follows this read WRITES bindings against it: a
      // concurrent DELETE /v1/secrets/:id or a routing PATCH landing between the
      // resolve and the INSERT would attach a credential that has been erased, or
      // one whose new routing no longer places it. See resolveAttachSet.
      //
      // And in THIS order, matching POST /v1/secrets/bindings exactly, because
      // the order is what keeps it deadlock-free rather than merely usually
      // fine: DELETE /v1/secrets/:id takes the secret row and THEN updates every
      // sandbox bound to it (the epoch fan-out), so a transaction holding the
      // sandbox row while it waits for the secret closes a cycle Postgres can
      // only break by killing one of the two.
      //
      // The org the refs resolve in comes from an UNLOCKED peek: a sandbox's
      // org_id is immutable, and the authoritative load (org-scoped, FOR UPDATE,
      // below) is still what decides whether this caller may touch the box —
      // this read decides nothing. Skipped entirely for `secrets: []`, which
      // resolves no refs and so takes no secret locks.
      let resolved: ResolvedAttach[] = [];
      if (specs.length > 0) {
        const peek = await loadTarget(tx, c);
        if (!peek.row || peek.row.deletedAt || peek.row.state === 'deleted') return { kind: 'no_sandbox' as const };
        resolved = await resolveAttachSet(tx, peek.row.orgId, specs, { forUpdate: true });
      }

      const { id, row } = await loadTarget(tx, c, true);
      if (!row || row.deletedAt || row.state === 'deleted') return { kind: 'no_sandbox' as const };

      const pol = storedPolicy(row as { metadata?: unknown });

      // Can the HOST carry one? A binding derives a transform rule that this
      // sandbox's host will apply; a host with no substitution layer applies it
      // verbatim and puts the literal placeholder on the wire. Refuse the bind
      // rather than accept it and quietly never arm.
      // A placeholder-mode binding needs a host that resolves guest-written
      // placeholders (v3); any other the header-mode floor.
      const requiredV = requiredSecretsWireV(resolved.map((r) => (r.secret.mode === 'placeholder' ? 'placeholder' : 'header')));
      if (specs.length > 0 && row.hostId) {
        const [h] = await tx.select({ secretPolicyV: hosts.secretPolicyV })
          .from(hosts).where(eq(hosts.id, row.hostId)).limit(1);
        if (!hostCarriesSecretsAt(h, requiredV)) {
          return {
            kind: 'host_unsupported' as const,
            hostId: row.hostId,
            observedSecretsV: hostSecretsWireV(h),
            requiredV,
          };
        }
      }

      const { bindings: live } = await liveSet(tx, id);

      const want = new Map(resolved.map((r) => [attachKey(r.secret.id, r.alias, r.header, r.fallbackFor, r.fallbackRank), r]));
      const keep = new Map<string, { id: string; placeholder: string }>();
      const revoke: string[] = [];
      for (const b of live as Parameters<typeof describeSandboxSecrets>[0]['bindings']) {
        const k = attachKey(b.secretId, b.envName, b.headerName ?? null, b.fallbackFor, b.fallbackRank);
        if (want.has(k) && !keep.has(k)) keep.set(k, { id: b.id, placeholder: b.placeholder });
        else revoke.push(b.id);
      }
      const insert = resolved.filter((r) => !keep.has(attachKey(r.secret.id, r.alias, r.header, r.fallbackFor, r.fallbackRank)));

      // Existing bindings remain operable for backwards compatibility, but a
      // new attachment may not enter a guest whose user env overrides the
      // platform-managed CA bundle. Otherwise the proxy can be armed while the
      // caller's TLS stack rejects every transformed connection.
      const trustEnvConflicts = insert.length ? secretTrustEnvConflicts(row.envVars) : [];
      if (trustEnvConflicts.length) {
        return { kind: 'trust_env' as const, conflicts: trustEnvConflicts };
      }

      if (revoke.length === 0 && insert.length === 0) {
        return { kind: 'nochange' as const, id, row };
      }

      const now = new Date();
      let revokedByThisRequest: Array<{ id: string }> = [];
      if (revoke.length) {
        revokedByThisRequest = await tx.update(sandboxSecretBindings).set({ revokedAt: now })
          .where(and(
            inArray(sandboxSecretBindings.id, revoke),
            isNull(sandboxSecretBindings.revokedAt),
          ))
          .returning({ id: sandboxSecretBindings.id });
      }
      const insertedBindingIds: string[] = [];
      for (const r of insert) {
        const bindingId = `sb_${ulid()}`;
        await tx.insert(sandboxSecretBindings).values({
          id: bindingId, sandboxId: id, orgId: row.orgId, secretId: r.secret.id,
          envName: r.alias, headerName: r.header, placeholder: mint(),
          fallbackFor: r.fallbackFor, fallbackRank: r.fallbackRank,
        });
        insertedBindingIds.push(bindingId);
      }
      // The placeholder-mode env vars follow the new set: added for new rows,
      // removed for revoked ones. A conflict with a variable the tenant set
      // rolls the whole replace back.
      const envSync = await syncPlaceholderEnv(tx, id);
      if (envSync.conflict) throw new SecretInputError(placeholderEnvConflictMessage(envSync.conflict), 'env_name_conflict', 409);
      // ONE bump for the whole replace.
      await bumpSecretsEpoch(tx, [id]);
      const [epochRow] = await tx.select({ secretsEpoch: sandboxes.secretsEpoch })
        .from(sandboxes).where(eq(sandboxes.id, id)).limit(1);

      // Would the resulting set actually arm? Derived on `tx`, so it reads the
      // rows just written. Throwing is what rolls the whole replace back — a set
      // that produces a policy egresspolicy.Parse rejects must leave no row
      // behind, because that policy failing to apply fails every subsequent
      // start of the sandbox, not just the credential.
      const derived = await derivedForSandbox(tx, id);
      try {
        withDerivedRules(pol, derived.rules, boundSecretHosts(derived));
      } catch (e: any) {
        if (e instanceof PolicyCapError) {
          throw new SecretInputError(e.message, policyCapCode(e.cap), 409);
        }
        throw e;
      }
      const unplaced = unplacedBindings(derived);
      if (unplaced.length) {
        throw new SecretInputError(
          `this set leaves ${unplaced.length} binding(s) with no header of their own on `
          + `${[...new Set(unplaced.map((u) => u.host))].join(', ')}. One header on one host carries one credential, `
          + 'and the host refuses the whole sandbox\'s lease when any binding is unarmable — give the competing '
          + 'secrets explicit, different `header` values.',
          'header_already_bound', 409,
        );
      }

      return {
        kind: 'ok' as const, id, row, derived,
        revoked: revokedByThisRequest.map((b) => b.id),
        revokedAt: now,
        inserted: insert.map((r) => r.secret.id),
        insertedBindingIds,
        appliedEpoch: Number(epochRow?.secretsEpoch ?? 0),
      };
    });

    if (out.kind === 'ok') await forgetCachedSandbox(out.id);
    if (out.kind === 'ok' && out.insertedBindingIds.length) spendSecretBindPace(auth);
    if (out.kind === 'no_sandbox') return noSandbox(c);
    if (out.kind === 'host_unsupported') {
      // 409, not 503: unlike create, there is no other host to try — this
      // sandbox already lives on that one. Roll the host agent, then re-bind.
      return c.json({
        error: 'the host this sandbox runs on cannot carry an org secret — '
          + 'upgrade its host agent, then bind again',
        code: 'secrets_unsupported_host',
        host_id: out.hostId,
        observed_secrets_v: out.observedSecretsV,
        required_secrets_v: out.requiredV,
      }, 409);
    }
    if (out.kind === 'trust_env') {
      return c.json({
        error: 'a sandbox with org secrets cannot override the host-managed TLS trust environment',
        code: 'secret_tls_env_conflict',
        conflicts: out.conflicts,
      }, 409);
    }

    const id = out.id;
    if (out.kind === 'nochange') {
      // Identical set: no rows written, no epoch bump, NO push. Re-sending a
      // config must not cost every armed credential on the box a re-lease.
      await audit(c, 'sandbox.secrets.replace', {
        resourceType: 'sandbox', resourceId: id, sync: true,
        metadata: { changed: false, count: specs.length },
      });
      return c.json(await readState(id, out.row));
    }

    // Push the merged policy, exactly as bind does and through the same helper —
    // which re-reads under the policy lock on COMMITTED rows, so a concurrent
    // lockdown cannot be reverted by this push.
    if (out.row.state === 'running' && out.row.hostId) {
      const applied = await pushEffectivePolicy(id, POLICY_APPLY_WAIT_MS).catch(() => false);
      if (!applied) {
        // Undo, so a caller never holds a set the datapath is not carrying. The
        // inverse of the diff: un-revoke what was revoked, revoke what was
        // inserted, and bump again so the host re-leases the restored set.
        //
        // ── AND THEN PUSH IT, BECAUSE A FAILED APPLY MAY BE A TIMEOUT ────────
        // `pushEffectivePolicy` answers false both when the host REFUSED the
        // policy and when the control plane simply stopped waiting for it
        // (waitForCommand returns null on timeout while the command stays
        // queued). In the second case the host can install the new policy
        // seconds after this response is written, and restoring only the ROWS
        // leaves it enforcing transform rules whose placeholders belong to
        // bindings that no longer exist — which the proxy reads as "this request
        // WOULD have carried a credential" and fails CLOSED. So the rows are
        // restored AND re-pushed, and "the previous set is still in force" is
        // only claimed when that push is confirmed. See confirmRestoredPolicy.
        let restored = true;
        try {
          await db.transaction(async (tx) => {
            await lockSandboxPolicy(tx, id);
            const [current] = await tx.select({ secretsEpoch: sandboxes.secretsEpoch })
              .from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update');
            if (!current || Number(current.secretsEpoch) !== out.appliedEpoch) {
              throw new Error('sandbox secret bindings changed after this replace; refusing a stale rollback');
            }

            let undoneInsertCount = 0;
            if (out.insertedBindingIds.length) {
              const undone = await tx.update(sandboxSecretBindings).set({ revokedAt: new Date() })
                .where(and(
                  inArray(sandboxSecretBindings.id, out.insertedBindingIds),
                  isNull(sandboxSecretBindings.revokedAt),
                ))
                .returning({ id: sandboxSecretBindings.id });
              undoneInsertCount = undone.length;
            }

            let restoredRevokeCount = 0;
            if (out.revoked.length) {
              const restoredRows = await tx.update(sandboxSecretBindings).set({ revokedAt: null })
                .where(and(
                  inArray(sandboxSecretBindings.id, out.revoked),
                  eq(sandboxSecretBindings.revokedAt, out.revokedAt),
                  // A concurrent secret deletion can erase an already-revoked
                  // secret without touching this binding's timestamp. Never
                  // resurrect a binding whose credential no longer exists.
                  sql`EXISTS (
                    SELECT 1 FROM ${orgSecrets}
                     WHERE ${orgSecrets.id} = ${sandboxSecretBindings.secretId}
                       AND ${orgSecrets.deletedAt} IS NULL
                  )`,
                ))
                .returning({ id: sandboxSecretBindings.id });
              restoredRevokeCount = restoredRows.length;
            }
            if (
              undoneInsertCount !== out.insertedBindingIds.length
              || restoredRevokeCount !== out.revoked.length
            ) {
              throw new Error('replace rollback lost its mutation fence; refusing a partial restore');
            }
            // The env follows the restored set, exactly as it followed the
            // replace. A conflict here cannot arise (it is the set that was in
            // force a moment ago), and if one did it refuses the rollback.
            const envBack = await syncPlaceholderEnv(tx, id);
            if (envBack.conflict) throw new Error('replace rollback could not restore the placeholder env');
            await bumpSecretsEpoch(tx, [id]);
          });
        } catch (e: any) {
          // NOT swallowed. A rollback that failed is the one case where the rows
          // themselves disagree with what this response is about to say, and the
          // old `.catch(() => {})` made it indistinguishable from a clean undo.
          restored = false;
          console.error(`[secrets] rolling back the set-replace on ${id} FAILED: ${e?.message ?? e}`);
        }
        await forgetCachedSandbox(id);
        if (restored) restored = await confirmRestoredPolicy(id);

        await audit(c, 'sandbox.secrets.replace', {
          resourceType: 'sandbox', resourceId: id, status: 'error', sync: true,
          metadata: { changed: false, reason: 'policy_apply_failed', restored },
        });
        return c.json({
          error: restored
            ? 'the host did not accept the policy this set needs; the previous set is still in force'
            : `the host did not accept the policy this set needs. ${UNKNOWN_POLICY_STATE_MESSAGE}`,
          code: 'policy_apply_failed',
          restored,
        }, 503);
      }
    } else if (out.row.hostId && LEASEABLE_SANDBOX_STATES.has(out.row.state)) {
      // Placed but not up: the boot command already in flight was enqueued
      // before these rows existed, so its frozen payload cannot carry them.
      armWhenRunning(id);
    }

    await audit(c, 'sandbox.secrets.replace', {
      resourceType: 'sandbox', resourceId: id, sync: true,
      metadata: { changed: true, attached: out.inserted, revoked: out.revoked.length, count: specs.length },
    });
    return c.json(await readState(id, out.row));
  }))

  // ── DELETE one, by the alias the caller chose ────────────────────────────
  //
  // The imperative unbind (DELETE /v1/secrets/bindings/:id) needs a binding id
  // the caller has to have kept. This one is addressable from the same
  // vocabulary the attach used, which is the only identifier a declarative
  // caller ever held.
  .delete('/:id/secrets/:alias', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyMutation(c, auth);
    if (deny) return deny;
    const alias = c.req.param('alias');

    const out = await db.transaction(async (tx) => {
      const { id, row } = await loadTarget(tx, c, true);
      if (!row || row.deletedAt) return { kind: 'no_sandbox' as const };
      const [b] = await tx.select().from(sandboxSecretBindings).where(and(
        eq(sandboxSecretBindings.sandboxId, id),
        eq(sandboxSecretBindings.envName, alias),
        isNull(sandboxSecretBindings.revokedAt),
      )).limit(1).for('update');
      if (!b) return { kind: 'not_found' as const };
      await tx.update(sandboxSecretBindings).set({ revokedAt: new Date() })
        .where(eq(sandboxSecretBindings.id, b.id));
      // A placeholder-mode binding's env var leaves with it.
      await syncPlaceholderEnv(tx, id);
      // Same transaction as the revoke: an epoch that lags it is a window in
      // which the host keeps serving the credential.
      await bumpSecretsEpoch(tx, [id]);
      return { kind: 'ok' as const, id, row, binding: b };
    });

    if (out.kind === 'no_sandbox') return noSandbox(c);
    if (out.kind === 'not_found') {
      return c.json({ error: `no live secret is attached to this sandbox as ${JSON.stringify(alias)}`, code: 'not_found' }, 404);
    }
    await forgetCachedSandbox(out.id);

    // Re-push so the placeholder LEAVES the applied policy. The epoch bump is
    // what strips the credential; the dead rule is not merely untidy, because the
    // host reads a placeholder-shaped header value as "this request WOULD have
    // carried a credential" and fails it CLOSED with nothing left to resolve it.
    // Best-effort: the revoke has already happened and the security-relevant half
    // is done.
    let warning: string | undefined;
    const t = await policyTarget(db, out.id);
    if (t && !t.deleted && t.state === 'running' && t.hostId) {
      const ok = await pushEffectivePolicy(out.id, POLICY_APPLY_WAIT_MS).catch(() => false);
      if (!ok) {
        warning = 'the credential is revoked, but the host did not accept the updated egress policy — '
          + 'requests from this sandbox to that hostname will fail closed until the policy is re-applied '
          + '(POST /v1/sandboxes/:id/network, or the next start)';
      }
    }

    await audit(c, 'sandbox.secrets.detach', {
      resourceType: 'sandbox', resourceId: out.id, sync: true,
      metadata: { binding_id: out.binding.id, secret_id: out.binding.secretId, alias },
    });
    return c.json({ ...(await readState(out.id, out.row)), ...(warning ? { warning } : {}) });
  }));

/** One committed snapshot of bindings and descriptors on the local database.
 * LEFT JOIN is deliberate: an erased/deleted secret must leave its live binding
 * visible as unavailable, not silently remove it from the response. Keep the
 * deletion predicate in ON, and derive header claims from these exact same rows.
 * No secret value or version ciphertext is selected.
 */
function committedSecretSetQuery(sandboxId: string, readFrom = db) {
  return readFrom.select({
    binding: {
      id: sandboxSecretBindings.id, secretId: sandboxSecretBindings.secretId,
      envName: sandboxSecretBindings.envName, headerName: sandboxSecretBindings.headerName,
      placeholder: sandboxSecretBindings.placeholder,
      fallbackFor: sandboxSecretBindings.fallbackFor, fallbackRank: sandboxSecretBindings.fallbackRank,
      exhaustedUntil: sandboxSecretBindings.exhaustedUntil,
    },
    secret: {
      id: orgSecrets.id, name: orgSecrets.name, allow: orgSecrets.allow,
      headers: orgSecrets.headers, currentGen: orgSecrets.currentGen, onEcho: orgSecrets.onEcho,
      mode: orgSecrets.mode,
    },
  }).from(sandboxSecretBindings).leftJoin(orgSecrets, and(
    eq(orgSecrets.id, sandboxSecretBindings.secretId), isNull(orgSecrets.deletedAt),
  )).where(and(eq(sandboxSecretBindings.sandboxId, sandboxId), isNull(sandboxSecretBindings.revokedAt)));
}

function describeCommittedSet(rows: Awaited<ReturnType<typeof committedSecretSetQuery>>) {
  const bindings = rows.map(r => r.binding);
  const secrets = new Map(rows.flatMap(r => r.secret ? [[r.secret.id, r.secret] as const] : []));
  const secretRows = [...secrets.values()];
  return { bindings, secrets, derived: { bindings, secrets: secretRows, rules: deriveRules(bindings, secretRows) } };
}

/** Builders only: the terminal driver sends these AFTER COMMIT on its owned
 * checkout. Never execute them as part of the create transaction. */
export function committedCreateSecretsQueries(readFrom: typeof db, sandboxId: string) {
  return [readFrom.select({
    state: sandboxes.state, secretsEpoch: sandboxes.secretsEpoch,
    secretsLeasedEpoch: sandboxes.secretsLeasedEpoch, metadata: sandboxes.metadata,
  }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1),
  committedSecretSetQuery(sandboxId, readFrom)] as const;
}

/** Same projection as ordinary readback, but from successful post-COMMIT rows.
 * A missing sandbox is not a reusable projection: let the caller read again. */
export function committedCreateSecretsState(sandboxId: string, [fresh]: Awaited<ReturnType<typeof committedCreateSecretsQueries>[0]>, rows: Awaited<ReturnType<typeof committedCreateSecretsQueries>[1]>) {
  if (!fresh) throw new Error('missing committed sandbox secret state');
  return describeSandboxSecrets({
    sandboxId, sandboxState: fresh.state,
    epoch: Number(fresh.secretsEpoch), leasedEpoch: Number(fresh.secretsLeasedEpoch),
    policy: storedPolicy(fresh), ...describeCommittedSet(rows),
  });
}

/**
 * The GET body, recomputed from committed rows.
 *
 * Re-read rather than assembled from what a transaction believed, so the answer
 * describes what is actually stored — including the epoch, which the bump moved,
 * and the sandbox state, which a boot may have advanced in the meantime.
 *
 * Exported because POST /v1/sandboxes answers with this exact block: a caller
 * that attaches a credential at create and one that attaches it afterwards must
 * not have to learn two shapes for the same fact, and a second projection is how
 * the two drift into disagreeing about what `armed` means.
 */
export async function sandboxSecretsState(
  sandboxId: string, row?: any,
): Promise<Record<string, unknown>> {
  // All branches read committed rows; none depends on the sandbox SELECT's
  // answer. Start them together so CREATE's response does not serialize a
  // state/epoch round trip ahead of the live credential readback.
  const [[fresh], { bindings, secrets, derived }] = await Promise.all([
    db.select({
      state: sandboxes.state, secretsEpoch: sandboxes.secretsEpoch,
      secretsLeasedEpoch: sandboxes.secretsLeasedEpoch, metadata: sandboxes.metadata,
    }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1),
    GLOBAL_DB_IS_SEPARATE
      ? Promise.all([liveSet(db, sandboxId), derivedForSandbox(db, sandboxId)])
        .then(([live, derived]) => ({ ...live, derived }))
      : committedSecretSetQuery(sandboxId).then(describeCommittedSet),
  ]);
  return describeSandboxSecrets({
    sandboxId,
    sandboxState: fresh?.state ?? row?.state ?? 'unknown',
    epoch: Number(fresh?.secretsEpoch ?? row?.secretsEpoch ?? 0),
    leasedEpoch: Number(fresh?.secretsLeasedEpoch ?? row?.secretsLeasedEpoch ?? 0),
    policy: storedPolicy((fresh ?? row) as { metadata?: unknown }),
    derived, bindings, secrets,
  });
}
const readState = sandboxSecretsState;

/** Re-exported so the create path can refuse a body carrying `secrets:` without
 *  the scope that authorizes it, using the same three checks. */
export { denyMutation as denySecretsMutation };
