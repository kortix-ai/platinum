// Org Secrets — schema (design v2 §0, superseding v1 §9).
//
// Product model: an org-scoped encrypted credential that is NEVER handed to the
// guest. The sandbox only ever holds an opaque `pt_secret_…` placeholder; the
// host egress proxy substitutes the real value into an allowlisted request
// header on its way out, for an allowlisted destination host only.
//
// v2 ships ONLY the strongest delivery mode, so two v1 columns are deliberately
// absent:
//   * NO `deliver` column. `transform-only` is the only mode — the placeholder
//     never reaches guest env / /etc/pt-env, so there is no snapshot, CAS-chunk
//     or clone inheritance surface at all.
//   * NO `inject {headers, body, query}` object. Header names only, as an
//     explicit `headers text[]`-shaped jsonb list. No body, no query
//     substitution (v1's write-then-read-unarmed finding).
// And two more that v1 already ruled out and v2 keeps out:
//   * NO `value_len`, NO truncated `value_hash`. Both are offline brute-force
//     oracles for low-entropy secrets and no code path needs them.
//
// ISOLATED module, same shape as apps/schema.ts: three tables, re-exported from
// db/schema.ts so drizzle-kit + migrate.ts see them. Drop the tables + this dir
// + the re-export line and the feature is gone with no residue in the core path.
//
// TWO COLUMNS THIS FILE DELIBERATELY DOES NOT ADD — they belong to tables owned
// by db/schema.ts and are added by a later change, not here:
//   * `sandboxes.secrets_epoch  bigint NOT NULL DEFAULT 0` — the per-sandbox
//     binding-set counter, bumped in the SAME transaction as any
//     bind/unbind/rotate/delete/suspend. Never derived, never reset.
//   * `hosts.sealing_pubkey / sealing_kid / sealing_state / sealing_trusted_at /
//     sealing_seq` — the host's X25519 sealed-delivery identity. Dedicated
//     columns, NEVER `hosts.metadata` (host-written jsonb, clobberable by a
//     malformed heartbeat).
//
// Migration: authored by `drizzle-kit generate` only — never the hand-written
// apps/api/migrations/ dir, never db:push.

import { pgTable, text, integer, jsonb, timestamp, uniqueIndex, index, primaryKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization } from '../auth/schema';
import type { SecretEnvelopeV2, SecretMode, SecretOnEcho } from './crypto';

// Secret name: an org-unique, lowercase, DNS-ish label. Anchored + length-
// capped here so the API layer and the tests share one definition. Leading
// letter keeps it usable as an identifier everywhere it is echoed.
export const SECRET_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

// What to do when the credential's bytes appear in a response body/header on
// the way back to the guest. `block` is the default: `redact` leaks len(value)
// through the byte-count delta. Defined in crypto.ts because it is bound into
// the AAD — one definition, so the column and the AAD can never drift.
export type { SecretMode, SecretOnEcho } from './crypto';

// ---------------------------------------------------------------------------
// org_secrets — the credential's identity + its ROUTING DECISION.
//
// `allow` and `headers` are not metadata: together they decide *where the
// plaintext goes*. They are therefore bound into the AEAD's AAD (crypto.ts), so
// editing either is a gen bump + rewrap, exactly like a rotation. A
// DB-write-only attacker who appends a host to `allow` gets an envelope that no
// longer opens, instead of a free exfiltration destination.
// ---------------------------------------------------------------------------
export const orgSecrets = pgTable('org_secrets', {
  id: text('id').primaryKey(),                       // sec_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // Unique per org among live rows — see nameUniq. Validated against
  // SECRET_NAME_RE at the API. Deliberately NOT bound into the AAD: it is
  // mutable by design and a rename must not brick decryption.
  name: text('name').notNull(),
  description: text('description'),
  // Monotonic per-secret version counter. The live version is
  // (id, current_gen) in org_secret_versions. Rotation and any allow/headers
  // edit bump it; it is never decremented and never reused.
  currentGen: integer('current_gen').notNull().default(1),
  // EXACT hostnames only — no `*.` wildcards, ever (v2 §0: every wildcard form
  // that passed v1 validation handed the attacker a destination he legitimately
  // owns). Stored already normalized: lowercased, trailing dot stripped, so the
  // stored bytes are the bytes the matcher compares and the bytes in the AAD.
  allow: jsonb('allow').$type<string[]>().notNull().default([]),
  // Explicit request-header names the proxy may `Set` the value into. Replaces
  // v1's `inject {headers, body, query}` object: no body substitution, no query
  // substitution. Stored lowercased (HTTP header names are case-insensitive).
  headers: jsonb('headers').$type<string[]>().notNull().default([]),
  onEcho: text('on_echo').$type<SecretOnEcho>().notNull().default('block'),
  // 'header' (the proxy writes the value into a header) or 'placeholder' (the
  // sandbox env holds pt_secret_… and the proxy swaps it where the client put
  // it). Immutable after create: it decides what the stored value means — a
  // full header value with its scheme, or the bare credential — and it is bound
  // into the value's AAD (crypto.ts, field 11).
  mode: text('mode').$type<SecretMode>().notNull().default('header'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),
  // Advisory only (dashboard "last seen"). Written from the lease path, never
  // from anything guest-triggerable at request rate.
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  // Soft delete. The delete path also revokes every binding and bumps each
  // affected sandbox's secrets_epoch in the SAME transaction.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  // Name is unique per org among live secrets — a name is reusable once the
  // secret holding it is deleted. Mirrors sandboxes' org-name uniq.
  nameUniq: uniqueIndex('org_secrets_org_name_uniq').on(t.orgId, t.name).where(sql`${t.deletedAt} is null`),
  orgIdx: index('org_secrets_org_idx').on(t.orgId).where(sql`${t.deletedAt} is null`),
}));

// ---------------------------------------------------------------------------
// org_secret_versions — IMMUTABLE. One row per (secret, gen).
//
// The only legal writes are INSERT (rotation / allow-edit) and the two
// bookkeeping updates: `retired_at`, and a key-rotation rewrap of `value_enc`
// under an optimistic fence (`WHERE secret_id=$1 AND gen=$2 AND
// value_enc->>'c' = $oldC`) so a concurrent write is never clobbered.
//
// value_enc is a v2 envelope: {v:2, kid, n, c}. AES-256-GCM under the keyring
// key named by `kid`, with an AAD that binds org/secret/gen AND the routing
// decision (allow, headers, on_echo). See crypto.ts.
// ---------------------------------------------------------------------------
export const orgSecretVersions = pgTable('org_secret_versions', {
  // CASCADE, not RESTRICT: a version has no meaning without its secret, so a
  // hard delete of the parent must take them with it. The thing that must not
  // be orphaned is a BINDING, and that is what carries RESTRICT below.
  secretId: text('secret_id').notNull().references(() => orgSecrets.id, { onDelete: 'cascade' }),
  gen: integer('gen').notNull(),
  valueEnc: jsonb('value_enc').$type<SecretEnvelopeV2>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),
  // Set when a newer gen supersedes this one. Retained (not deleted) so an
  // in-flight lease issued against the old gen can still be explained in audit.
  retiredAt: timestamp('retired_at', { withTimezone: true }),
}, (t) => ({
  pk: primaryKey({ name: 'org_secret_versions_pkey', columns: [t.secretId, t.gen] }),
}));

// ---------------------------------------------------------------------------
// sandbox_secret_bindings — "this sandbox may spend this secret".
//
// The binding, not the secret, is what a lease is issued against. `placeholder`
// is the only token that ever crosses into anything the guest can observe (and
// under transform-only it does not even do that — it lives in the CP-authored
// request transform), so it is globally unique and opaque.
// ---------------------------------------------------------------------------
export const sandboxSecretBindings = pgTable('sandbox_secret_bindings', {
  id: text('id').primaryKey(),                       // sb_<ulid>
  // No drizzle .references() to sandboxes on purpose: db/schema.ts re-exports
  // THIS file, so importing sandboxes here would close an import cycle between
  // the two schema modules. Same call apps/schema.ts makes for
  // app_deployments.sandbox_id. Integrity is carried by the revoke-on-delete
  // path + the org-identity assertion in the lease authz chain
  // (binding.org_id = secret.org_id = sandbox.org_id).
  sandboxId: text('sandbox_id').notNull(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // ON DELETE RESTRICT: a hard delete of a secret must never orphan a binding a
  // host might still be holding a lease for. Secrets are soft-deleted in
  // practice; this is the structural backstop for the path that isn't.
  secretId: text('secret_id').notNull().references(() => orgSecrets.id, { onDelete: 'restrict' }),
  // The stable per-sandbox key for this binding, and the `:env` path segment of
  // DELETE /v1/sandboxes/:id/secrets/:env. Under transform-only it is an
  // IDENTITY key only — nothing is ever exported into the guest's environment
  // under this (or any) name.
  envName: text('env_name').notNull(),
  // pt_secret_ + 26 Crockford-base32 = exactly 36 bytes, 130 bits. Globally
  // unique, matched byte-exact and case-sensitive with no normalization; the
  // fixed length makes it self-delimiting. See placeholder.ts.
  placeholder: text('placeholder').notNull().unique('sandbox_secret_bindings_placeholder_key'),
  // WHICH of the secret's `headers[]` this binding claims, or NULL for "the
  // first one still free on each host" — which is what every binding written
  // before this column existed did, and what the derive still does when the
  // column is NULL. So NULL is not "unset pending a backfill", it is a real and
  // permanent choice, and no migration has to invent a value for old rows.
  //
  // An override exists because `headers` is a PERMISSION list, and two bindings
  // of DIFFERENT secrets onto the same host must be able to say which of them
  // gets `authorization` and which gets `x-api-key`. Left to first-free, that is
  // decided by binding-id order (i.e. by which one was created first), which is
  // not something a declarative set-replace can express at all: PUT
  // /v1/sandboxes/:id/secrets sends a SET, and the set has to mean the same
  // thing whichever order it is written in.
  //
  // Validated against the secret's `headers[]` at the API (a header the secret
  // does not permit is a 400), so the column can never name a destination the
  // AAD did not authorize.
  headerName: text('header_name'),
  // A further key for another binding: that binding's env_name, and this key's
  // place in the order (1 = first fallback). NULL on every other binding. The
  // row is never in the sandbox's env; the host uses its value for the first
  // binding's placeholder when the keys before it are exhausted (keyFailover.ts).
  fallbackFor: text('fallback_for'),
  fallbackRank: integer('fallback_rank'),
  // Set when this sandbox's request found the key's account out of credit or
  // over a spend limit: until then the host passes it over.
  exhaustedUntil: timestamp('exhausted_until', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  // Revoke is a soft delete: the row is retained so audit can explain a lease
  // that was live at revoke time. Revoking bumps the sandbox's secrets_epoch in
  // the same transaction; the host zeroizes on the next lease/heartbeat.
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (t) => ({
  // One live binding per (sandbox, env_name). A name is reusable after revoke.
  envUniq: uniqueIndex('sandbox_secret_bindings_sandbox_env_uniq')
    .on(t.sandboxId, t.envName).where(sql`${t.revokedAt} is null`),
  // "is this secret still in use?" — the gate on hard delete + the rotation fan-out.
  secretIdx: index('sandbox_secret_bindings_secret_idx')
    .on(t.secretId).where(sql`${t.revokedAt} is null`),
  // The lease hot path: every live binding for a batch of sandbox ids.
  sandboxIdx: index('sandbox_secret_bindings_sandbox_idx')
    .on(t.sandboxId).where(sql`${t.revokedAt} is null`),
}));
