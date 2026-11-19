// A start command's env, by reference.
//
// sandbox.start carries the sandbox's own env (#1214): a resume that has to
// cold-boot writes it into the guest. One tenant's env is 117-204 KB of
// incompressible values (prod 2026-11-03: raw/stored 1.0-1.1, 66-110 keys), and
// every one of its starts wrote it into host_commands again: the start's
// `enqueue` phase was 121 ms p50 against 20-29 ms for every other tenant, all of
// it inside the time the status page counts as resume. Reading the same bytes
// back costs one round trip (17-18 ms warm, 1 KB or 166 KB alike). The write
// is what is slow.
//
// So a big env is not copied into the command. The command says where it is,
// and the poll that hands the command to its host reads it from the sandbox
// row, in the same regional database the command lives in (db/ownership.ts:
// hosts, commands and sandboxes are all regional). The host receives exactly
// the payload it did before, with no agent change.
//
// The env it gets is the sandbox's env at delivery, not at enqueue. The only
// difference is a PATCH /env that lands in between, and then the newer env is
// the right one.
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { cfgNumber, K } from './config';

/** Payload key a start command carries instead of `envVars` when the env is read at delivery. */
export const ENV_BY_REF_KEY = 'envVarsFromSandbox';

/** The env part of a sandbox.start payload: the env itself, or a reference when it is big. */
export function startEnvPayload(env: Record<string, string> | null | undefined): Record<string, unknown> {
  return envPayload(env, cfgNumber(K.START_ENV_BY_REF_MIN_BYTES));
}

/** A reference needs no env at all, so a /start asks the row for it only when it may be copied. */
export function startEnvRefMinBytes(): number {
  const min = cfgNumber(K.START_ENV_BY_REF_MIN_BYTES);
  return min > 0 ? min : 2 ** 31 - 1; // 0 turns the reference off: every env is read and copied
}

/**
 * The env part of a sandbox.start payload from a row read by sandboxes.ts's
 * sandboxStartRowById, which leaves out an env stored at or over
 * startEnvRefMinBytes. `envByRef` says it did: that is a reference, not an empty
 * env. A stored size can be under the raw size (compression), so what the row
 * did carry is still judged by startEnvPayload.
 */
export function startEnvPayloadOfRow(row: { envVars: Record<string, string> | null; envByRef: boolean }): Record<string, unknown> {
  return row.envByRef ? { [ENV_BY_REF_KEY]: 1 } : startEnvPayload(row.envVars);
}

/**
 * The env part of a sandbox.create / restore_clone payload. The spawn
 * transaction inserts the sandbox row with this same env before it enqueues
 * the command, and both commit together, so the poll that delivers the command
 * reads exactly what the create stored. Prod 2026-11-03: the same tenant's
 * creates wrote 117-204 KB of env into the command, and the spawn's `writes`
 * phase (that INSERT) was 168-223 ms p50 against 1-15 ms for everyone else.
 * A restore that falls back to a cold boot keeps the reference
 * (restoreColdFallback.ts copies the shared fields as they are).
 */
export function createEnvPayload(env: Record<string, string> | null | undefined): Record<string, unknown> {
  return envPayload(env, cfgNumber(K.CREATE_ENV_BY_REF_MIN_BYTES));
}

function envPayload(env: Record<string, string> | null | undefined, min: number): Record<string, unknown> {
  const e = env ?? {};
  if (min > 0 && Buffer.byteLength(JSON.stringify(e)) >= min) return { [ENV_BY_REF_KEY]: 1 };
  return { envVars: e };
}

type EnvReader = (ids: string[], versions?: Map<string, number>) => Promise<Map<string, Record<string, string>>>;

// Reading the env back is not one round trip on prod. The poll reads it from
// PlanetScale over sockets the edge recycles every 2-4 minutes, and a new
// socket's TCP window carries ~14 KB in its first round trip: one tenant's
// 117-204 KB env took 4-5 round trips to come back. Prod 2026-11-08, from
// picked_at to the host's receipt of the command: that tenant's starts 90 ms
// p50 (n=64, a 2 KB start payload) and creates 59 ms (n=26), every other
// tenant 13-16 ms. The bytes repeat: its two big values
// (KORTIX_COMPILED_AGENT_CONFIG_GZ_0/_1, ~98 + 81 KB) have two distinct values
// each across 101 boxes.
//
// So a string value at or over hosts.env_value_hash_min_bytes comes back as
// its sha256, computed by the database. This process keeps the values it has
// seen by hash and fills them in; only a hash it has not seen fetches its value,
// once, and the value is checked against the hash. A value that no longer
// matches (a PATCH /env between the two reads) reads the whole env again, so
// a delivery never mixes two versions of one env. 0 turns this off.
const VALUE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const valueCache = new Map<string, string>(); // sha256 hex -> value; Map order is recency
let valueCacheBytes = 0;

function cacheGet(hash: string): string | undefined {
  const v = valueCache.get(hash);
  if (v !== undefined) { valueCache.delete(hash); valueCache.set(hash, v); }
  return v;
}

function cachePut(hash: string, value: string): void {
  if (valueCache.has(hash)) return;
  valueCache.set(hash, value);
  valueCacheBytes += value.length;
  for (const [k, v] of valueCache) {
    if (valueCacheBytes <= VALUE_CACHE_MAX_BYTES) break;
    valueCache.delete(k);
    valueCacheBytes -= v.length;
  }
}

// A sandbox's env at an env_version (the counter the sandboxes_env_derived trigger bumps on every env
// change): its small values and the hashes of its big ones, which valueCache holds. The claim returns
// each command's sandbox_env_version, so a start of a box this process has delivered before attaches
// its env with no query at all. Prod 2026-11-09 ([poll-timing], after #3098): one tenant's starts still
// spent 54 ms p50 (n=11) attaching the env, creates 35 ms, against a 23 ms claim; its boxes are started
// over and over. A version that moved (a PATCH /env) reads the env again.
type EnvEntry = { version: number; small: Record<string, unknown>; big: Record<string, string> };
const ENV_ENTRIES_MAX = 20_000;
const envByVersion = new Map<string, EnvEntry>(); // sandbox id -> entry; Map order is recency

function envPut(id: string, e: EnvEntry): void {
  envByVersion.delete(id);
  envByVersion.set(id, e);
  if (envByVersion.size > ENV_ENTRIES_MAX) envByVersion.delete(envByVersion.keys().next().value as string);
}

function envFromCache(id: string, version: number | undefined): Record<string, string> | undefined {
  if (version === undefined) return undefined;
  const e = envByVersion.get(id);
  if (!e || e.version !== version) return undefined;
  const env: Record<string, string> = { ...(e.small as Record<string, string>) };
  for (const [k, h] of Object.entries(e.big)) {
    const v = cacheGet(h);
    if (v === undefined) return undefined;   // the value fell out of valueCache: read again
    env[k] = v;
  }
  envPut(id, e);
  return env;
}

/** Test seam: forget every cached value. */
export function resetEnvValueCache(): void {
  valueCache.clear();
  valueCacheBytes = 0;
  envByVersion.clear();
}

const sha256 = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');
const idList = (ids: string[]) => sql.join(ids.map((i) => sql`${i}`), sql`, `);

async function readSandboxEnvWhole(ids: string[]): Promise<Map<string, Record<string, string>>> {
  // One bound parameter per id: drizzle binds a JS array as ONE parameter
  // (see attachArchiveRefs for the 22P02 that cost a dev host 24 minutes).
  const rows = await db.execute(sql`SELECT id, env_vars FROM sandboxes WHERE id IN (${idList(ids)})`) as any[];
  return new Map(rows.map((r) => [r.id as string, (r.env_vars ?? {}) as Record<string, string>]));
}

async function readSandboxEnv(ids: string[], versions: Map<string, number> = new Map()): Promise<Map<string, Record<string, string>>> {
  const min = cfgNumber(K.ENV_VALUE_HASH_MIN_BYTES);
  if (!(min > 0)) return readSandboxEnvWhole(ids);
  const out = new Map<string, Record<string, string>>();
  for (const id of ids) {
    const env = envFromCache(id, versions.get(id));
    if (env) out.set(id, env);
  }
  const rest = ids.filter((id) => !out.has(id));
  if (rest.length === 0) return out;
  // small: every value under the line, as stored (any JSON type). big: key -> sha256 of the string value.
  const rows = await db.execute(sql`
    SELECT s.id, s.env_version,
           COALESCE((SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(COALESCE(s.env_vars, '{}'::jsonb)) e
                      WHERE NOT (jsonb_typeof(e.value) = 'string' AND octet_length(e.value #>> '{}') >= ${min})), '{}'::jsonb) AS small,
           COALESCE((SELECT jsonb_object_agg(e.key, encode(sha256(convert_to(e.value #>> '{}', 'UTF8')), 'hex'))
                       FROM jsonb_each(COALESCE(s.env_vars, '{}'::jsonb)) e
                      WHERE jsonb_typeof(e.value) = 'string' AND octet_length(e.value #>> '{}') >= ${min}), '{}'::jsonb) AS big
      FROM sandboxes s WHERE s.id IN (${idList(rest)})`) as any[];
  const missIds = new Set<string>(), missKeys = new Set<string>();
  for (const r of rows) {
    for (const [k, h] of Object.entries((r.big ?? {}) as Record<string, string>)) {
      if (!valueCache.has(h)) { missIds.add(r.id); missKeys.add(k); }
    }
  }
  if (missIds.size > 0) {
    const fetched = await db.execute(sql`
      SELECT s.id, e.key, e.value #>> '{}' AS value
        FROM sandboxes s, jsonb_each(COALESCE(s.env_vars, '{}'::jsonb)) e
       WHERE s.id IN (${idList([...missIds])}) AND e.key IN (${idList([...missKeys])})
         AND jsonb_typeof(e.value) = 'string'`) as any[];
    for (const f of fetched) {
      const want = (rows.find((r) => r.id === f.id)?.big ?? {})[f.key];
      if (want && typeof f.value === 'string' && sha256(f.value) === want) cachePut(want, f.value);
    }
  }
  for (const r of rows) {
    const env: Record<string, string> = { ...((r.small ?? {}) as Record<string, string>) };
    for (const [k, h] of Object.entries((r.big ?? {}) as Record<string, string>)) {
      const v = cacheGet(h);
      if (v === undefined) return readSandboxEnvWhole(ids); // changed between the reads: one consistent read
      env[k] = v;
    }
    out.set(r.id, env);
    if (Number.isInteger(r.env_version)) {
      envPut(r.id, { version: r.env_version, small: (r.small ?? {}) as Record<string, unknown>, big: (r.big ?? {}) as Record<string, string> });
    }
  }
  return out;
}

/**
 * Put the sandbox's env into every claimed command that carries ENV_BY_REF_KEY.
 *
 * This must never deliver such a command WITHOUT its env: a resume that falls
 * back to a cold boot would come up with none of what the caller set. So when
 * the read fails, those commands are left out of this delivery. The claim has
 * already marked them in_progress, but the host never acks them, and the poll
 * hands an unacked command out again after 3 s (hostCommandClaim.ts). Every
 * other command in the claim is delivered as usual. A sandbox row that no
 * longer exists gets an empty env: there is nothing to restore it into.
 */
export async function attachEnvByRef(rows: any[], read: EnvReader = readSandboxEnv): Promise<any[]> {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  // The claim's sandbox_env_version (hostCommandClaim.ts): read here, never delivered.
  const versions = new Map<string, number>();
  for (const r of rows) {
    if (r && typeof r === 'object' && 'sandbox_env_version' in r) {
      if (r.sandbox_id && Number.isInteger(r.sandbox_env_version)) versions.set(r.sandbox_id, r.sandbox_env_version);
      delete r.sandbox_env_version;
    }
  }
  const byRef = rows.filter((r) => r?.payload && typeof r.payload === 'object' && r.payload[ENV_BY_REF_KEY] && r.sandbox_id);
  if (byRef.length === 0) return rows;
  let env: Map<string, Record<string, string>>;
  try {
    env = await read([...new Set(byRef.map((r) => r.sandbox_id as string))], versions);
  } catch (e: any) {
    console.warn(`[env-ref] reading ${byRef.length} sandbox env(s) failed, holding those commands for redelivery: ${e?.message ?? e}`);
    const held = new Set(byRef);
    return rows.filter((r) => !held.has(r));
  }
  for (const r of byRef) {
    const { [ENV_BY_REF_KEY]: _ref, ...rest } = r.payload;
    r.payload = { ...rest, envVars: env.get(r.sandbox_id) ?? {} };
  }
  return rows;
}
