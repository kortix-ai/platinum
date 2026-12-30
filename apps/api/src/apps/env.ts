// An app's environment: how it is stored, edited and shown.
//
// A secret value is encrypted at rest and write-only: no response ever carries
// it, so a client editing the map cannot send it back. An edit therefore has to
// say what happens to what it does not mention: a stored SECRET that is absent
// is kept, a plain value that is absent is removed, and `null` removes either.
// The whole map used to be replaced, so saving one plain variable from the
// dashboard silently deleted every secret the app had.

import { z } from 'zod';
import { canonicalJson } from '../idempotency';
import { type EncryptedSecret, decrypt, encrypt } from '../secrets';
import type { AppEnvValue, AppSource, appDeployments } from './schema';

type EnvMap = Record<string, AppEnvValue>;
/** build_env rows written before values could be secret hold plain strings. */
type StoredEnv = Record<string, AppEnvValue | string> | null | undefined;

/** POSIX names only: the guest sources /etc/pt-env and a build exports them in a shell. */
export const EnvKeyZ = z.string().max(256).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'letters, digits and _ only, not starting with a digit');
const EnvValueZ = z.object({ value: z.string().max(64 * 1024).refine((v) => !v.includes('\0'), 'must not contain NUL'), secret: z.boolean().optional() });

/** A record parser drops a key named __proto__ without a word, so it is refused before one runs. */
const NamedZ = z.unknown().superRefine((env, ctx) => {
  if (env && typeof env === 'object' && Object.hasOwn(env, '__proto__')) ctx.addIssue({ code: 'custom', path: ['__proto__'], message: '__proto__ cannot be a variable name' });
});

/** {KEY: {value, secret?}}: a new app's environment. */
export const EnvInZ = NamedZ.pipe(z.record(EnvKeyZ, EnvValueZ));
/** An edit: a value as above, `{keep: true}` (leave it as stored) or null (remove it). */
export const EnvEditZ = NamedZ.pipe(z.record(z.string().min(1).max(256), z.union([z.object({ keep: z.literal(true) }).strict(), EnvValueZ, z.null()]))
  .superRefine((env, ctx) => {
    for (const [k, v] of Object.entries(env)) {
      // A name stored before names were checked can still be kept or removed.
      if (v === null || 'keep' in v) continue;
      const bad = EnvKeyZ.safeParse(k);
      if (!bad.success) ctx.addIssue({ code: 'custom', path: [k], message: bad.error.issues[0]!.message });
    }
  }));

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

/** For a response: a secret's value is never echoed, and no value to a caller that sees only the names (`values` false). */
export function maskEnv(env: StoredEnv, values = true): Record<string, { secret: boolean; value?: string }> {
  return Object.fromEntries(Object.entries(normalized(env)).map(([k, v]) =>
    [k, 'secret' in v ? { secret: true } : { secret: false, ...(values ? { value: v.value } : {}) }]));
}

/** The plain KEY=VALUE map a VM or a build gets. */
export function decryptEnv(env: StoredEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(normalized(env)).map(([k, v]) =>
    [k, 'secret' in v ? decrypt(v.secret) : v.value]));
}

/**
 * Whether two stored secrets are one value. Sealed twice, one value is two texts, so the texts only tell that they are
 * the same, never that they are not. Neither the values nor anything made from them leaves this function. A text that
 * cannot be opened is only like itself: what it held is not known.
 */
export function sameSealed(a: EncryptedSecret, b: EncryptedSecret): boolean {
  if (canonicalJson(a) === canonicalJson(b)) return true;
  try { return decrypt(a) === decrypt(b); } catch { return false; }
}
const isObject = (v: unknown): v is object => typeof v === 'object' && v !== null && !Array.isArray(v);
const isSecret = (v: unknown): v is { secret: EncryptedSecret } => isObject(v) && 'secret' in v;
/**
 * Whether two stored maps give an app the same variables, secret or not in the same way. Never throws: what a broken row
 * has where a variable belongs is only like itself.
 */
export function sameEnv(a: StoredEnv, b: StoredEnv): boolean {
  const x = a ?? {}, y = b ?? {};
  if (!isObject(x) || !isObject(y)) return canonicalJson(x) === canonicalJson(y);
  return Object.keys(x).length === Object.keys(y).length && Object.entries(x).every(([k, v]) => {
    if (!Object.hasOwn(y, k)) return false;
    const w = y[k]!;
    return isSecret(v) && isSecret(w) ? sameSealed(v.secret, w.secret) : canonicalJson(v) === canonicalJson(w);
  });
}
/** Whether two sources are the same, with the same token. An image is the same with another login: that only fetches it. */
export function sameSource(a: AppSource, b: AppSource): boolean {
  if (a.kind === 'image' && b.kind === 'image') return a.image === b.image;
  if (a.kind !== 'git' || b.kind !== 'git' || !a.token_enc || !b.token_enc) return canonicalJson(a) === canonicalJson(b);
  const { token_enc: x, ...restA } = a, { token_enc: y, ...restB } = b;
  return canonicalJson(restA) === canonicalJson(restB) && sameSealed(x, y);
}

/** The names of the variables marked secret. */
export const secretNames = (env: StoredEnv): string[] =>
  Object.entries(normalized(env)).flatMap(([k, v]) => ('secret' in v ? [k] : []));

/**
 * The secret values of `envs`, for redact.ts. Throws when one cannot be
 * decrypted: what may print it must then not be shown, as it could not be found.
 */
export const secretsOf = (...envs: StoredEnv[]): string[] =>
  envs.flatMap((env) => Object.values(normalized(env))).flatMap((v) => 'secret' in v ? [decrypt(v.secret)] : []);

/** The token or password stored with a source, the same way. A connection's is not here: a build is given that when it starts. */
export const sourceSecrets = (source: AppSource | null | undefined): string[] =>
  (source?.kind === 'git' || source?.kind === 'image') && source.token_enc ? [decrypt(source.token_enc)] : [];

/** Every secret a release was given, for redact.ts, or null when one cannot be decrypted. Not a connection's token (see above). */
export function releaseSecrets(d: Pick<typeof appDeployments.$inferSelect, 'buildEnv' | 'envSnapshot' | 'source'>): string[] | null {
  try { return [...secretsOf(d.buildEnv, d.envSnapshot), ...sourceSecrets(d.source)]; } catch { return null; }
}
