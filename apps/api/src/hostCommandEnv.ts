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

type EnvReader = (ids: string[]) => Promise<Map<string, Record<string, string>>>;

async function readSandboxEnv(ids: string[]): Promise<Map<string, Record<string, string>>> {
  // One bound parameter per id: drizzle binds a JS array as ONE parameter
  // (see attachArchiveRefs for the 22P02 that cost a dev host 24 minutes).
  const rows = await db.execute(sql`
    SELECT id, env_vars FROM sandboxes WHERE id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`) as any[];
  return new Map(rows.map((r) => [r.id as string, (r.env_vars ?? {}) as Record<string, string>]));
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
  const byRef = rows.filter((r) => r?.payload && typeof r.payload === 'object' && r.payload[ENV_BY_REF_KEY] && r.sandbox_id);
  if (byRef.length === 0) return rows;
  let env: Map<string, Record<string, string>>;
  try {
    env = await read([...new Set(byRef.map((r) => r.sandbox_id as string))]);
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
