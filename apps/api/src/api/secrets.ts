// Org Secrets — the tenant-facing API (design v2 §0, §5).
//
// A secret is an org-scoped encrypted credential that the guest NEVER holds.
// The sandbox gets nothing: no env var, no placeholder, no file. The host's
// egress proxy writes the plaintext into an allowlisted request header, for an
// allowlisted destination host, on its way out. That is the whole product
// (`transform-only`, the only mode v2 ships).
//
// ── Why this router is mounted at TOP-LEVEL /v1/secrets ────────────────────
// NOT under sandboxesRoute. `sandboxesRoute` is mounted by four dispatch
// planes and two of them (the apps rollout loopback and the apps route
// loopback) run NO scope gate at all, so a bind route living under it would be
// reachable with no `secrets:use` check whatsoever. `requiredScope()` in
// scopes.ts already assumes the top-level path and grades
// `/v1/secrets/bindings` as `use` rather than `write`.
//
// ── The five rules this file exists to enforce ─────────────────────────────
//  1. A VALUE IS NEVER RETURNED. Not on create, not to a platform admin, not
//     anywhere. Every response is an explicit projection (publicSecret /
//     publicBinding) — a raw drizzle row is never handed to c.json(), so a
//     column added later cannot leak by default. `Cache-Control: no-store` on
//     every response, including errors.
//  2. EDITING allow[]/headers[]/on_echo REQUIRES `secrets:use` IN ADDITION TO
//     `secrets:write`. Widening the allowlist to a collector you control and
//     then exec'ing curl in a bound sandbox reads the plaintext — an allowlist
//     edit IS disclosure. requiredScope() answers with ONE action and cannot
//     see the body, so the second check lives here (scopes.ts:189-194 points
//     at this file for exactly that reason).
//  3. BUMP-AND-REWRAP IN ONE TRANSACTION. The AAD binds allow[]/headers[]/
//     on_echo (crypto.ts), so an UPDATE of any of them WITHOUT inserting a
//     freshly-sealed version makes every existing version permanently
//     undecryptable. That is the correct failure direction — a DB-write-only
//     attacker who appends a host gets a brick, not an exfil destination — but
//     it must be impossible to reach through this API. Every routing edit and
//     every rotation therefore does open → reseal → insert → retire → update
//     inside ONE transaction, and every write to those two tables in this file
//     goes through that transaction's `tx` handle — never a bare statement.
//     The structural test in secrets.route.test.ts pins it.
//
//     Which transaction: org_secrets and org_secret_versions are GLOBAL tables
//     (db/ownership.ts), so the reseal transactions run on `dbGlobal`. The one
//     operation that spans both databases is DELETE, because revoking the
//     bindings is regional work; it is split deliberately, revoke first — see
//     the delete handler.
//  4. allow[] IS EXACT HOSTNAMES ONLY. normalizeDomain() is reused for the
//     charset/length/IDN rules but its `*.` wildcard support is REFUSED here:
//     `*.s3.amazonaws.com`, `*.r2.dev`, `*.pages.dev` each hand an attacker a
//     destination he legitimately owns, which collapses the whole boundary.
//  5. EVERYTHING IS VALIDATED AT STORE TIME, never per request. A per-request
//     refusal keyed on the value's content (too long, not header-safe) is a
//     value oracle readable from inside the sandbox by anyone who can watch
//     which requests fail.
//  6. A BIND EITHER ARMS THE DATAPATH OR IS REFUSED — never neither. The host
//     refuses to arm a credential on a sandbox whose egress policy cannot
//     protect it (secretsPolicySupportsArming, hosts/host-agent/cmd/host-agent/
//     egresssecrets.go), and that refusal used to arrive as a 503 at request
//     time with nothing connecting it back to the bind. So bind evaluates the
//     sandbox's stored policy up front and refuses with an actionable 409 when
//     it cannot carry a credential. See the bind handler for the ordering, and
//     for what happens to a sandbox that is not running yet.
//  7. THE TRANSFORM RULE IS DERIVED, NEVER STORED. The rule that carries a
//     binding's placeholder is computed from `sandbox_secret_bindings ⋈
//     org_secrets` every time a policy is pushed to a host, and written nowhere.
//     This file briefly did the opposite — it wrote the rule into
//     `sandboxes.metadata.network.rules`, which is the TENANT's field and is
//     REPLACED wholesale by POST /v1/sandboxes/:id/network. Shared mutable state
//     with no ownership marker, and four defects fell out of it: a second bind
//     naming the same header clobbered the first (and the host then refused the
//     WHOLE lease, so both went unarmed after two 201s); unbind left the dead
//     placeholder behind forever; any tenant policy edit silently disarmed every
//     binding, unrecoverably, because no caller can author the rule back; and the
//     aggregate per-host header count was never checked against what the host
//     parser accepts, so two secrets each inside the per-secret cap could
//     together produce a policy the host rejects wholesale — failing every
//     subsequent start of the sandbox. api/network.ts owns the derivation and the
//     ownership note; this file's job is to refuse a bind that cannot be
//     expressed, and to push after every change.
//
// ── Org-role gate, and why `secrets:use` alone is not enough ───────────────
// `POST /v1/auth/api-keys` has NO org-role gate: any plain member can mint
// themselves a key carrying `secrets:use`. So if bind were gated on the scope
// alone, a member would bind any org secret to their own sandbox and read the
// plaintext with one curl. Every MUTATING route here therefore additionally
// requires orgRole ∈ {owner, admin} — bindings included. Reads stay open to
// any member: they return metadata only.
//
// ── Org scoping is STRICTER than orgScope() ────────────────────────────────
// This file does NOT use orgScope() from _helpers. That helper widens a bare
// ADMIN_TOKEN to every org (`sqlExpr\`true\``), which is right for ops tooling
// over sandboxes and wrong for a credential inventory: there is no operator
// workflow that needs to resolve another tenant's secret by name, and values
// are never returned to anyone anyway. Resolution is always
// `eq(table.orgId, auth.orgId)`.

import { withPolicyApplySlot, PolicyApplyBusyError } from '../policyApplyGate';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { and, asc, desc, eq, isNull, inArray, lt, sql as sqlExpr } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE, type DbTx } from '../db/global';
import { hosts, sandboxes, webhookCreateReceipts } from '../db/schema';
import { globalCreateIdempotencyEnabled, regionalCreateIdempotencyEnabled } from '../config';
import { idemKeyInvalid } from '../idempotency';
import { createKeyReused, globalCreateReceipt, lockGlobalCreate, matchesSecretCreate, secretCreateFingerprint } from '../globalCreateReceipt';
import { isUniqueViolation, pgConstraintName } from '../db/pgErrors';
import {
  orgSecrets, orgSecretVersions, sandboxSecretBindings, SECRET_NAME_RE,
} from '../orgSecrets/schema';
import {
  MAX_SECRET_BYTES, canonicalAllow, canonicalHeaders, keyringConfigured,
  openSecret, sealSecret,
  type SecretCtx, type SecretEnvelopeV2, type SecretMode, type SecretOnEcho,
} from '../orgSecrets/crypto';
import {
  PLACEHOLDER_MODE_DEFAULT_HEADERS, placeholderEnvConflictMessage, placeholderEnvNameRefusal, placeholderValueRefusal,
  promoteFallbacks, syncPlaceholderEnv,
} from '../orgSecrets/placeholderEnv';
import { mint } from '../orgSecrets/placeholder';
import {
  MAX_HEADERS_PER_HOST, MAX_RULE_HOSTS, PolicyCapError, policyCapCode,
  derivedRulesFor, derivedRulesForMany, effectivePolicy, freeHeaderFor,
  lockSandboxPolicy, normalizeDomain,
  secretTrustEnvConflicts, storedPolicy, toHostPayload, unplacedBindings, withDerivedRules,
  boundSecretHosts, unrestrictedNetworkPolicy,
  type NetworkPolicy,
} from './network';
import {
  LEASEABLE_SANDBOX_STATES, SECRETS_PLACEHOLDER_WIRE_VERSION, SECRETS_UNSUPPORTED_HOST, hostCarriesSecretsAt,
} from '../orgSecrets/lease';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { waitForCommand } from './_helpers';
import { audit } from '../audit';
import { scopeAllows } from '../scopes';
import { OAUTH_EXCLUDED_SCOPE_RESOURCES } from '../oauth';
import type { AuthCtx } from '../auth';
import { secretBindPaceWait, secretBindPacedResponse, spendSecretBindPace } from '../secretBindPace';
import { scopedSandboxIds, inScope } from '../sandboxScope';

// ---------------------------------------------------------------------------
// Limits + charsets. All of them are STORE-time (design v2 §3, §5).
// ---------------------------------------------------------------------------

/**
 * The per-sandbox identity key for a binding — `alias` at the API, `env_name` in
 * the column and on the host wire.
 *
 * ── WHY IT WIDENED, AND WHY THAT IS SAFE ───────────────────────────────────
 * It was `/^[A-Z_][A-Z0-9_]{0,63}$/`: uppercase only, on the reasoning that an
 * env-var-shaped key could never be confused with the lowercase secret-name
 * space. Nothing is exported into the guest's environment under this or any name
 * (see the `envName` comment on sandbox_secret_bindings), so that separation
 * bought nothing — while it made the obvious default impossible: `alias`
 * defaults to the SECRET'S NAME, which is lowercase by construction
 * (SECRET_NAME_RE), so every attach that did not spell out an alias would have
 * been a 400.
 *
 * This is a strict SUPERSET of both the old rule and SECRET_NAME_RE, so every
 * alias that was valid before is still valid, every stored row still matches,
 * and no existing caller can be broken by the change. It is still anchored,
 * still length-capped, and still excludes everything that would make it unsafe
 * to echo (no spaces, no control bytes, no separators).
 */
export const ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
/** The pre-alias name for the same rule. Kept exported so nothing that imported
 *  it has to change; the two are the same regex, never two that can drift. */
export const ENV_NAME_RE = ALIAS_RE;

/** Visible ASCII + SP/HTAB — the exact set network.ts allows in a header value
 *  a transform writes. CR and LF are excluded: the proxy `Set`s this value into
 *  a request header, and a CR/LF there terminates the header block early, which
 *  is request smuggling on a connection the PROXY owns. Checked once, here, so
 *  the datapath never has to refuse at request time. */
export const HEADER_SAFE_RE = /^[\t\x20-\x7e]*$/;

/** RFC 7230 token — a legal HTTP field name. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Header names a transform may never set. Same two classes as network.ts's
 *  FORBIDDEN_HEADERS (framing + proxy-hop auth); duplicated rather than
 *  imported because that constant is unexported and this file does not own
 *  network.ts. Keep the two lists in agreement. */
const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'upgrade',
  'keep-alive', 'te', 'trailer', 'expect', 'proxy-authenticate',
  'proxy-authorization', 'proxy-connection',
]);

/** Per-SECRET ceilings, aliased to the per-HOST ceilings the host parser enforces
 *  (network.ts, mirroring egresspolicy.Parse) rather than re-declared: one secret
 *  can never on its own exceed what one host will accept. They are NOT the whole
 *  story — the cap that actually bites is the AGGREGATE across every binding on a
 *  sandbox, which only the derive can see (see network.ts withDerivedRules). */
export const MAX_ALLOW_ENTRIES = MAX_RULE_HOSTS;
export const MAX_HEADER_NAMES = MAX_HEADERS_PER_HOST;
/** ≤16 bindings per sandbox — v2 §0 caps the substitution work at ≤1
 *  occurrence per binding per request, i.e. ≤16 total. */
export const MAX_BINDINGS_PER_SANDBOX = 16;
const MAX_DESCRIPTION_CHARS = 500;
/** Live (not deleted) secrets one org may hold. Every one is a row, a sealed
 *  version and a list entry, and nothing bounded the count; prod's largest org
 *  holds 49. PT_SECRETS_PER_ORG_MAX overrides it, read per call. */
export const DEFAULT_SECRETS_PER_ORG_MAX = 1000;
export function secretsPerOrgMax(): number {
  const n = Number(process.env.PT_SECRETS_PER_ORG_MAX);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_SECRETS_PER_ORG_MAX;
}
const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 200;

/** What a version's ciphertext column is overwritten WITH on delete.
 *
 *  Delete must be cryptographic, not a `deleted_at` flag: a soft-deleted
 *  ciphertext is a credential that still exists, still opens under the same
 *  key, and is still in every backup taken afterwards. `value_enc` is NOT NULL,
 *  so the erase writes this tombstone over the bytes rather than a NULL. It is
 *  deliberately un-openable: `openSecret` rejects it at the nonce-length check
 *  and `ERASED` is not a loadable kid.
 *
 *  Honest limit: Postgres MVCC keeps the superseded tuple until the table is
 *  vacuumed, and WAL/backups keep it longer. This erases the LIVE row, which is
 *  what the API can promise; storage-level shredding is a key-rotation job. */
export const ERASED_ENVELOPE: SecretEnvelopeV2 = { v: 2, kid: 'ERASED', n: '', c: '' };

// ---------------------------------------------------------------------------
// Input validation. Every one of these is a pure function so the tests can hit
// the boundary directly, and every message is a function of the FIELD, never of
// the value — an error that echoes the value is the oracle we are avoiding.
// ---------------------------------------------------------------------------

export class SecretInputError extends Error {
  status: 400 | 403 | 404 | 409;
  code: string;
  /** Extra machine-readable fields merged into the JSON body by every translator
   *  of this error (`handle` below, and the create path's two catches).
   *
   *  Exists so a refusal that is raised in a shared checker can still answer with
   *  the fields the hand-written 409 it replaced carried (`hosts` on
   *  header_already_bound). Never carries anything derived from a secret VALUE —
   *  every field here is routing metadata the caller already sent us. */
  detail?: Record<string, unknown>;
  constructor(
    message: string, code = 'bad_request', status: 400 | 403 | 404 | 409 = 400,
    detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SecretInputError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/** Exact hostnames only — no `*.` wildcards, ever (design v2 §0). */
export function parseAllow(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new SecretInputError('allow must be an array of hostnames');
  if (raw.length === 0) {
    throw new SecretInputError('allow must name at least one destination hostname — a secret with no destination can never be spent');
  }
  if (raw.length > MAX_ALLOW_ENTRIES) {
    throw new SecretInputError(`allow accepts at most ${MAX_ALLOW_ENTRIES} hostnames (got ${raw.length})`);
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new SecretInputError('every allow entry must be a string hostname');
    const trimmed = entry.trim();
    // Refused BEFORE normalizeDomain, so the message names the real problem
    // rather than a charset complaint, and refused AGAIN on the output below so
    // the guarantee does not depend on normalizeDomain's parsing details.
    if (trimmed.startsWith('*')) {
      throw new SecretInputError(
        `wildcard allow entry ${JSON.stringify(entry)} is not permitted — list exact hostnames. ` +
        'A wildcard hands the holder every subdomain, including ones an attacker can register or write to.',
        'wildcard_allow_forbidden',
      );
    }
    let host: string;
    try { host = normalizeDomain(trimmed); }
    catch (e: any) { throw new SecretInputError(String(e?.message ?? e)); }
    if (host.startsWith('*.')) {
      throw new SecretInputError(`wildcard allow entry ${JSON.stringify(entry)} is not permitted — list exact hostnames`, 'wildcard_allow_forbidden');
    }
    out.push(host);
  }
  // Store exactly what the AAD binds: normalize → dedupe → sort.
  return canonicalAllow(out);
}

/** Request-header NAMES the proxy may Set the value into. */
export function parseHeaderNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new SecretInputError('headers must be an array of header names');
  if (raw.length === 0) {
    throw new SecretInputError('headers must name at least one request header — a secret with nowhere to land can never be spent');
  }
  if (raw.length > MAX_HEADER_NAMES) {
    throw new SecretInputError(`headers accepts at most ${MAX_HEADER_NAMES} names (got ${raw.length})`);
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new SecretInputError('every headers entry must be a string');
    const name = entry.trim().toLowerCase();
    if (!HEADER_NAME_RE.test(name)) {
      throw new SecretInputError(`invalid header name ${JSON.stringify(entry)} — RFC 7230 token characters only`);
    }
    if (FORBIDDEN_HEADERS.has(name)) {
      throw new SecretInputError(
        `header ${JSON.stringify(name)} cannot carry a secret — it controls message framing or the proxy hop, ` +
        'and overriding it desynchronizes the proxy↔origin stream',
        'forbidden_header',
      );
    }
    out.push(name);
  }
  return canonicalHeaders(out);
}

/** `mode`: 'header' (the default) or 'placeholder'. See crypto.ts SecretMode. */
export function parseSecretMode(raw: unknown): SecretMode {
  if (raw === undefined || raw === null || raw === 'header') return 'header';
  if (raw === 'placeholder') return 'placeholder';
  throw new SecretInputError("mode must be 'header' or 'placeholder'", 'invalid_mode');
}

/** The env name a placeholder-mode binding is delivered under, validated. */
export function parsePlaceholderEnvName(raw: string): string {
  const why = placeholderEnvNameRefusal(raw);
  if (why) throw new SecretInputError(`a placeholder-mode secret is delivered as an environment variable: ${why}`, 'invalid_env_name');
  return raw;
}

/** A placeholder-mode value is the bare credential; refuse one carrying a scheme. */
function assertValueFitsMode(value: string, mode: SecretMode): void {
  if (mode !== 'placeholder') return;
  const why = placeholderValueRefusal(value);
  if (why) throw new SecretInputError(why, 'value_has_scheme');
}

export function parseOnEcho(raw: unknown): SecretOnEcho {
  if (raw === 'block' || raw === 'redact') return raw;
  throw new SecretInputError("on_echo must be 'block' or 'redact'");
}

/**
 * The value. Length AND charset are settled here, once, at store time.
 *
 * The message never contains the value, its length, or which byte offended:
 * this endpoint is reachable by anyone who can write secrets, and a
 * value-shaped error message is the same oracle a per-request refusal would be.
 */
export function parseSecretValue(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new SecretInputError('value must be a non-empty string');
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_SECRET_BYTES) {
    throw new SecretInputError(`value exceeds the ${MAX_SECRET_BYTES}-byte maximum`, 'value_too_large');
  }
  if (!HEADER_SAFE_RE.test(raw)) {
    throw new SecretInputError(
      'value must be printable ASCII, space or tab only — it is written verbatim into a request header, ' +
      'and CR/LF or a control byte there is request smuggling',
      'value_not_header_safe',
    );
  }
  return raw;
}

export function parseSecretName(raw: unknown): string {
  if (typeof raw !== 'string' || !SECRET_NAME_RE.test(raw)) {
    throw new SecretInputError(`name must match ${SECRET_NAME_RE} (lowercase, starts with a letter, ≤64 chars)`);
  }
  return raw;
}

export function parseAlias(raw: unknown, field = 'alias'): string {
  if (typeof raw !== 'string' || !ALIAS_RE.test(raw)) {
    throw new SecretInputError(
      `${field} must match ${ALIAS_RE} (letters, digits, '_' and '-', starting with a letter or underscore, ≤64 chars)`,
    );
  }
  return raw;
}

/** The pre-alias spelling. Same function, kept so existing importers and the
 *  `env_name` half of the request vocabulary keep naming the right field in
 *  their error messages. */
export function parseEnvName(raw: unknown): string {
  return parseAlias(raw, 'env_name');
}

/**
 * Read the binding's identity key out of a request body, in every spelling.
 *
 * `alias` is the name the API uses now; `env_name` / `envName` are what shipped
 * first and what every existing SDK sends. All three are accepted PERMANENTLY —
 * this is a rename at the vocabulary layer only, and the column and the host
 * wire field both stay `env_name`/`envName`, because renaming those is ~200
 * edits and a migration for zero user-visible benefit.
 *
 * Two spellings that DISAGREE is a 400 rather than a precedence rule. A caller
 * who sends `{alias: "stripe", env_name: "STRIPE"}` has two different intentions
 * in one request, and silently honouring one of them attaches the credential
 * under a key they will then fail to find.
 */
export function readAlias(body: Record<string, unknown>): unknown {
  // `env` is the placeholder-mode spelling: there the alias IS the variable.
  const given = [body.alias, body.env_name, body.envName, body.env].filter((v) => v !== undefined);
  if (given.length > 1 && given.some((v) => v !== given[0])) {
    throw new SecretInputError(
      'alias and env_name are the same field and were given different values — send one of them',
      'alias_conflict',
    );
  }
  return given[0];
}

function parseDescription(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > MAX_DESCRIPTION_CHARS) {
    throw new SecretInputError(`description must be a string of at most ${MAX_DESCRIPTION_CHARS} characters`);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Authorization helpers
// ---------------------------------------------------------------------------

/**
 * Who may MUTATE org secrets: a platform admin, an org owner/admin, or one
 * explicitly allowlisted service API key with both write and use scopes.
 *
 * Cookie sessions are unscoped (auth.scopes undefined ⇒ the /v1 scope gate
 * waves them through), so this org-role check is the ONLY thing between a plain
 * member and secret creation. It covers bindings too — see the header comment:
 * `POST /v1/auth/api-keys` lets any member mint themselves a `secrets:use` key,
 * so gating bind on the scope alone would be no gate at all.
 *
 * Userless `pt_live_` keys have no orgRole and stay denied by default. A
 * server-to-server integration can opt in one exact key id through
 * PT_SECRET_MANAGER_API_KEY_IDS. Requiring the id and both secret capabilities
 * avoids turning every legacy `*` key into a credential manager.
 */
export function canManageSecrets(auth: AuthCtx): boolean {
  if (auth.role === 'host' || auth.role === 'cache') return false;   // machine credential, never an operator
  if (auth.role === 'admin') return true;
  if (auth.orgRole === 'owner' || auth.orgRole === 'admin') return true;
  if (!auth.apiKeyId || auth.userId || auth.role !== 'org') return false;
  const trustedIds = new Set(
    (process.env.PT_SECRET_MANAGER_API_KEY_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const scopes = auth.scopes ?? [];
  return trustedIds.has(auth.apiKeyId)
    && scopeAllows(scopes, 'secrets', 'write')
    && scopeAllows(scopes, 'secrets', 'use');
}

/**
 * Does this credential hold `secrets:use`?
 *
 * Required IN ADDITION to `secrets:write` for any edit of allow[] / headers[] /
 * on_echo. Unscoped credentials (cookie session, ADMIN_TOKEN) are full access
 * by definition and pass here — they are gated by canManageSecrets instead.
 */
export function hasSecretsUse(auth: AuthCtx): boolean {
  if (auth.role === 'host' || auth.role === 'cache') return false;
  if (!Array.isArray(auth.scopes)) return true;   // unscoped ⇒ full access
  // An OAuth-issued '*' does NOT confer secrets:use — `secrets` is never
  // grantable over OAuth, even under '*' (oauth.ts OAUTH_EXCLUDED_SCOPE_
  // RESOURCES). This is the sibling path the /v1 gate cannot catch: the
  // sandbox-secret bind route (/v1/sandboxes/<id>/secrets) is graded
  // `sandboxes:write`, so this handler-level check is the real secrets:use
  // gate for it (sandboxSecrets.ts denyMutation). For API keys and sessions
  // starExcept is undefined, so '*' still confers use — unchanged.
  return scopeAllows(auth.scopes, 'secrets', 'use', auth.oauth ? OAUTH_EXCLUDED_SCOPE_RESOURCES : undefined);
}

/** Fields whose edit is disclosure, in every spelling the body may use. */
const ROUTING_KEYS = ['allow', 'headers', 'on_echo', 'onEcho'] as const;

/** True when the request body touches the routing decision at all.
 *  Keyed on PRESENCE, not on whether the value differs: "did my edit change
 *  anything?" must not be answerable by the shape of the 403. */
export function touchesRouting(body: Record<string, unknown>): boolean {
  return ROUTING_KEYS.some((k) => k in body);
}

// ---------------------------------------------------------------------------
// Shapes returned to callers. EXPLICIT projections — a drizzle row is never
// passed to c.json(), so `value_enc` (and anything added to those tables later)
// cannot leak by default.
// ---------------------------------------------------------------------------

const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : (d == null ? null : String(d)));

type SecretRow = typeof orgSecrets.$inferSelect;
type BindingRow = typeof sandboxSecretBindings.$inferSelect;

export function publicSecret(s: SecretRow): Record<string, unknown> {
  return {
    id: s.id,
    name: s.name,
    description: s.description ?? null,
    current_gen: s.currentGen,
    allow: s.allow ?? [],
    headers: s.headers ?? [],
    on_echo: s.onEcho,
    mode: s.mode ?? 'header',
    created_at: iso(s.createdAt),
    created_by: s.createdBy ?? null,
    last_used_at: iso(s.lastUsedAt),
  };
}

/**
 * A binding, minus the placeholder.
 *
 * The placeholder is deliberately NOT returned. Under transform-only nothing
 * outside the control plane and the host proxy has any use for it: the guest
 * never sees it, and the tenant never writes it anywhere. It is a bearer
 * capability for its sandbox, so "no legitimate consumer" settles it.
 */
export function publicBinding(b: BindingRow): Record<string, unknown> {
  return {
    id: b.id,
    sandbox_id: b.sandboxId,
    secret_id: b.secretId,
    // BOTH spellings, always equal. `env_name` is what every shipped SDK reads,
    // so dropping it would be a breaking change for zero benefit; `alias` is the
    // name the rest of the surface uses now.
    alias: b.envName,
    env_name: b.envName,
    header: b.headerName ?? null,
    created_at: iso(b.createdAt),
    revoked_at: iso(b.revokedAt),
  };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** The AAD context for a (secret row, gen) pair. One definition, so the seal
 *  side and the open side can never disagree about what is bound. */
function ctxFor(
  s: { orgId: string; id: string; allow: string[] | null; headers: string[] | null; onEcho: SecretOnEcho; mode?: SecretMode | null },
  gen: number,
): SecretCtx {
  return {
    purpose: 'org_secret.value',
    orgId: s.orgId,
    secretId: s.id,
    gen,
    allow: s.allow ?? [],
    headers: s.headers ?? [],
    onEcho: s.onEcho,
    // Bound into the AAD (crypto.ts field 11). Every seal and open goes through
    // here, so the two sides cannot disagree about it.
    ...(s.mode === 'placeholder' ? { mode: 'placeholder' as const } : {}),
  };
}

const sameList = (a: readonly string[], b: readonly string[] | null | undefined): boolean =>
  a.length === (b?.length ?? 0) && a.every((x, i) => x === b![i]);

/** Live-binding sandbox ids for a secret. The fan-out set for an epoch bump. */
async function liveBindingSandboxIds(tx: any, secretId: string): Promise<string[]> {
  const rows: Array<{ sandboxId: string }> = await tx.select({ sandboxId: sandboxSecretBindings.sandboxId })
    .from(sandboxSecretBindings)
    .where(and(eq(sandboxSecretBindings.secretId, secretId), isNull(sandboxSecretBindings.revokedAt)));
  return [...new Set(rows.map((r) => r.sandboxId))];
}

/**
 * The first host on `allow` where every one of this secret's `headers` is already
 * carrying another binding's placeholder — i.e. where this credential has nowhere
 * to land — or null when all of them have room.
 *
 * A transform Sets ONE value into ONE header for ONE host, and the host
 * substitutes each binding at most once per request. The guest chooses neither
 * the header nor the destination, so there is no request in which a second
 * credential occupying the same pair could be the right one. Every way of
 * accepting it is worse than refusing:
 *   * overwrite   → the first binding is orphaned, the host cannot match it, and
 *                   it refuses the WHOLE lease. Both credentials go unarmed after
 *                   two 201s, with nothing pointing back at the bind that did it.
 *                   This is what the storing implementation did.
 *   * concatenate → both placeholders in one header value. Both resolve (the cap
 *                   is one per BINDING), so the request goes out carrying
 *                   `credA credB` in Authorization: armed, and rejected by every
 *                   origin.
 *   * duplicate   → the same placeholder in two headers. The second occurrence is
 *                   past the per-binding cap, the host counts it unresolved and
 *                   REFUSES the request (egressproxy.go), so every HTTPS call to
 *                   that hostname 503s.
 * So it is a 409 at bind time, naming the host and the headers with no room.
 */
function headerCollision(
  derived: readonly { host: string; headers: Record<string, string> }[],
  allow: readonly string[], headers: readonly string[],
  /** The binding's explicit `header_name`, when it has one: then the question is
   *  narrower ("is THAT header free?") and the answer names only that header,
   *  because falling back to another one is exactly what an explicit claim
   *  forbids. */
  claim?: string | null,
): { host: string; headers: readonly string[] } | null {
  for (const rawHost of allow) {
    const host = rawHost.toLowerCase();
    if (freeHeaderFor(derived, host, headers, claim) === null) {
      return { host, headers: claim ? [claim] : headers };
    }
  }
  return null;
}

/**
 * The placeholder-mode counterpart of headerCollision: a placeholder-mode
 * binding claims no header, but it cannot share a header with a TRANSFORM on
 * the same host — the proxy Sets that header over the guest's, so the
 * placeholder the guest wrote would never be seen. Two placeholder-mode
 * bindings sharing a header is fine: the guest picks which one to send.
 */
function placeholderHeaderCollision(
  derived: readonly { host: string; headers: Record<string, string> }[],
  allow: readonly string[], headers: readonly string[],
): { host: string; headers: readonly string[] } | null {
  for (const rawHost of allow) {
    const host = rawHost.toLowerCase();
    const set = derived.find((r) => r.host === host)?.headers ?? {};
    const taken = headers.filter((h) => set[h] !== undefined);
    if (taken.length) return { host, headers: taken };
  }
  return null;
}

/** A merged policy the host would reject, as the 409 a caller can act on. */
function capRefusal(e: PolicyCapError): SecretInputError {
  return new SecretInputError(
    `${e.message} — this sandbox's existing transform rules and bindings already claim that budget`,
    policyCapCode(e.cap), 409,
  );
}

/**
 * Push the sandbox's EFFECTIVE egress policy (its stored tenant policy with the
 * transform rules of its live bindings merged in) to the host that holds it.
 *
 * The ONE push helper for this file, used by bind, unbind and the arm-on-boot
 * path below, so all three ship the same bytes as the fresh-TAP replay does.
 * Returns false when the host did not accept it (or there was nothing to push).
 *
 * ── WHY THE READ IS INSIDE A LOCKED TRANSACTION ────────────────────────────
 * The policy is NOT passed in. It is re-read here, under
 * lockSandboxPolicy, together with the bindings it merges with — because every
 * caller reaches this after its own transaction has already committed, and
 * `sandboxes.metadata` can have changed since. A bind that pushed the policy it
 * computed inside its transaction would hand the host a snapshot that a
 * concurrent POST /v1/sandboxes/:id/network had already replaced, reverting the
 * tenant's lockdown moments after the API reported it applied. Re-reading under
 * the lock means whatever is pushed is what is committed.
 *
 * The lock is held across the host's apply, not just the read. Releasing it at
 * the enqueue would only order the READS: two pushers could still have their
 * commands executed by the host in the other order, and the loser's bytes are
 * the ones left installed. Held, the next pusher cannot even read until this
 * one's command has reached a terminal state.
 *
 * `opts.slot`: a caller with slots of its own (a managed browser's exit move,
 * policyApplyGate.ts withExitMoveSlot), which then never takes one of the
 * policy-apply slots tenants' pushes share.
 *
 * `opts.stampPending`: on a confirmed apply, clear a PENDING policy's mark
 * (applied_at: null, written by POST /:id/network on a stopped sandbox) in the
 * same locked transaction, so the stamp names exactly the bytes confirmed.
 */
export async function pushEffectivePolicy(sandboxId: string, waitMs: number, out?: { shed: boolean }, opts: { stampPending?: boolean; slot?: typeof withPolicyApplySlot } = {}): Promise<boolean> {
  // Capped concurrency around the WHOLE entry — this transaction stays open
  // across a host round trip and asks the pool for a second connection from
  // inside itself (the enqueue below). armWhenRunning fires this per sandbox
  // with no cap of its own, so one org secret bound to eight booting boxes opens
  // eight of these at once. See policyApplyGate.ts.
  //
  // Shed returns FALSE rather than throwing: every caller here is a background
  // arm/refresh that already treats false as "not pushed", and they retry. A
  // throw would surface as an unhandled rejection in a fire-and-forget path.
  // `out.shed` says it was the gate (armWhenRunning tries again on its next poll).
  //
  // The slot is the sandbox's org's (one per org, policyApplyGate.ts), read
  // here on its own short statement, outside the transaction the slot guards.
  const [owner] = await db.select({ orgId: sandboxes.orgId }).from(sandboxes)
    .where(eq(sandboxes.id, sandboxId)).limit(1);
  if (!owner) return false;   // the transaction below would find no target either
  try {
    return await (opts.slot ?? withPolicyApplySlot)(owner.orgId, async () => {
  return db.transaction(async (tx): Promise<boolean> => {
    await lockSandboxPolicy(tx, sandboxId);
    const t = await policyTarget(tx, sandboxId);
    // Re-checked under the lock: the pre-check every caller does is a cheap way
    // to avoid opening a transaction for a sandbox that plainly has nothing to
    // push, not a decision. A stop that landed in between must not be pushed to.
    if (!t || t.deleted || t.state !== 'running' || !t.hostId) return false;
    // A null tenant policy is a real base posture: default-open. While bindings
    // exist effectivePolicy materializes an internal open proxy policy; after
    // final detach the explicit unrestricted apply removes that overlay from the
    // live TAP without ever inventing a stored tenant policy.
    const wire = (await effectivePolicy(tx, sandboxId, t.pol)) ?? unrestrictedNetworkPolicy();
    // Enqueued on `db`, NOT on `tx`: the host reads host_commands from its own
    // connection, so a command inserted inside this transaction would be
    // invisible until commit — and commit is what waits for it to run.
    const cmdId = await enqueueHostCommand({
      hostId: t.hostId, sandboxId, op: 'sandbox.egress_policy', payload: toHostPayload(sandboxId, wire),
    });
    if (waitMs <= 0) return true;
    // Polled on `tx`, NOT on the shared pool. This transaction already holds one
    // connection for its whole life, and waiting on `db` here would ask for a
    // SECOND one while the first is still held — so once as many pushes are in
    // flight as the pool has connections, every connection belongs to a
    // transaction that cannot finish without acquiring another. That is a
    // circular wait no statement_timeout can break (between polls no statement
    // is running), and it takes out every handler on the pool, not just this
    // endpoint. See waitForCommand's own comment for the READ COMMITTED
    // argument that makes polling on the open transaction correct.
    const cmd = await waitForCommand(cmdId, waitMs, 25, tx);
    const applied = !!cmd && cmd.status !== 'failed';
    if (applied && opts.stampPending) {
      await tx.execute(sqlExpr`
        UPDATE ${sandboxes}
           SET metadata = jsonb_set(${sandboxes.metadata}, '{network,applied_at}', to_jsonb(${new Date().toISOString()}::text))
         WHERE ${sandboxes.id} = ${sandboxId}
           AND jsonb_typeof(${sandboxes.metadata}->'network'->'applied_at') = 'null'`);
    }
    return applied;
  });
    });
  } catch (e: any) {
    if (e instanceof PolicyApplyBusyError) {
      console.warn(`[secrets] policy push for ${sandboxId} shed (apply gate busy) — will retry`);
      if (out) out.shed = true;
      return false;
    }
    throw e;
  }
}

/** Fetch just enough of a sandbox row to push its policy. Runs on the CALLER's
 *  handle so the authoritative read can happen under the policy lock. */
export async function policyTarget(dbOrTx: any, sandboxId: string): Promise<
  {
    state: string;
    hostId: string | null;
    pol: NetworkPolicy | null;
    deleted: boolean;
  } | null
> {
  const [row] = await dbOrTx.select({
    state: sandboxes.state, hostId: sandboxes.hostId,
    metadata: sandboxes.metadata, deletedAt: sandboxes.deletedAt,
  }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  if (!row) return null;
  return {
    state: row.state, hostId: row.hostId, deleted: row.deletedAt != null,
    pol: storedPolicy(row as { metadata?: unknown }),
  };
}

/** How long a push holds the policy lock waiting for the host to confirm. Same
 *  budget the request-path applies use: nftables ops are sub-50ms, but a live
 *  transform attach can also mint and install a per-sandbox CA. Create-time CA
 *  trust is prepared offline before boot and does not use this path. */
export const POLICY_APPLY_WAIT_MS = 15_000;

/**
 * After a failed apply has been rolled back in the DB, converge the HOST onto the
 * policy the DB now holds — and answer whether that is confirmed.
 *
 * ── WHY A ROW-ONLY ROLLBACK IS NOT A ROLLBACK ──────────────────────────────
 * `pushEffectivePolicy` returning false covers two completely different worlds.
 * The host may have REFUSED the policy, in which case it is still enforcing the
 * old one and restoring the rows is enough. Or the wait may simply have ELAPSED —
 * `waitForCommand` returns null on timeout — in which case the command is still
 * queued and the host can apply the new policy seconds after the control plane
 * gave up. That is an UNKNOWN OUTCOME, not a refusal, and a caller told "the
 * previous set is still in force" on the strength of it has been told something
 * nobody checked.
 *
 * The consequence is not cosmetic. The applied policy would keep transform rules
 * whose placeholders belong to bindings that no longer exist, and the proxy reads
 * a placeholder-shaped header value as "this request WOULD have carried a
 * credential" — so with nothing left to resolve it against, every request to
 * those destinations fails CLOSED (egressproxy.go), on a sandbox whose caller was
 * told nothing changed.
 *
 * So the rollback pushes too, and the answer is only `true` when the host is
 * KNOWN to hold the restored policy. A sandbox with no live TAP counts as
 * converged: there is no applied policy to carry a stale placeholder, and the
 * next fresh-TAP transition replays the restored rows like any other.
 */
export async function confirmRestoredPolicy(sandboxId: string): Promise<boolean> {
  const t = await policyTarget(db, sandboxId).catch(() => null);
  if (!t || t.deleted || t.state !== 'running' || !t.hostId) return true;
  return await pushEffectivePolicy(sandboxId, POLICY_APPLY_WAIT_MS).catch(() => false);
}

/** What a caller is told when the compensating push could NOT be confirmed —
 *  i.e. the sandbox's applied egress policy is in an unknown state and may still
 *  carry a placeholder for a credential that no longer exists. Named once so the
 *  bind path and the set-replace path say the same true thing. */
export const UNKNOWN_POLICY_STATE_MESSAGE =
  "the control plane could not confirm what egress policy this sandbox's host is enforcing — it may still be "
  + 'carrying a transform rule for a credential that no longer exists, in which case requests to that destination '
  + 'fail closed. Converge it by re-issuing this request, by re-applying the policy '
  + '(POST /v1/sandboxes/:id/network), or by restarting the sandbox.';

/**
 * How long, and how often, the arm-on-boot watcher waits for a sandbox to reach
 * `running`.
 *
 * A bind is legal on `provisioning` / `starting` / `resuming` / `restoring`
 * (LEASEABLE_SANDBOX_STATES) — the credential must be armed before the guest's
 * first outbound packet, not after. But there is nothing to push to yet: the
 * host's applyEgressPolicy needs a live TAP and answers "not running on this
 * host" otherwise. The boot command that IS in flight was enqueued before this
 * bind existed, so its payload cannot carry the new rule.
 *
 * So: watch, then push once it is up. 3 minutes at 250 ms is ~720 primary-key
 * reads, the same shape as the create path's ssh-key injector. A boot slower
 * than that (a multi-GiB chunked template materializing from S3 can run minutes)
 * falls back to the next fresh-TAP transition, which replays the derived rules
 * like any other — the credential is late, never wrong.
 */
const ARM_WATCH_MS = 180_000;
const ARM_POLL_MS = 250;

/** States from which the sandbox will never reach `running` on its own. */
const ARM_GIVE_UP_STATES = new Set(['stopped', 'archived', 'failed-start', 'failed', 'deleted']);

/**
 * Fire-and-forget: arm this sandbox's bindings as soon as it is running.
 *
 * Deliberately not awaited — the bind response must not block on a cold boot —
 * and deliberately best-effort: it lives in this process, so a control-plane
 * restart drops it. That is acceptable because it is a LATENCY optimisation over
 * the durable path (the fresh-TAP replay), never the only one.
 */
export function armWhenRunning(sandboxId: string): void {
  (async () => {
    const deadline = Date.now() + ARM_WATCH_MS;
    while (Date.now() < deadline) {
      const t = await policyTarget(db, sandboxId);
      if (!t || t.deleted || ARM_GIVE_UP_STATES.has(t.state)) return;
      if (t.state === 'running' && t.hostId) {
        // Waits for the host even though nobody is holding a request open on
        // this: the wait is what keeps the policy lock held until the command
        // has run, and releasing it at the enqueue would let a request-path
        // apply overtake this one on the host and lose to it.
        const out = { shed: false };
        await pushEffectivePolicy(sandboxId, POLICY_APPLY_WAIT_MS, out);
        // Shed by the apply gate: another apply of this org holds its one slot
        // (sub-100 ms on a healthy host), so try again on the next poll rather
        // than leave the credential for the next start. Anything else is final.
        if (!out.shed) return;
      }
      await Bun.sleep(ARM_POLL_MS);
    }
    console.warn(`[secrets] gave up waiting for ${sandboxId} to boot before arming; the next start will replay the rules`);
  })().catch((e) => console.warn(`[secrets] arm-on-boot for ${sandboxId} failed: ${e?.message ?? e}`));
}

/**
 * Fire-and-forget: a sandbox just reported `running` while its stored policy is
 * PENDING (POST /:id/network wrote it with `applied_at: null` while it was
 * stopped). Push the stored policy once more and stamp applied_at on the host's
 * confirm.
 *
 * Usually the boot payload already carried this policy (the store and the start
 * claim serialize on the row) and the push is an idempotent re-apply. It is
 * what makes the other case correct: a LATE completion of an older start (the
 * stopped -> running edge in sandboxState.ts), whose payload was enqueued
 * before the policy was stored. Without the push that box would run the older
 * policy while the row reports the newer one. A push that does not confirm
 * leaves the mark in place, so GET /:id/network keeps saying `pending: true`.
 */
export function settlePendingPolicy(sandboxId: string): void {
  (async () => {
    for (let i = 0; i < 4; i++) {
      const out = { shed: false };
      await pushEffectivePolicy(sandboxId, POLICY_APPLY_WAIT_MS, out, { stampPending: true });
      if (!out.shed) return;
      await Bun.sleep(ARM_POLL_MS);
    }
  })().catch((e) => console.warn(`[network] pending policy for ${sandboxId} not settled: ${e?.message ?? e}`));
}

/**
 * After a routing edit, is every sandbox this secret is bound to still (a) inside
 * the host's per-host ceilings and (b) able to arm EVERY binding it holds?
 *
 * (a) is the aggregate cap. Widening `allow` onto a host whose header budget is
 *     already spent — by the tenant's own transforms, or by co-tenant bindings —
 *     produces a policy egresspolicy.Parse rejects wholesale, which fails every
 *     subsequent start of the sandbox. Refused, never clamped.
 * (b) is the host's arming condition, and it is checked for every binding on the
 *     sandbox, not just this secret's. One header on one host carries one
 *     credential, so moving this secret onto an occupied header displaces somebody
 *     — and the host answers ONE unarmable binding by refusing the sandbox's WHOLE
 *     lease. Checking only the edited secret would let it break its neighbours.
 *
 * Throws SecretInputError(409) so the caller's transaction rolls the rewrap back.
 * Two reads, regardless of how many sandboxes are bound.
 */
async function assertBoundSandboxesStayArmable(
  tx: any, sandboxIds: readonly string[], secretId: string,
): Promise<void> {
  if (sandboxIds.length === 0) return;
  const [derived, rows] = await Promise.all([
    derivedRulesForMany(tx, sandboxIds),
    tx.select({ id: sandboxes.id, metadata: sandboxes.metadata }).from(sandboxes)
      .where(inArray(sandboxes.id, sandboxIds as string[])),
  ]);
  const polById = new Map<string, NetworkPolicy | null>(
    (rows as Array<{ id: string; metadata: unknown }>).map((r) => [r.id, storedPolicy(r)]),
  );
  for (const sandboxId of sandboxIds) {
    const d = derived.get(sandboxId);
    if (!d) continue;
    try {
      // `boundSecretHosts` too, not just the rules: widening `allow` adds
      // DOMAINS to every bound sandbox's merged policy as well as rules, and the
      // domain list has its own ceiling the host rejects the whole policy over.
      withDerivedRules(polById.get(sandboxId) ?? null, d.rules, boundSecretHosts(d));
    } catch (e: any) {
      if (e instanceof PolicyCapError) throw capRefusal(e);
      throw e;
    }
    const unplaced = unplacedBindings(d);
    if (unplaced.length) {
      const own = unplaced.some((u) => d.bindings.some((b) => b.id === u.bindingId && b.secretId === secretId));
      throw new SecretInputError(
        `this routing leaves ${unplaced.length} binding(s) on ${sandboxId} with no header of their own `
        + `(${[...new Set(unplaced.map((u) => u.host))].join(', ')})`
        + (own ? '' : ' — including one belonging to ANOTHER secret')
        + '. One header on one host carries one credential, and the host refuses the whole sandbox\'s lease when any '
        + 'binding is unarmable, so the edit is refused instead.',
        'header_already_bound', 409,
      );
    }
  }
}

/**
 * Re-apply the effective policy to every RUNNING sandbox in `sandboxIds`.
 * Fire-and-forget: see the call site for why this is not allowed to fail an edit.
 */
function repushBoundSandboxes(sandboxIds: readonly string[]): void {
  if (sandboxIds.length === 0) return;
  (async () => {
    for (const sandboxId of sandboxIds) {
      const t = await policyTarget(db, sandboxId);
      if (!t || t.deleted || t.state !== 'running' || !t.hostId) continue;
      await pushEffectivePolicy(sandboxId, POLICY_APPLY_WAIT_MS)
        .catch((e) => console.warn(`[secrets] re-push after a routing edit failed for ${sandboxId}: ${e?.message ?? e}`));
    }
  })().catch(() => {});
}

/**
 * Bump `sandboxes.secrets_epoch` for every affected sandbox, in the SAME
 * transaction as the change that affected it. The host zeroizes and re-leases
 * on the next epoch it sees, so a revoked or rotated credential cannot survive
 * in an armed proxy.
 *
 * Incremented in SQL (`secrets_epoch + 1`), never read-modify-written in JS: two
 * concurrent unbinds on the same sandbox would otherwise both read N and both
 * write N+1, and a host that already saw N+1 would never re-lease.
 */
export async function bumpSecretsEpoch(tx: any, sandboxIds: string[]): Promise<void> {
  if (sandboxIds.length === 0) return;
  await tx.update(sandboxes)
    .set({ secretsEpoch: sqlExpr`${sandboxes.secretsEpoch} + 1` })
    .where(inArray(sandboxes.id, sandboxIds));
}

/**
 * Map a Postgres unique violation onto the refusal that names the real cause.
 *
 * The in-handler pre-checks (held behind a FOR UPDATE row lock) are what
 * normally answer these; the indexes are the backstop for the one path a lock
 * cannot serialize — two writers on two different rows racing for the same
 * name. Answering every 23505 with one generic message would report a binding
 * collision as a name collision, so each constraint gets its own answer.
 */
function uniqueViolation(e: any): { error: string; code: string } | null {
  if (!isUniqueViolation(e)) return null;
  const constraint = pgConstraintName(e) ?? '';
  if (constraint.includes('sandbox_env')) {
    return { error: 'this sandbox already has a live binding under that env_name', code: 'env_name_conflict' };
  }
  if (constraint.includes('placeholder')) {
    // 130 bits from a CSPRNG: this is not reachable in practice. It is answered
    // rather than 500'd so the one-in-2^65 case is a retryable client error.
    return { error: 'binding token collision — retry', code: 'placeholder_collision' };
  }
  return { error: 'that name is already in use in this organization', code: 'name_conflict' };
}

/** Wrap a handler so a validation refusal is a clean 4xx instead of a 500. */
export const handle = (fn: (c: any) => Promise<Response>) => async (c: any): Promise<Response> => {
  try {
    return await fn(c);
  } catch (e: any) {
    if (e instanceof SecretInputError) return c.json({ error: e.message, code: e.code, ...(e.detail ?? {}) }, e.status);
    const dup = uniqueViolation(e);
    if (dup) return c.json(dup, 409);
    throw e;
  }
};

export async function jsonBody(c: any): Promise<Record<string, unknown>> {
  const raw = await c.req.json().catch(() => null);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, unknown>;
}

const forbidden = (c: any, message: string, code = 'forbidden') => c.json({ error: message, code }, 403);
const notFound = (c: any) => c.json({ error: 'secret not found', code: 'not_found' }, 404);

export const isSecretId = (id: string): boolean => /^sec_[0-9A-HJKMNP-TV-Z]{26}$/.test(id);
const isBindingId = (id: string): boolean => /^sb_[0-9A-HJKMNP-TV-Z]{26}$/.test(id);

/** Owner/admin gate, phrased identically everywhere it is applied. */
export function denyUnlessManager(c: any, auth: AuthCtx): Response | null {
  if (canManageSecrets(auth)) return null;
  return forbidden(
    c,
    'org owners, admins, or an approved service key only — managing org secrets is not a member capability',
    'owner_admin_only',
  );
}

/** Store a new org secret at gen 1, inside the caller's (global) transaction. Inputs are already validated. */
export async function insertOrgSecret(tx: any, s: {
  orgId: string; userId: string | null; name: string; description: string | null; value: string;
  allow: string[]; headers: string[]; onEcho: SecretOnEcho; mode: SecretMode;
}): Promise<SecretRow> {
  const id = `sec_${ulid()}`;
  const gen = 1;
  const envelope = sealSecret(s.value, ctxFor({ ...s, id }, gen));
  // The count and the insert under one per-org lock: two concurrent
  // creates at limit - 1 must not both see room.
  await tx.execute(sqlExpr`SELECT pg_advisory_xact_lock(hashtext(${`secret-create:${s.orgId}`}))`);
  const max = secretsPerOrgMax();
  const [live] = await tx.select({ n: sqlExpr<number>`count(*)::int` })
    .from(orgSecrets)
    .where(and(eq(orgSecrets.orgId, s.orgId), isNull(orgSecrets.deletedAt)));
  const used = Number(live?.n ?? 0);
  if (used >= max) {
    throw new SecretInputError(
      `this organization has ${used} secrets, the most it may hold (${max}); delete one first`,
      'secret_limit', 409, { limit: max, used },
    );
  }
  const [created] = await tx.insert(orgSecrets).values({
    id, orgId: s.orgId, name: s.name, description: s.description,
    currentGen: gen, allow: s.allow, headers: s.headers, onEcho: s.onEcho, mode: s.mode,
    createdBy: s.userId,
  }).returning();
  await tx.insert(orgSecretVersions).values({ secretId: id, gen, valueEnc: envelope, createdBy: s.userId });
  return created;
}

/** Store a new value at gen+1 for a secret the caller holds FOR UPDATE, and
 *  bump the epoch of every sandbox bound to it, so their hosts re-lease. */
export async function rotateOrgSecret(tx: any, sec: SecretRow, value: string, userId: string | null): Promise<number> {
  assertValueFitsMode(value, sec.mode ?? 'header');
  const oldGen = sec.currentGen;
  const newGen = oldGen + 1;
  const envelope = sealSecret(value, ctxFor(sec, newGen));
  await tx.insert(orgSecretVersions).values({ secretId: sec.id, gen: newGen, valueEnc: envelope, createdBy: userId });
  await tx.update(orgSecretVersions).set({ retiredAt: new Date() })
    .where(and(eq(orgSecretVersions.secretId, sec.id), eq(orgSecretVersions.gen, oldGen)));
  await tx.update(orgSecrets).set({ currentGen: newGen }).where(eq(orgSecrets.id, sec.id));
  // "Out of credit" was said of the old value (orgSecrets/keyFailover.ts).
  const flagged: Array<{ id: string; until: Date | null }> = await tx.select({ id: sandboxSecretBindings.id, until: sandboxSecretBindings.exhaustedUntil })
    .from(sandboxSecretBindings).where(and(eq(sandboxSecretBindings.secretId, sec.id), isNull(sandboxSecretBindings.revokedAt)));
  const clear = flagged.filter((b) => b.until).map((b) => b.id);
  if (clear.length) await tx.update(sandboxSecretBindings).set({ exhaustedUntil: null }).where(inArray(sandboxSecretBindings.id, clear));
  await bumpSecretsEpoch(tx, await liveBindingSandboxIds(tx, sec.id));
  return newGen;
}

/** The second scope check rule 2 exists for. */
function denyRoutingEditWithoutUse(c: any, auth: AuthCtx): Response | null {
  if (hasSecretsUse(auth)) return null;
  return c.json({
    error: "editing allow/headers/on_echo requires the 'secrets:use' scope in addition to 'secrets:write' — " +
      'widening the allowlist to a destination you control discloses the value',
    code: 'insufficient_scope',
    required: 'secrets:use',
  }, 403);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * A key confined to sandboxes (`sandbox:<id>` scopes) never changes an org
 * secret itself: create, PATCH (destinations, headers, echo policy), a new
 * version, delete. Bind and unbind were confined to the key's own sandboxes
 * (batch 7), but PATCH was not: a key minted `["sandbox:sbx_A",
 * "secrets:write","secrets:use"]` could add its own host to any org secret's
 * allow-list, bind it to sbx_A and curl that host, and the proxy injected the
 * plaintext there (review 2026-11-16). Reads, and bind/unbind on its own
 * sandboxes, are unchanged; unconfined sessions and keys are untouched.
 */
export function denyIfSandboxConfined(c: any, auth: AuthCtx): Response | null {
  if (scopedSandboxIds(auth.scopes).length === 0) return null;
  return c.json({ error: 'a key confined to a sandbox cannot change org secrets', code: 'sandbox_out_of_scope' }, 403);
}

export const secretsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // Rule 1's transport half. Set on EVERY response including errors and the
  // 503 below, so no intermediary or browser retains a secrets response.
  .use('*', async (c, next) => {
    await next();
    try { c.res.headers.set('Cache-Control', 'no-store'); } catch { /* response already sent */ }
  })

  // The keyring is the feature switch. Without PT_SECRETS_ACTIVE_KID +
  // PT_SECRETS_KEY_<KID> nothing here can seal or open anything, so say so
  // once, loudly, instead of failing at the first write with a crypto error.
  .use('*', async (c, next) => {
    if (!keyringConfigured()) {
      return c.json({
        error: 'org secrets are not configured on this control plane — set PT_SECRETS_ACTIVE_KID and PT_SECRETS_KEY_<KID>',
        code: 'secrets_unavailable',
      }, 503);
    }
    await next();
  })

  // ── bindings ─────────────────────────────────────────────────────────────
  // Registered BEFORE the /:id routes so `bindings` can never be read as a
  // secret id, whatever the router's precedence rules happen to be.
  //
  // Graded `secrets:use` by requiredScope() (scopes.ts) because binding is what
  // ARMS the proxy to write the plaintext onto a sandbox's requests — the one
  // action whose misuse discloses a credential and cannot be undone by
  // revoking the key.
  // A bind either arms the datapath or is refused. See rule 6 in the header.
  //
  // The host will not arm a credential on a sandbox whose egress policy cannot
  // protect it: it needs the proxy in the path, a domain allow-list, a
  // default-deny, and a transform rule naming the header. Left to itself that
  // refusal surfaces minutes later as a 503 on an unrelated request, with
  // nothing pointing back at the bind that caused it — which is exactly how a
  // live run of this feature failed.
  //
  // So the policy is evaluated here. What the CALLER must have set is the part
  // that changes the sandbox's own reachability, because silently imposing
  // default-deny on bind would cut off traffic they never asked us to touch.
  // The transform rule is the CP's, because it must be: the placeholder is never
  // returned by this API, so no caller can author it. It is DERIVED from the rows
  // rather than written into the tenant's policy — see rule 7 in the header.
  //
  // Four refusals, in this order, and the order is what makes them race-free
  // (they all sit under the sandbox row's FOR UPDATE lock):
  //   env_name_conflict    — this env name is already live on the sandbox
  //   binding_limit        — 16 bindings per sandbox
  //   header_already_bound — on some allowed host, every header this secret may use
  //                          is already carrying another binding's credential.
  //                          One header on one host carries exactly one value.
  //   policy_header_limit  — the MERGED policy would exceed a host ceiling, which
  //                          the host rejects wholesale (so: never produce it)
  .post('/bindings', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;
    const paced = secretBindPaceWait(auth);
    if (paced !== null) return secretBindPacedResponse(paced);

    const body = await jsonBody(c);
    const sandboxId = typeof body.sandbox_id === 'string' ? body.sandbox_id
      : (typeof body.sandboxId === 'string' ? body.sandboxId : '');
    if (!sandboxId) throw new SecretInputError('sandbox_id is required');
    // A `sandbox:<id>` key acts on its own sandbox (and its direct children)
    // only, as on every /v1/sandboxes/:id route; the sandbox id here rides in
    // the body, which the scope gate never sees, so a key minted for sandbox A
    // could arm a credential on sandbox B. Out of scope reads as not found.
    const bindRoots = scopedSandboxIds(auth.scopes);
    if (bindRoots.length && !(await inScope(sandboxId, bindRoots))) {
      return c.json({ error: 'sandbox not found', code: 'not_found' }, 404);
    }
    // `alias` is accepted here too, so one vocabulary works on both surfaces.
    // The default is deliberately NOT applied on this route: POST /v1/secrets/
    // bindings has always required the key explicitly and SDKs ship that
    // contract, so making it optional here would change a documented shape.
    const envName = parseEnvName(readAlias(body));
    const secretRef = body.secret_id ?? body.secretId ?? body.secret ?? body.name;
    if (typeof secretRef !== 'string' || secretRef.length === 0) {
      throw new SecretInputError('secret_id (or secret name) is required');
    }

    const out = await db.transaction(async (tx) => {
      // The policy lock FIRST, before any row lock, so the acquisition order is
      // the same everywhere and no pair of these transactions can deadlock.
      // Without it the gap check below reads `metadata` outside the serializer
      // that POST /v1/sandboxes/:id/network holds: a policy edit committing in
      // that window makes this bind pass a check against a policy that no longer
      // exists, and the credential is attached to a sandbox the host will refuse
      // to arm it on.
      await lockSandboxPolicy(tx, sandboxId);
      // Lock the secret so a concurrent DELETE cannot land between the
      // existence check and the binding insert — a binding to an erased secret
      // is a lease request the host can never satisfy.
      //
      // Two databases: org_secrets is GLOBAL and this transaction is REGIONAL
      // (db/ownership.ts), so the row is read from the database that owns it
      // and the lock is dropped rather than faked — it could not hold this
      // transaction anyway, and FOR UPDATE on the regional replica is refused
      // outright. The delete path covers the race by revoking bindings BEFORE
      // erasing, so a bind that races a delete ends up revoked and the lease
      // fails closed.
      const secretsReader: any = GLOBAL_DB_IS_SEPARATE ? dbGlobal : tx;
      const secretQuery = secretsReader.select().from(orgSecrets)
        .where(and(
          isSecretId(secretRef) ? eq(orgSecrets.id, secretRef) : eq(orgSecrets.name, secretRef),
          eq(orgSecrets.orgId, auth.orgId),          // resolution is ALWAYS in-org
          isNull(orgSecrets.deletedAt),
        )).limit(1);
      const [sec] = await (GLOBAL_DB_IS_SEPARATE ? secretQuery : secretQuery.for('update'));
      if (!sec) return { kind: 'no_secret' as const };
      // In placeholder mode the alias IS the env var name, so it has to be one.
      if (sec.mode === 'placeholder') parsePlaceholderEnvName(envName);

      // Lock the sandbox row too: it serializes concurrent binds for the same
      // sandbox, which is what makes the cap check and the (sandbox, env)
      // uniqueness check below race-free rather than merely usually-right.
      const [sbx] = await tx.select({
        id: sandboxes.id, state: sandboxes.state,
        hostId: sandboxes.hostId, metadata: sandboxes.metadata, envVars: sandboxes.envVars,
      })
        .from(sandboxes)
        .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.orgId, auth.orgId), isNull(sandboxes.deletedAt)))
        .limit(1).for('update');
      if (!sbx) return { kind: 'no_sandbox' as const };
      if (sbx.state === 'deleted') return { kind: 'no_sandbox' as const };
      const trustEnvConflicts = secretTrustEnvConflicts(sbx.envVars);
      if (trustEnvConflicts.length) {
        return { kind: 'trust_env' as const, conflicts: trustEnvConflicts };
      }

      const pol = storedPolicy(sbx as { metadata?: unknown });
      const secAllow = (sec.allow ?? []) as string[];

      const live = await tx.select({ id: sandboxSecretBindings.id, envName: sandboxSecretBindings.envName })
        .from(sandboxSecretBindings)
        .where(and(eq(sandboxSecretBindings.sandboxId, sandboxId), isNull(sandboxSecretBindings.revokedAt)));
      if (live.some((b: { envName: string }) => b.envName === envName)) return { kind: 'env_taken' as const };
      if (live.length >= MAX_BINDINGS_PER_SANDBOX) return { kind: 'cap' as const, count: live.length };

      const placeholderMode = sec.mode === 'placeholder';
      // A placeholder-mode binding needs a host that resolves guest-written
      // placeholders. A v2 host would reject the substitute-only rule and with
      // it the sandbox's whole policy, so refuse up front with the code every
      // other "this host cannot carry it" answer uses.
      if (placeholderMode && sbx.hostId) {
        const [h] = await tx.select({ secretPolicyV: hosts.secretPolicyV }).from(hosts).where(eq(hosts.id, sbx.hostId)).limit(1);
        if (!hostCarriesSecretsAt(h, SECRETS_PLACEHOLDER_WIRE_VERSION)) return { kind: 'host_too_old' as const };
      }

      // Would this credential land where another one already is? Checked from the
      // rows the datapath is derived from, under the same row lock as the insert,
      // so two concurrent binds cannot both see the pair free.
      const secHeaders = (sec.headers ?? []) as string[];
      const derivedNow = await derivedRulesFor(tx, sandboxId);
      const clash = placeholderMode
        ? placeholderHeaderCollision(derivedNow, secAllow, secHeaders)
        : headerCollision(derivedNow, secAllow, secHeaders);
      if (clash) return { kind: 'header_taken' as const, ...clash };

      const [created] = await tx.insert(sandboxSecretBindings).values({
        id: `sb_${ulid()}`, sandboxId, orgId: auth.orgId, secretId: sec.id, envName,
        placeholder: mint(),
      }).returning();
      if (placeholderMode) {
        // The env var the guest reads, in the same transaction as the row that
        // makes it resolvable. See orgSecrets/placeholderEnv.ts.
        const { conflict } = await syncPlaceholderEnv(tx, sandboxId);
        if (conflict) throw new SecretInputError(placeholderEnvConflictMessage(conflict), 'env_name_conflict', 409);
      }
      await bumpSecretsEpoch(tx, [sandboxId]);

      // The transform rule is NOT written to the sandbox row. It is derived from
      // the row that was just inserted, here and on every later push. Re-reading
      // through derivedRulesFor rather than composing the new rule by hand is the
      // point: there is one derivation, and this is a use of it, so the policy the
      // host is about to enforce is the same policy the next start will replay.
      //
      // The result is DISCARDED — the push below re-derives it under the policy
      // lock, on committed rows. What this call is for is the refusal: throwing
      // on an over-cap merge (rather than returning a kind) is what rolls the
      // insert back, and a bind that would produce a policy egresspolicy.Parse
      // rejects must leave no row behind, because that policy failing to apply
      // fails every subsequent start of the sandbox.
      try {
        await effectivePolicy(tx, sandboxId, pol);
      } catch (e: any) {
        if (e instanceof PolicyCapError) throw capRefusal(e);
        throw e;
      }

      return {
        kind: 'ok' as const, secret: sec, binding: created as BindingRow,
        hostId: sbx.hostId, state: sbx.state,
      };
    });

    if (out.kind === 'ok') spendSecretBindPace(auth);
    if (out.kind === 'no_secret') return notFound(c);
    if (out.kind === 'no_sandbox') return c.json({ error: 'sandbox not found', code: 'not_found' }, 404);
    if (out.kind === 'env_taken') {
      return c.json({ error: `this sandbox already has a live binding named ${envName}`, code: 'env_name_conflict' }, 409);
    }
    if (out.kind === 'host_too_old') {
      return c.json({
        error: "this sandbox's host does not support placeholder-mode secrets yet; restart the sandbox to move it to one that does",
        code: SECRETS_UNSUPPORTED_HOST,
        required_secrets_v: SECRETS_PLACEHOLDER_WIRE_VERSION,
      }, 409);
    }
    if (out.kind === 'trust_env') {
      return c.json({
        error: 'a sandbox with org secrets cannot override the host-managed TLS trust environment',
        code: 'secret_tls_env_conflict',
        conflicts: out.conflicts,
      }, 409);
    }
    if (out.kind === 'header_taken') {
      return c.json({
        error: `every header this secret may use (${out.headers.join(', ')}) is already carrying another binding's `
          + `credential for ${out.host} — one header on one host can carry one credential. Unbind that one first, or `
          + 'give this secret a header of its own.',
        code: 'header_already_bound',
        host: out.host, headers: out.headers,
      }, 409);
    }
    if (out.kind === 'cap') {
      return c.json({
        error: `a sandbox may hold at most ${MAX_BINDINGS_PER_SANDBOX} secret bindings (it has ${out.count})`,
        code: 'binding_limit',
      }, 409);
    }

    // Push the merged policy to the host. A running sandbox must be enforcing it
    // before the bind is reported as done; otherwise the caller is told a
    // credential is attached while the datapath still knows nothing about it.
    //
    // Through the shared helper rather than pushing `out.policy` (the merge
    // computed inside the transaction above): the transaction has COMMITTED by
    // now, so the tenant half of that snapshot may already be stale. The helper
    // re-reads the stored policy under the policy lock and merges the same
    // derived rules onto whatever is committed, so a bind can never re-install a
    // policy a concurrent lockdown has replaced.
    if (out.state === 'running' && out.hostId) {
      const applied = await pushEffectivePolicy(sandboxId, POLICY_APPLY_WAIT_MS).catch(() => false);

      if (!applied) {
        // Undo, so a caller never holds a binding the datapath is not carrying.
        // Revoking rather than deleting keeps the row as evidence, and the epoch
        // bump on the way out makes the host re-lease and drop it.
        //
        // Removing the row does remove the RULE — from the next derivation. It
        // does not remove it from whatever the host is enforcing right now: a
        // failed push is as likely to be a TIMEOUT as a refusal, and a command
        // the control plane stopped waiting for still runs. So the row rollback
        // is followed by a compensating push, and the answer distinguishes "the
        // sandbox is as it was" from "we do not know what it is" rather than
        // asserting the first. See confirmRestoredPolicy.
        //
        // The rollback error is NOT swallowed: a rollback that itself failed is
        // the one case where the caller holds a binding nothing agreed to, and
        // silently reporting it as "nothing was attached" is how it stays
        // invisible.
        let restored = true;
        try {
          await db.transaction(async (tx) => {
            await tx.update(sandboxSecretBindings)
              .set({ revokedAt: new Date() })
              .where(eq(sandboxSecretBindings.id, out.binding.id));
            await bumpSecretsEpoch(tx, [sandboxId]);
          });
        } catch (e: any) {
          restored = false;
          console.error(`[secrets] rolling back bind ${out.binding.id} on ${sandboxId} FAILED: ${e?.message ?? e}`);
        }
        if (restored) restored = await confirmRestoredPolicy(sandboxId);

        return c.json({
          error: restored
            ? 'the host did not accept the policy this binding needs; nothing was attached'
            : `the host did not accept the policy this binding needs. ${UNKNOWN_POLICY_STATE_MESSAGE}`,
          code: 'policy_apply_failed',
          restored,
        }, 503);
      }
    } else if (out.hostId && LEASEABLE_SANDBOX_STATES.has(out.state)) {
      // Placed, leaseable, but not up yet: `provisioning` / `starting` /
      // `resuming` / `restoring`. The host will ask for this credential on its
      // next reconcile and refuses to arm one whose applied policy carries no
      // matching transform rule — and the boot command already in flight was
      // enqueued before this binding existed, so its frozen payload cannot carry
      // the rule. Watch for `running` and push then. See armWhenRunning.
      armWhenRunning(sandboxId);
    }

    await audit(c, 'secret.bind', {
      resourceType: 'secret', resourceId: out.secret.id, sync: true,
      metadata: { binding_id: out.binding.id, sandbox_id: sandboxId, env_name: envName, name: out.secret.name },
    });
    return c.json(publicBinding(out.binding), 201);
  }))

  .delete('/bindings/:id', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;
    const id = c.req.param('id');
    if (!isBindingId(id)) return c.json({ error: 'binding not found', code: 'not_found' }, 404);
    // A `sandbox:<id>` key unbinds on its own sandbox (and direct children)
    // only. Checked before the transaction (a binding's sandbox never changes),
    // so the scope read never holds a second pool connection inside it.
    const unbindRoots = scopedSandboxIds(auth.scopes);
    if (unbindRoots.length) {
      const [pre] = await db.select({ sandboxId: sandboxSecretBindings.sandboxId }).from(sandboxSecretBindings)
        .where(and(eq(sandboxSecretBindings.id, id), eq(sandboxSecretBindings.orgId, auth.orgId))).limit(1);
      if (!pre || !(await inScope(pre.sandboxId, unbindRoots))) {
        return c.json({ error: 'binding not found', code: 'not_found' }, 404);
      }
    }

    const out = await db.transaction(async (tx) => {
      const [b] = await tx.select().from(sandboxSecretBindings)
        .where(and(
          eq(sandboxSecretBindings.id, id),
          eq(sandboxSecretBindings.orgId, auth.orgId),
          isNull(sandboxSecretBindings.revokedAt),
        )).limit(1).for('update');
      if (!b) return null;
      const revokedAt = new Date();
      await tx.update(sandboxSecretBindings).set({ revokedAt })
        .where(eq(sandboxSecretBindings.id, id));
      // The env var leaves with the binding (a no-op for a header-mode binding,
      // which never wrote one). See orgSecrets/placeholderEnv.ts.
      await syncPlaceholderEnv(tx, b.sandboxId);
      // Same transaction as the revoke: an epoch that lags the revoke is a
      // window in which the host keeps serving the credential.
      await bumpSecretsEpoch(tx, [b.sandboxId]);
      return { ...b, revokedAt } as BindingRow;
    });
    if (!out) return c.json({ error: 'binding not found', code: 'not_found' }, 404);

    // Re-push, so the placeholder LEAVES the applied policy. The epoch bump above
    // is what strips the credential (the host zeroizes on the next lease), but the
    // dead rule is not merely untidy: the host reads a transform rule whose value
    // is placeholder-shaped as "this request WOULD have carried a credential", so
    // with nothing armed behind it every request to that host fails CLOSED. The
    // storing implementation left it there forever.
    //
    // Best-effort, and not a reason to fail the unbind: the revoke has already
    // happened and the security-relevant half (the credential is gone) is done.
    let warning: string | undefined;
    const t = await policyTarget(db, out.sandboxId);
    if (t && !t.deleted && t.state === 'running' && t.hostId) {
      const ok = await pushEffectivePolicy(out.sandboxId, POLICY_APPLY_WAIT_MS)
        .catch(() => false);
      if (!ok) {
        warning = 'the credential is revoked, but the host did not accept the updated egress policy — '
          + 'requests from this sandbox to that hostname will fail closed until the policy is re-applied '
          + '(POST /v1/sandboxes/:id/network, or the next start)';
      }
    }

    await audit(c, 'secret.unbind', {
      resourceType: 'secret', resourceId: out.secretId, sync: true,
      metadata: { binding_id: out.id, sandbox_id: out.sandboxId, env_name: out.envName },
    });
    return c.json({ ...publicBinding(out), ...(warning ? { warning } : {}) });
  }))

  // ── create ───────────────────────────────────────────────────────────────
  // secrets:write (route gate) + owner/admin (here). The value goes in and is
  // never returned; the response is the same projection GET returns.
  .post('/', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;
    const confined = denyIfSandboxConfined(c, auth);
    if (confined) return confined;

    const body = await jsonBody(c);
    const suppliedKey = c.req.header('idempotency-key');
    const enabled = globalCreateIdempotencyEnabled(auth.orgId) || regionalCreateIdempotencyEnabled(auth.orgId);
    if (!enabled && suppliedKey !== undefined && !idemKeyInvalid(suppliedKey)
      && (await globalCreateReceipt(dbGlobal, auth.orgId, suppliedKey))?.operationId) return c.json(createKeyReused.response, createKeyReused.status);
    const key = enabled ? suppliedKey : undefined;
    if (key !== undefined && idemKeyInvalid(key)) {
      return c.json({ error: 'Idempotency-Key must have 8-255 characters', code: 'idempotency_key_invalid' }, 400);
    }
    const replay = async (tx: DbTx | typeof dbGlobal) => {
      if (key === undefined) return;
      const prior = await globalCreateReceipt(tx, auth.orgId, key);
      if (!prior) return;
      if (prior.operation !== 'secret' || !matchesSecretCreate(body, prior.requestHash)) return createKeyReused;
      const [original] = await tx.select({ id: orgSecrets.id }).from(orgSecrets).where(and(
        eq(orgSecrets.orgId, auth.orgId), eq(orgSecrets.id, prior.webhookId), isNull(orgSecrets.deletedAt),
      ));
      if (!original) return { status: 409 as const,
        response: { error: 'original secret was deleted', code: 'idempotency_replay_gone' } };
      return { status: 201 as const, response: prior.response };
    };
    if (key !== undefined) {
      const prior = await replay(dbGlobal);
      if (prior) return c.json(prior.response, prior.status);
    }
    const name = parseSecretName(body.name);
    const description = parseDescription(body.description);
    const mode = parseSecretMode(body.mode);
    const value = parseSecretValue(body.value);
    assertValueFitsMode(value, mode);
    const allow = parseAllow(body.allow);
    // Placeholder mode names headers the GUEST may put the placeholder in, and
    // has a default: Authorization and x-api-key cover the clients that read a
    // key from the env. Header mode has none — the proxy has to be told where
    // to write.
    const headers = mode === 'placeholder' && body.headers === undefined
      ? parseHeaderNames([...PLACEHOLDER_MODE_DEFAULT_HEADERS])
      : parseHeaderNames(body.headers);
    const onEcho = body.on_echo === undefined && body.onEcho === undefined
      ? ('block' as SecretOnEcho)
      : parseOnEcho(body.on_echo ?? body.onEcho);

    const gen = 1;
    const result = await dbGlobal.transaction(async (tx) => {
      if (key !== undefined) {
        await lockGlobalCreate(tx, auth.orgId);
        const prior = await replay(tx);
        if (prior) return prior;
      }
      const row = await insertOrgSecret(tx, {
        orgId: auth.orgId, userId: auth.userId ?? null, name, description, value, allow, headers, onEcho, mode,
      });
      const response = publicSecret(row);
      if (key !== undefined) {
        const requestHash = secretCreateFingerprint(body);
        await tx.insert(webhookCreateReceipts).values({ orgId: auth.orgId, key, operation: 'secret',
          requestHash, webhookId: row.id, response, createdAt: sqlExpr`clock_timestamp()`,
        }).onConflictDoUpdate({ target: [webhookCreateReceipts.orgId, webhookCreateReceipts.key],
          set: { operation: 'secret', requestHash, webhookId: row.id, response, createdAt: sqlExpr`clock_timestamp()` } });
      }
      return { status: 201 as const, createdId: row.id, response };
    });
    if ('createdId' in result) await audit(c, 'secret.create', {
      resourceType: 'secret', resourceId: result.createdId, sync: true,
      metadata: { name, gen, allow, headers, on_echo: onEcho, mode },
    });
    return c.json(result.response, result.status);
  }))

  // ── list (cursor-paginated) ──────────────────────────────────────────────
  // Cursor is the last id of the previous page. Ids are ULIDs, so id DESC is
  // creation order and `id < cursor` is a stable page boundary that cannot
  // skip or repeat a row when the set changes underneath (offset can do both).
  .get('/', handle(async (c) => {
    const auth = c.get('auth');
    const limitRaw = parseInt(c.req.query('limit') ?? '', 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), LIST_MAX_LIMIT) : LIST_DEFAULT_LIMIT;
    const cursor = c.req.query('cursor');
    if (cursor !== undefined && !isSecretId(cursor)) throw new SecretInputError('cursor must be a secret id from a previous page');

    const where = cursor
      ? and(eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt), lt(orgSecrets.id, cursor))
      : and(eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt));
    const rows = await db.select().from(orgSecrets).where(where)
      .orderBy(desc(orgSecrets.id)).limit(limit + 1);

    const page = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? page[page.length - 1]?.id ?? null : null;

    // `total` counts the whole live set, NOT the page — deliberately without
    // the cursor predicate, so paging through does not watch it count down.
    // One extra count() per list call; this is not a hot path and a cursor API
    // that cannot answer "how many do I have" pushes every caller into
    // fetching all pages to find out.
    const [counted] = await db.select({ n: sqlExpr<number>`count(*)::int` })
      .from(orgSecrets)
      .where(and(eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)));

    return c.json({ items: page.map(publicSecret), total: counted?.n ?? 0, cursor: nextCursor });
  }))

  // ── metadata ─────────────────────────────────────────────────────────────
  .get('/:id', handle(async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!isSecretId(id)) return notFound(c);
    const [s] = await db.select().from(orgSecrets)
      .where(and(eq(orgSecrets.id, id), eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)))
      .limit(1);
    if (!s) return notFound(c);
    const bindings = await db.select().from(sandboxSecretBindings)
      .where(and(
        eq(sandboxSecretBindings.secretId, id),
        eq(sandboxSecretBindings.orgId, auth.orgId),
        isNull(sandboxSecretBindings.revokedAt),
      )).orderBy(asc(sandboxSecretBindings.id)).limit(MAX_BINDINGS_PER_SANDBOX * 16);
    return c.json({ ...publicSecret(s), bindings: bindings.map(publicBinding) });
  }))

  // ── update ───────────────────────────────────────────────────────────────
  // Rule 2 and rule 3 both live here.
  //
  // name/description are metadata: a plain UPDATE, no version bump (`name` is
  // deliberately NOT in the AAD so a rename cannot brick decryption).
  //
  // allow/headers/on_echo are the ROUTING DECISION: they are in the AAD, so an
  // UPDATE without a fresh seal orphans every existing version. The routing
  // branch therefore opens the live version, reseals the plaintext under the
  // NEW routing at gen+1, inserts it, retires the old gen and repoints
  // current_gen — all inside one transaction, with the epoch fan-out.
  .patch('/:id', handle(async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!isSecretId(id)) return notFound(c);
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;
    const confined = denyIfSandboxConfined(c, auth);
    if (confined) return confined;

    const body = await jsonBody(c);
    if (touchesRouting(body)) {
      const d = denyRoutingEditWithoutUse(c, auth);
      if (d) return d;
    }
    // Everything the caller sent is validated BEFORE a transaction opens, so a
    // 400 never holds a row lock.
    const wantName = 'name' in body ? parseSecretName(body.name) : undefined;
    const wantDescription = 'description' in body ? parseDescription(body.description) : undefined;
    const wantAllow = 'allow' in body ? parseAllow(body.allow) : undefined;
    const wantHeaders = 'headers' in body ? parseHeaderNames(body.headers) : undefined;
    const wantOnEcho = ('on_echo' in body || 'onEcho' in body) ? parseOnEcho(body.on_echo ?? body.onEcho) : undefined;
    // mode is immutable: it decides what the stored value MEANS (a full header
    // value, or the bare credential), so changing it is a new secret, not an
    // edit. Accepted only when it restates the current mode (checked below).
    const wantMode = 'mode' in body ? parseSecretMode(body.mode) : undefined;
    if (wantName === undefined && wantDescription === undefined && wantAllow === undefined
        && wantHeaders === undefined && wantOnEcho === undefined) {
      throw new SecretInputError('nothing to update — send name, description, allow, headers or on_echo');
    }

    const out = await dbGlobal.transaction(async (tx) => {
      const [sec] = await tx.select().from(orgSecrets)
        .where(and(eq(orgSecrets.id, id), eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)))
        .limit(1).for('update');
      if (!sec) return { kind: 'not_found' as const };
      if (wantMode !== undefined && wantMode !== (sec.mode ?? 'header')) {
        throw new SecretInputError(
          `mode cannot be changed (this secret is ${sec.mode ?? 'header'} mode): create a new secret in the other mode, `
          + 'bind it, then delete this one',
          'mode_immutable',
        );
      }

      const nextAllow = wantAllow ?? canonicalAllow(sec.allow ?? []);
      const nextHeaders = wantHeaders ?? canonicalHeaders(sec.headers ?? []);
      const nextOnEcho = wantOnEcho ?? sec.onEcho;
      const routingChanged = !sameList(nextAllow, sec.allow)
        || !sameList(nextHeaders, sec.headers)
        || nextOnEcho !== sec.onEcho;

      const meta: Partial<SecretRow> = {};
      if (wantName !== undefined) meta.name = wantName;
      if (wantDescription !== undefined) meta.description = wantDescription;

      if (!routingChanged) {
        if (Object.keys(meta).length > 0) {
          await tx.update(orgSecrets).set(meta).where(eq(orgSecrets.id, sec.id));
        }
        return {
          kind: 'ok' as const, row: { ...sec, ...meta } as SecretRow,
          gen: sec.currentGen, rewrapped: false, affected: [] as string[],
        };
      }

      // BUMP AND REWRAP — the whole reason this is a transaction.
      const oldGen = sec.currentGen;
      const [live] = await tx.select().from(orgSecretVersions)
        .where(and(eq(orgSecretVersions.secretId, sec.id), eq(orgSecretVersions.gen, oldGen)))
        .limit(1).for('update');
      if (!live) return { kind: 'no_version' as const };

      // Opens under the OLD routing (that is what the old AAD binds), reseals
      // under the NEW one. If either half throws, the transaction rolls back
      // and the row keeps an allowlist its ciphertext still authenticates.
      const plaintext = openSecret(live.valueEnc, ctxFor(sec, oldGen));
      const newGen = oldGen + 1;
      const rewrapped = sealSecret(
        plaintext,
        ctxFor({ orgId: sec.orgId, id: sec.id, allow: nextAllow, headers: nextHeaders, onEcho: nextOnEcho, mode: sec.mode }, newGen),
      );

      await tx.insert(orgSecretVersions).values({
        secretId: sec.id, gen: newGen, valueEnc: rewrapped, createdBy: auth.userId ?? null,
      });
      await tx.update(orgSecretVersions).set({ retiredAt: new Date() })
        .where(and(eq(orgSecretVersions.secretId, sec.id), eq(orgSecretVersions.gen, oldGen)));
      await tx.update(orgSecrets)
        .set({ ...meta, allow: nextAllow, headers: nextHeaders, onEcho: nextOnEcho, currentGen: newGen })
        .where(eq(orgSecrets.id, sec.id));
      const affected = await liveBindingSandboxIds(tx, sec.id);
      await bumpSecretsEpoch(tx, affected);

      // A routing edit changes the DERIVED rules of every sandbox this secret is
      // bound to, all at once — so it is the other way to produce a policy the
      // host would reject wholesale, and it has to be checked here, after the
      // UPDATE (so the derive reads the new routing) and inside this transaction
      // (so a refusal rolls the rewrap back with it). Throwing is what does that.
      await assertBoundSandboxesStayArmable(tx, affected, sec.id);

      return {
        kind: 'ok' as const,
        row: { ...sec, ...meta, allow: nextAllow, headers: nextHeaders, onEcho: nextOnEcho, currentGen: newGen } as SecretRow,
        gen: newGen,
        rewrapped: true,
        affected,
      };
    });

    if (out.kind === 'not_found') return notFound(c);
    if (out.kind === 'no_version') {
      return c.json({ error: 'secret has no live version — it cannot be edited', code: 'no_live_version' }, 409);
    }

    // A routing edit changes what the datapath must carry, so re-push it. The
    // epoch bump above only makes the host re-lease; the transform rules for a
    // newly-allowed host, or a newly-named header, come from here. Best-effort and
    // unawaited: the edit is committed either way, and every fresh-TAP transition
    // replays the same derivation, so an unreachable host self-heals on its next
    // start rather than blocking a metadata write on a fleet round-trip.
    if (out.rewrapped) repushBoundSandboxes(out.affected);

    await audit(c, 'secret.update', {
      resourceType: 'secret', resourceId: id, sync: true,
      metadata: {
        name: out.row.name, gen: out.gen, rewrapped: out.rewrapped,
        allow: out.row.allow, headers: out.row.headers, on_echo: out.row.onEcho,
      },
    });
    return c.json(publicSecret(out.row));
  }))

  // ── rotate ───────────────────────────────────────────────────────────────
  // A new VALUE at gen+1, same routing. Bindings — and therefore placeholders —
  // are untouched, so a rotation is invisible to every armed sandbox except as
  // an epoch bump that makes it re-lease.
  .post('/:id/versions', handle(async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!isSecretId(id)) return notFound(c);
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;
    const confined = denyIfSandboxConfined(c, auth);
    if (confined) return confined;

    const body = await jsonBody(c);
    const value = parseSecretValue(body.value);

    const out = await dbGlobal.transaction(async (tx) => {
      const [sec] = await tx.select().from(orgSecrets)
        .where(and(eq(orgSecrets.id, id), eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)))
        .limit(1).for('update');
      if (!sec) return { kind: 'not_found' as const };

      const newGen = await rotateOrgSecret(tx, sec, value, auth.userId ?? null);

      return { kind: 'ok' as const, row: { ...sec, currentGen: newGen } as SecretRow };
    });

    if (out.kind === 'not_found') return notFound(c);

    await audit(c, 'secret.rotate', {
      resourceType: 'secret', resourceId: id, sync: true,
      metadata: { name: out.row.name, gen: out.row.currentGen },
    });
    return c.json(publicSecret(out.row));
  }))

  // ── delete ───────────────────────────────────────────────────────────────
  // ERASES the ciphertext. A soft delete alone is not cryptographic deletion:
  // the credential would still exist, still open under the same key, and still
  // be in every backup taken afterwards.
  .delete('/:id', handle(async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!isSecretId(id)) return notFound(c);
    const deny = denyUnlessManager(c, auth);
    if (deny) return deny;
    const confined = denyIfSandboxConfined(c, auth);
    if (confined) return confined;

    // TWO DATABASES, IN THE ONLY SAFE ORDER. The bindings and the epoch are
    // REGIONAL; the secret and its ciphertext are GLOBAL (db/ownership.ts), so
    // on a regional control plane this cannot be one transaction. Revoke first:
    // if the process dies between the halves, the credential is already
    // unspendable everywhere and the delete is idempotent on retry. The reverse
    // order would leave live bindings pointing at erased ciphertext, which the
    // proxy can only fail closed on.
    // ONE DATABASE: unchanged — lock the secret, revoke, erase, bump, commit.
    // TWO DATABASES: the secret and its ciphertext are GLOBAL and the bindings
    // and epoch are REGIONAL (db/ownership.ts), so this cannot be one
    // transaction, and the row lock has to be taken where the row lives — a
    // SELECT … FOR UPDATE on a replicated copy needs UPDATE rights the regional
    // role deliberately does not have ("permission denied for table
    // org_secrets", us-east, 2026-09-17).
    //
    // So: revoke first, erase second. If the process dies between the halves
    // the credential is already unspendable everywhere and the delete is
    // idempotent on retry. The reverse order would leave live bindings pointing
    // at erased ciphertext, which the proxy can only fail closed on.
    const out = await db.transaction(async (tx) => {
      const [sec] = GLOBAL_DB_IS_SEPARATE
        ? await tx.select().from(orgSecrets)
            .where(and(eq(orgSecrets.id, id), eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)))
            .limit(1)
        : await tx.select().from(orgSecrets)
            .where(and(eq(orgSecrets.id, id), eq(orgSecrets.orgId, auth.orgId), isNull(orgSecrets.deletedAt)))
            .limit(1).for('update');
      if (!sec) return null;

      // Read the fan-out BEFORE revoking — after the revoke the live-binding
      // query returns nothing and the epoch bump would silently no-op, leaving
      // every armed host serving a credential that no longer exists.
      const affected = await liveBindingSandboxIds(tx, sec.id);

      await tx.update(sandboxSecretBindings).set({ revokedAt: new Date() })
        .where(and(eq(sandboxSecretBindings.secretId, sec.id), isNull(sandboxSecretBindings.revokedAt)));
      // Each bound sandbox's env var goes with its binding, as on unbind.
      if (sec.mode === 'placeholder') {
        await promoteFallbacks(tx, sec.id, affected);
        for (const sandboxId of affected) await syncPlaceholderEnv(tx, sandboxId);
      }
      if (!GLOBAL_DB_IS_SEPARATE) {
        await tx.update(orgSecretVersions).set({ valueEnc: ERASED_ENVELOPE })
          .where(eq(orgSecretVersions.secretId, sec.id));
        // DESTROY(secret-delete): org_secrets, not sandboxes.
        await tx.update(orgSecrets).set({ deletedAt: new Date() }).where(eq(orgSecrets.id, sec.id));
      }
      await bumpSecretsEpoch(tx, affected);

      return { sec, affected };
    });
    if (out && GLOBAL_DB_IS_SEPARATE) {
      // The cryptographic half, in the database that owns it. The lock, the
      // ownership re-check and the erase are one transaction there, so two
      // concurrent deletes cannot interleave and a stale read from the replica
      // above cannot delete someone else's secret.
      const erased = await dbGlobal.transaction(async (gtx) => {
        const [sec] = await gtx.select().from(orgSecrets)
          .where(and(eq(orgSecrets.id, out.sec.id), eq(orgSecrets.orgId, auth.orgId)))
          .limit(1).for('update');
        if (!sec || sec.deletedAt) return false;   // already gone: the revoke above still stands
        await gtx.update(orgSecretVersions).set({ valueEnc: ERASED_ENVELOPE })
          .where(eq(orgSecretVersions.secretId, sec.id));
        // DESTROY(secret-delete): org_secrets, not sandboxes.
        await gtx.update(orgSecrets).set({ deletedAt: new Date() }).where(eq(orgSecrets.id, sec.id));
        return true;
      });
      if (!erased) console.warn(`[secrets] ${out.sec.id} was already erased globally; bindings revoked regionally`);
    }
    if (!out) return notFound(c);

    // Delete needs the re-push exactly as much as unbind does, and for exactly
    // the same reason: the epoch bump revokes the LEASE, but the applied policy
    // on the host still carries this secret's `pt_secret_…` placeholder in a
    // transform rule. The proxy reads a placeholder-shaped header value as "this
    // request WOULD have carried a credential" and, with nothing left to resolve
    // it against, fails the request CLOSED (egressproxy.go). So a delete that
    // does not re-push 503s every HTTPS request from every bound sandbox to that
    // hostname until the sandbox restarts — and unlike unbind, there is no
    // remaining binding anyone could remove to clear it.
    //
    // Placed here for the same reason as the routing edit's re-push: after the
    // transaction commits, so the derive reads the revoked rows, and unawaited,
    // because the deletion is done either way and every fresh-TAP transition
    // replays the same derivation for a host that is unreachable right now.
    repushBoundSandboxes(out.affected);

    await audit(c, 'secret.delete', {
      resourceType: 'secret', resourceId: id, sync: true,
      metadata: { name: out.sec.name, gen: out.sec.currentGen, bindings_revoked_on: out.affected.length },
    });
    return c.json({ id, name: out.sec.name, deleted: true, value_erased: true });
  }));
