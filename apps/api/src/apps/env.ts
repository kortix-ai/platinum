// An app's environment: how it is stored, edited and shown.
//
// A secret value is encrypted at rest and write-only: no response ever carries
// it, so a client editing the map cannot send it back. An edit therefore has to
// say what happens to what it does not mention: a stored SECRET that is absent
// is kept, a plain value that is absent is removed, and `null` removes either.
// The whole map used to be replaced, so saving one plain variable from the
// dashboard silently deleted every secret the app had.

import { z } from 'zod';
import { decrypt, encrypt } from '../secrets';
import type { AppEnvValue, AppSource } from './schema';

type EnvMap = Record<string, AppEnvValue>;
/** build_env rows written before values could be secret hold plain strings. */
type StoredEnv = Record<string, AppEnvValue | string> | null | undefined;

/** POSIX names only: the guest sources /etc/pt-env and a build exports them in a shell. */
const EnvKeyZ = z.string().max(256).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'letters, digits and _ only, not starting with a digit');
const EnvValueZ = z.object({ value: z.string().max(64 * 1024).refine((v) => !v.includes('\0'), 'must not contain NUL'), secret: z.boolean().optional() });

/** {KEY: {value, secret?}}: a new app's environment. */
export const EnvInZ = z.record(EnvKeyZ, EnvValueZ);
/** An edit: a value as above, `{keep: true}` (leave it as stored) or null (remove it). */
export const EnvEditZ = z.record(z.string().min(1).max(256), z.union([z.object({ keep: z.literal(true) }).strict(), EnvValueZ, z.null()]))
  .superRefine((env, ctx) => {
    for (const [k, v] of Object.entries(env)) {
      // A name stored before names were checked can still be kept or removed.
      if (v === null || 'keep' in v) continue;
      const bad = EnvKeyZ.safeParse(k);
      if (!bad.success) ctx.addIssue({ code: 'custom', path: [k], message: bad.error.issues[0]!.message });
    }
  });

const seal = (v: { value: string; secret?: boolean }): AppEnvValue =>
  v.secret ? { secret: encrypt(v.value) } : { value: v.value };

const normalized = (env: StoredEnv): EnvMap =>
  Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, typeof v === 'string' ? { value: v } : v]));

export function sealEnv(env: z.infer<typeof EnvInZ> | undefined): EnvMap {
  return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, seal(v)]));
}

export class UnknownEnvKey extends Error {
  constructor(public key: string) { super(`${key} has no stored value to keep`); }
}

/** The stored map after `edit` (module comment for what an unmentioned key means). */
export function editEnv(stored: StoredEnv, edit: z.infer<typeof EnvEditZ>): EnvMap {
  const was = normalized(stored);
  const out: EnvMap = {};
  for (const [k, v] of Object.entries(was)) if ('secret' in v && !(k in edit)) out[k] = v;
  for (const [k, v] of Object.entries(edit)) {
    if (v === null) continue;
    if ('keep' in v) {
      if (!was[k]) throw new UnknownEnvKey(k);
      out[k] = was[k];
    } else {
      out[k] = seal(v);
    }
  }
  return out;
}

/**
 * The stored map with only the keys `edit` names changed (env_mode 'merge'):
 * every other key stays, plain or secret. For a client that sets one variable
 * without first reading the rest, which a replace would delete.
 */
export function patchEnv(stored: StoredEnv, edit: z.infer<typeof EnvEditZ>): EnvMap {
  const was = normalized(stored);
  const out: EnvMap = { ...was };
  for (const [k, v] of Object.entries(edit)) {
    if (v === null) delete out[k];
    else if ('keep' in v) { if (!was[k]) throw new UnknownEnvKey(k); }
    else out[k] = seal(v);
  }
  return out;
}

/** For a response: a secret's value is never echoed. */
export function maskEnv(env: StoredEnv): Record<string, { secret: boolean; value?: string }> {
  return Object.fromEntries(Object.entries(normalized(env)).map(([k, v]) =>
    [k, 'secret' in v ? { secret: true } : { secret: false, value: v.value }]));
}

/** The plain KEY=VALUE map a VM or a build gets. */
export function decryptEnv(env: StoredEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(normalized(env)).map(([k, v]) =>
    [k, 'secret' in v ? decrypt(v.secret) : v.value]));
}

/** A git source's inline token, as an environment redactSecrets can be given. */
export const sourceSecret = (source: AppSource | null | undefined): StoredEnv =>
  source?.kind === 'git' && source.token_enc ? { GIT_TOKEN: { secret: source.token_enc } } : null;

/** A secret shorter than this is left in a log: cutting out every "true" or "1" would wreck it. */
export const REDACT_MIN = 6;
/** Any scheme: a database URL in an app's log carries its password as a clone URL does. */
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi;

/**
 * `text` with the secret values of `envs` and the user:password of any URL in
 * it replaced by [REDACTED]. For what a build or an app printed, before it is
 * kept or shown: a build that echoes its variables, or a clone URL carrying a
 * token, would otherwise hand the secret to anyone who can read the log. A
 * value that no longer decrypts (a rotated-away key) is skipped, never fatal:
 * a log must stay readable.
 */
export function redactSecrets(text: string, ...envs: StoredEnv[]): string {
  if (!text) return text;
  const secrets = new Set<string>();
  for (const env of envs) {
    for (const v of Object.values(normalized(env))) {
      if (!('secret' in v)) continue;
      let plain: string;
      try { plain = decrypt(v.secret); } catch { continue; }
      if (plain.length >= REDACT_MIN) secrets.add(plain);
    }
  }
  // Longest first: a secret that contains another is cut out whole.
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.replaceAll(s, '[REDACTED]');
  return out.replace(URL_CREDENTIALS, '$1[REDACTED]@');
}
