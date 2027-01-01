// The reservation reads each candidate host's metadata ONCE (scheduler.ts placementMetadata).
//
// PROD 2026-12-09: hosts.metadata is ~150 KB raw on a general host, 146 KB of it templatePresence, stored
// compressed out of line (TOAST). Postgres unpacks a stored value again for every expression that reads it, and
// the candidate WHERE plus the ranking read it ~25 times per host. 30 such reads at once over the EU general
// hosts: p50 158 ms; unpacked once per host: p50 25 ms. Every create of a burst paid it on its reservation.
//
// Real Postgres, the real statement (reserveHostStatements) of a memory-image restore (CPU-feature gate, runner
// kinds, snapshot and template locality, S3 required): the buffers it touches, which count every TOAST chunk it
// unpacks, over hosts whose metadata is shaped as prod's, less the same statement over the same hosts without the
// template presence filler (so the rest of the statement, e.g. the disk gate's read of sandboxes, cancels out).
// Then the reservation itself, so the rewrite still places by the rules.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';
import { reserveHostStatements } from './scheduler';

const pg = intPg(1);
const POOL = `mdonce-${process.pid}`;
const HOSTS = 4;
const SNAP = `stateful-mdonce-${process.pid}`;
const TPL = `org_mdonce__tpl-${process.pid}`;
const fleet: string[] = [];
const features = { '0x1.0.ecx': 0x7ffafbff, '0x1.0.edx': 0x0f8bfbff, '0x7.0.ebx': 0x219c07ab, '0x7.0.ecx': 0x0040069c, '0x7.0.edx': 0x00000010 };

/** Metadata shaped as a prod general host's: 1,300 template presence entries (incompressible names) + the rest. */
function metadataOf(i: number) {
  const templates = Array.from({ length: 1300 }, (_, k) => ({ name: `org_${randomBytes(12).toString('hex')}__t${k}`, hasRootfs: true, bytes: 1_000_000 + k }));
  if (i === 2) templates.push({ name: TPL, hasRootfs: true, bytes: 1 });
  return {
    s3Configured: true, runnerKinds: ['microvm'], cpu_used_pct: 10 + i, mem_used_pct: 20, vm_slice_mem_pct: 10, load1: 1, io_pressure_pct: 1, netPolicyV: 3,
    diskUsage: { fsAvailBytes: 3e12, fsTotalBytes: 4e12 },
    cpuFeatures: features,
    snapshotTemplates: i === 1 ? [{ name: SNAP }] : [],
    templatePresence: { templates },
  };
}

const request = () => ({
  cpu: 1, ramMb: 512, diskGb: 2, pool: POOL, poolFallback: 'none' as const,
  preferSnapshotName: SNAP, preferTemplateDir: TPL, memoryImageCpuFeatures: features, requireS3Configured: true,
});

beforeAll(async () => {
  if (!DB_READY) return;
  for (let i = 0; i < HOSTS; i++) {
    const id = await makeHost(pg, { state: 'ready', region: 'mdonce-dc' });
    fleet.push(id);
    await pg`UPDATE hosts SET pool = ${POOL}, cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 4000, proxy_reachable = true,
      last_heartbeat = now(), metadata = ${pg.json(metadataOf(i))} WHERE id = ${id}`;
  }
});

afterAll(async () => {
  if (DB_READY) await pg`DELETE FROM hosts WHERE id = ANY(${fleet})`;
  await pg.end();
});

describe('placement reads host metadata once per host', () => {
  dbTest('the stored metadata is out of line, as on prod', async () => {
    const [r] = await pg`SELECT min(pg_column_size(metadata))::int AS stored, min(octet_length(metadata::text))::int AS raw FROM hosts WHERE id = ANY(${fleet})`;
    expect(r.raw).toBeGreaterThan(100_000);
    expect(r.stored).toBeGreaterThan(30_000);
  });

  dbTest('the reservation unpacks each host\'s metadata twice (md and tpl_local), not once per read', async () => {
    // The reservation's pick reads every candidate's metadata; its apply touches one row by id.
    const [{ reservation: { pick: statement } }] = reserveHostStatements(request() as any);
    const q = new PgDialect().sqlToQuery(statement);
    const params = q.params.map((p) => (Array.isArray(p) ? `'{${p.join(',')}}'` : typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`));
    const text = q.sql.replace(/\$(\d+)/g, (_, n) => params[Number(n) - 1]!);
    /** The statement's buffers, in a transaction rolled back; `prep` runs first in it. */
    const buffersOf = async (prep?: string) => {
      await pg.unsafe('BEGIN');
      try {
        if (prep) await pg.unsafe(prep);
        const [plan] = await pg.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`) as any[];
        const top = plan['QUERY PLAN'][0].Plan;
        return (top['Shared Hit Blocks'] ?? 0) + (top['Shared Read Blocks'] ?? 0);
      } finally { await pg.unsafe('ROLLBACK'); }
    };
    const ids = fleet.map((id) => `'${id}'`).join(',');
    // The same hosts with only the presence entry that ranks (host 2's), so the same host wins: metadata small enough
    // to stay inline, no TOAST read at all.
    const small = `UPDATE hosts SET metadata = jsonb_set(metadata, '{templatePresence,templates}',
      COALESCE((SELECT jsonb_agg(p) FROM jsonb_array_elements(metadata->'templatePresence'->'templates') p WHERE p->>'name' = '${TPL}'), '[]'::jsonb))
      WHERE id IN (${ids})`;
    const full = await buffersOf();
    const base = await buffersOf(small);
    const [{ chunks }] = await pg`SELECT ceil(avg(pg_column_size(metadata)) / 1996.0)::int AS chunks FROM hosts WHERE id = ANY(${fleet})`;
    const perHost = (full - base) / HOSTS;
    console.log(`[mdonce] reservation over ${HOSTS} hosts: ${full} buffers, ${base} without the presence filler: ${perHost.toFixed(0)} a host for its metadata (one unpack: ~${chunks} TOAST chunks)`);
    // Two unpacks a host (~10 buffers each here). Before the rewrite, one per read that got evaluated.
    expect(perHost).toBeLessThan(chunks * 1.5);
  });

  dbTest('the reservation still places by the rules: the snapshot\'s host first', async () => {
    const [{ reservation }] = reserveHostStatements(request() as any);
    await pg.unsafe('BEGIN');
    try {
      const d = new PgDialect(), pick = d.sqlToQuery(reservation.pick), apply = d.sqlToQuery(reservation.apply);
      await pg.unsafe(pick.sql, pick.params as any[]);
      const rows = await pg.unsafe(apply.sql, apply.params as any[]) as any[];
      expect(rows.map((r) => r.id)).toEqual([fleet[1]]);
    } finally { await pg.unsafe('ROLLBACK'); }
  });
});
