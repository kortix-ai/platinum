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
import { redact } from './redact';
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
  for (const [k, v] of Object.entries(was)) if ('secret' in v && !Object.hasOwn(edit, k)) out[k] = v;
  for (const [k, v] of Object.entries(edit)) {
    if (v === null) continue;
    if ('keep' in v) {
      if (!Object.hasOwn(was, k)) throw new UnknownEnvKey(k);
      out[k] = was[k]!;
    } else {
      out[k] = seal(v);
    }
  }
  return out;
}

/**
 * The stored map with only the keys `edit` names changed (env_mode 'merge'):
 * every other key stays, plain or secret. For a client that sets one variable
 * without first reading the rest, which a replace would delete. A key that keeps
 * its value keeps its stored form too, a plain string of an old build_env
 * included, so an edit that changes nothing compares equal and queues no release.
 */
export function patchEnv<V extends AppEnvValue | string>(stored: Record<string, V> | null | undefined, edit: z.infer<typeof EnvEditZ>): Record<string, V | AppEnvValue> {
  const out: Record<string, V | AppEnvValue> = { ...stored };
  for (const [k, v] of Object.entries(edit)) {
    if (v === null) delete out[k];
    else if ('keep' in v) { if (!Object.hasOwn(out, k)) throw new UnknownEnvKey(k); }
    else if (v.secret || !Object.hasOwn(out, k) || out[k] !== v.value) out[k] = seal(v);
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

/** A git source's inline token, as an environment secretsOf can be given. */
export const sourceSecret = (source: AppSource | null | undefined): StoredEnv =>
  source?.kind === 'git' && source.token_enc ? { GIT_TOKEN: { secret: source.token_enc } } : null;

/** The secret values of `envs`. One that no longer decrypts (a rotated-away key) is left out: a log must stay readable. */
export function secretsOf(...envs: StoredEnv[]): Set<string> {
  const out = new Set<string>();
  for (const env of envs) {
    for (const v of Object.values(normalized(env))) {
      if ('secret' in v) { try { out.add(decrypt(v.secret)); } catch { /* left out */ } }
    }
  }
  return out;
}

/** `text` without the secret values of `envs` or a URL's credentials (redact.ts). */
export const redactSecrets = (text: string, ...envs: StoredEnv[]): string => redact(text, secretsOf(...envs));
