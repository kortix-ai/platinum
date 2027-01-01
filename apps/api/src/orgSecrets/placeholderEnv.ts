// Org secrets, placeholder mode: the sandbox-env half.
//
// A placeholder-mode binding puts its placeholder (`pt_secret_…`, placeholder.ts)
// into the sandbox's env under the binding's alias, e.g.
//
//   OPENAI_API_KEY=pt_secret_9K3…
//
// so an unmodified client reads it, builds its own request around it, and the
// egress proxy swaps it for the credential in the headers the secret names
// (host-agent egresssecrets.go, substituteGuestRequest). The value never enters
// the sandbox; the placeholder is a capability only on that sandbox's egress.
//
// ── Why the placeholder is written INTO sandboxes.env_vars ───────────────────
// The env reaches a guest by more than ten paths — create, start, resume, move,
// the cell recreate, the reconciler's replays, every exec's `env` argv, the
// by-reference payloads hosts fetch — and every one of them already reads
// `env_vars`. Writing the key there, in the same transaction as the binding row,
// makes "every path delivers it" true by construction instead of by a list of
// call sites that has to be kept complete. The cost is ownership, and it is
// paid explicitly here:
//
//   - bind ADDS the key and refuses one the tenant already set (env_name_conflict);
//   - unbind and secret delete REMOVE it, and only while it still holds that
//     binding's placeholder, recording it in metadata.envUnset so new commands
//     on a running sandbox stop seeing it (sandboxEnvExec.ts);
//   - PATCH /:id/env refuses to set or remove a key a live binding owns
//     (placeholderEnvOwnedKeys);
//   - a fork or clone copies env_vars without placeholder values
//     (withoutPlaceholderEnv): bindings are per sandbox and do not carry over, so
//     a copied placeholder would be a dead token in the child's env.
//
// ── What a running process sees ──────────────────────────────────────────────
// The same as PATCH /:id/env: a process reads its env once, at exec. Attaching
// to a running sandbox reaches new commands; attaching at create reaches
// everything, boot services included. A process restored from a parent's memory
// in a fork still holds the parent's placeholder, which resolves nowhere in the
// child (the host keys the table by (sandbox, placeholder)).

import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { sandboxes } from '../db/schema';
import { orgSecrets, sandboxSecretBindings } from './schema';
import { nextEnvUnset } from '../sandboxEnvExec';
import { isPlaceholder, mint } from './placeholder';

/** An env var name: what a POSIX shell can export. Stricter than ALIAS_RE,
 *  which also admits '-'. */
export const PLACEHOLDER_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The headers a placeholder-mode secret may be swapped into when its creator
 *  names none: Authorization covers Bearer, token and Basic (OpenAI, GitHub,
 *  Stripe, git over HTTPS); x-api-key covers Anthropic and most others. */
export const PLACEHOLDER_MODE_DEFAULT_HEADERS: readonly string[] = ['authorization', 'x-api-key'];

/**
 * Names a binding may not take. The TLS trust variables are the platform's
 * (a sandbox with a secret must trust the egress CA through them); the rest are
 * the ones whose replacement breaks the shell or the dynamic loader before any
 * request is made.
 */
const RESERVED_ENV = new Set([
  'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE',
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD', 'TERM', 'LANG', 'HOSTNAME', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
]);
const RESERVED_ENV_PREFIXES = ['PT_', 'LD_'];

/** Why `name` cannot be a placeholder-mode binding's env name, or null. */
export function placeholderEnvNameRefusal(name: string): string | null {
  if (!PLACEHOLDER_ENV_RE.test(name)) {
    return `${JSON.stringify(name.slice(0, 64))} is not an environment variable name: letters, digits and '_' only, ` +
      'starting with a letter or underscore, at most 64 characters';
  }
  if (RESERVED_ENV.has(name) || RESERVED_ENV_PREFIXES.some((p) => name.startsWith(p))) {
    return `${name} is reserved: the platform or the guest's own runtime depends on it`;
  }
  return null;
}

/** The env name a placeholder-mode binding gets when the caller names none:
 *  the secret's name in upper snake case (`openai-key` → `OPENAI_KEY`). Every
 *  secret name (^[a-z][a-z0-9_-]{0,63}$) maps to a valid one. */
export function defaultPlaceholderEnvName(secretName: string): string {
  return secretName.toUpperCase().replace(/-/g, '_');
}

/**
 * Why a value cannot be stored for a placeholder-mode secret, or null.
 *
 * In this mode the CLIENT writes the scheme (`Authorization: Bearer $KEY`), so
 * the stored value is the bare credential. A value that already starts with one
 * would go out as `Bearer Bearer sk-…` and be rejected by the origin with
 * nothing on our side to say why. Refused at store time, never per request.
 */
export function placeholderValueRefusal(value: string): string | null {
  return /^(bearer|basic|token|bot)\s/i.test(value)
    ? 'in placeholder mode the client writes the scheme (for example "Bearer "), so store the bare credential without it'
    : null;
}

/** The env keys live placeholder-mode bindings own on a sandbox. */
export function placeholderEnvOwnedKeys(
  bindings: readonly { envName: string; placeholder: string; mode?: string | null }[],
): Set<string> {
  return new Set(bindings.filter((b) => b.mode === 'placeholder').map((b) => b.envName));
}

/** env_vars for a fork or clone: every placeholder value dropped. */
export function withoutPlaceholderEnv(env: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!isPlaceholder(v)) out[k] = v;
  }
  return out;
}

/**
 * Make one sandbox's placeholder env exactly what its live placeholder-mode
 * bindings say, inside the caller's transaction, and report the first key that
 * cannot be set.
 *
 * IDEMPOTENT and derived from the rows, the same discipline network.ts applies
 * to transform rules: every mutation (bind, unbind, set-replace, its rollback,
 * detach, secret delete) calls this once at the end instead of describing its
 * own diff, so no path can leave a stale placeholder behind or forget to add
 * one. Specifically:
 *
 *   - a key holding a placeholder that is NOT a live placeholder-mode binding's
 *     for that key is removed (revoked, deleted, or left by an old row), and
 *     recorded in metadata.envUnset so new commands on a running sandbox stop
 *     seeing it;
 *   - every live placeholder-mode binding's key is set to its placeholder;
 *   - a key the tenant set to an ordinary value is never overwritten: that is
 *     `conflict`, nothing is written, and the caller answers env_name_conflict
 *     and rolls back.
 *
 * Reads the sandbox row FOR UPDATE, so it serializes with PATCH /:id/env (the
 * same row lock) and with concurrent binds.
 */
export async function syncPlaceholderEnv(tx: any, sandboxId: string): Promise<{ conflict: string | null }> {
  await revokeOrphanFallbacks(tx, sandboxId);
  const live = await livePlaceholderBindings(tx, sandboxId);
  const want = new Map(live.map((b) => [b.envName, b.placeholder]));
  const [row] = await tx.select({ envVars: sandboxes.envVars, metadata: sandboxes.metadata })
    .from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1).for('update');
  if (!row) return { conflict: null };
  const env: Record<string, string> = { ...((row.envVars ?? {}) as Record<string, string>) };
  const patch: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(env)) {
    if (isPlaceholder(v) && want.get(k) !== v) { delete env[k]; patch[k] = null; }
  }
  for (const [k, ph] of want) {
    if (env[k] === ph) continue;
    if (Object.hasOwn(env, k)) return { conflict: k };   // a tenant value: never overwritten
    env[k] = ph;
    patch[k] = ph;
  }
  if (Object.keys(patch).length === 0) return { conflict: null };
  const unset = nextEnvUnset(row.metadata, patch);
  // Only metadata.envUnset changes. Rewritten from the row read above, which is
  // safe because that read holds the row lock until this transaction commits:
  // no other writer can change metadata in between.
  const { envUnset: _old, ...rest } = (row.metadata ?? {}) as Record<string, unknown>;
  await tx.update(sandboxes).set({
    envVars: env,
    metadata: unset.length ? { ...rest, envUnset: unset } : rest,
  }).where(eq(sandboxes.id, sandboxId));
  return { conflict: null };
}

/**
 * A first key's secret was deleted: in each sandbox that has fallbacks for it,
 * the next one takes its place, under the same alias AND the same placeholder,
 * so a process already holding that placeholder keeps working. Call after the
 * revoke and before syncPlaceholderEnv, which would revoke the fallbacks.
 */
export async function promoteFallbacks(tx: any, secretId: string, sandboxIds: readonly string[]): Promise<void> {
  if (!sandboxIds.length) return;
  const rows: Array<typeof sandboxSecretBindings.$inferSelect> = await tx.select().from(sandboxSecretBindings)
    .where(and(inArray(sandboxSecretBindings.sandboxId, [...sandboxIds]), isNull(sandboxSecretBindings.revokedAt)));
  const firsts = new Set(rows.filter((r) => !r.fallbackFor).map((r) => `${r.sandboxId} ${r.envName}`));
  const next = new Map<string, typeof rows[number]>();
  for (const r of rows) {
    const key = `${r.sandboxId} ${r.fallbackFor}`;
    if (!r.fallbackFor || firsts.has(key)) continue;
    const best = next.get(key);
    if (!best || (r.fallbackRank ?? 0) < (best.fallbackRank ?? 0)) next.set(key, r);
  }
  for (const r of next.values()) {
    const [gone] = await tx.select({ id: sandboxSecretBindings.id, placeholder: sandboxSecretBindings.placeholder })
      .from(sandboxSecretBindings).where(and(
        eq(sandboxSecretBindings.sandboxId, r.sandboxId), eq(sandboxSecretBindings.secretId, secretId),
        eq(sandboxSecretBindings.envName, r.fallbackFor!),
      )).orderBy(desc(sandboxSecretBindings.revokedAt)).limit(1);
    if (!gone) continue;
    // Placeholders are unique across revoked rows too, so the old row gives its up first.
    await tx.update(sandboxSecretBindings).set({ placeholder: mint() }).where(eq(sandboxSecretBindings.id, gone.id));
    await tx.update(sandboxSecretBindings)
      .set({ placeholder: gone.placeholder, envName: r.fallbackFor!, fallbackFor: null, fallbackRank: null })
      .where(eq(sandboxSecretBindings.id, r.id));
  }
}

/** A fallback key goes with the binding it stands in for: without that one's
 *  placeholder nothing in the sandbox can use it. */
async function revokeOrphanFallbacks(tx: any, sandboxId: string): Promise<void> {
  const rows: Array<{ id: string; envName: string; fallbackFor: string | null }> = await tx.select({
    id: sandboxSecretBindings.id, envName: sandboxSecretBindings.envName, fallbackFor: sandboxSecretBindings.fallbackFor,
  }).from(sandboxSecretBindings)
    .where(and(eq(sandboxSecretBindings.sandboxId, sandboxId), isNull(sandboxSecretBindings.revokedAt)));
  const first = new Set(rows.filter((r) => !r.fallbackFor).map((r) => r.envName));
  const orphans = rows.filter((r) => r.fallbackFor && !first.has(r.fallbackFor)).map((r) => r.id);
  if (orphans.length) {
    await tx.update(sandboxSecretBindings).set({ revokedAt: new Date() }).where(inArray(sandboxSecretBindings.id, orphans));
  }
}

/**
 * One sandbox's live placeholder-mode bindings: the env name each owns and the
 * placeholder it holds. Two plain selects rather than a join, the same shape
 * network.ts reads binding rows with: the secrets read is keyed on a small id
 * set, and a sandbox with no binding pays one query. A fallback key is left out:
 * it has no env var (keyFailover.ts).
 */
export async function livePlaceholderBindings(
  dbOrTx: any, sandboxId: string,
): Promise<Array<{ envName: string; placeholder: string }>> {
  const rows: Array<{ envName: string; placeholder: string; secretId: string; fallbackFor: string | null }> = await dbOrTx.select({
    envName: sandboxSecretBindings.envName, placeholder: sandboxSecretBindings.placeholder,
    secretId: sandboxSecretBindings.secretId, fallbackFor: sandboxSecretBindings.fallbackFor,
  }).from(sandboxSecretBindings)
    .where(and(eq(sandboxSecretBindings.sandboxId, sandboxId), isNull(sandboxSecretBindings.revokedAt)));
  const bindings = rows.filter((b) => !b.fallbackFor);
  if (bindings.length === 0) return [];
  const ids = [...new Set(bindings.map((b) => b.secretId))];
  const modes: Array<{ id: string; mode: string | null }> = await dbOrTx.select({ id: orgSecrets.id, mode: orgSecrets.mode })
    .from(orgSecrets).where(inArray(orgSecrets.id, ids));
  const placeholderIds = new Set(modes.filter((m) => m.mode === 'placeholder').map((m) => m.id));
  return bindings.filter((b) => placeholderIds.has(b.secretId)).map(({ envName, placeholder }) => ({ envName, placeholder }));
}

/** The 409 every bind surface answers when syncPlaceholderEnv reports a conflict. */
export function placeholderEnvConflictMessage(key: string): string {
  return `this sandbox's env already sets ${key}; a placeholder-mode secret is delivered as that variable — `
    + 'pick another alias, or remove the variable first (PATCH /v1/sandboxes/:id/env)';
}
