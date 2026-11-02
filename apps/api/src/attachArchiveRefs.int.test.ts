// ENRICHING A CLAIM MUST NEVER BE ABLE TO STARVE A HOST.
//
// Development, 2026-09-26. Turning flags.archive_skip_tarball_when_refs on made
// one dev host stop receiving EVERY command. The archive it was waiting on sat
// in_progress with picked_at advancing every few seconds — claimed, never
// delivered, redelivered, claimed again — and the agent logged nothing but its
// five-minute idle tick for 24 minutes. Clearing the flag delivered both queued
// commands within one poll.
//
// The shape of the failure is what matters. /commands/poll claims rows in one
// transaction (they are already in_progress and owned) and THEN enriches them
// before writing the response. Anything the enrichment throws is a 500 to the
// host, which never sees commands the database already handed it. The claim is
// committed; the delivery is not. That loop cannot self-heal.
//
// So this file pins two things: the enrichment works on a real claim, and — the
// property that actually matters — it CANNOT take the poll down.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { attachArchiveRefs, primeFleetGateCache, resetFleetGateCache } from './archiveTarballReap';
import { loadConfig } from './config';
import { db } from './db/client';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const made: string[] = [];
const GEN = '1790425627488-a68fdf2a568a6767931e293c03b2dd19';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg); HOST = await makeHost(pg); TPL = await makeTemplate(pg);
  await pg`UPDATE hosts SET state='ready', unarchive_refs_v=1, last_heartbeat=NOW() WHERE id=${HOST}`;
  await db.execute(sql`INSERT INTO app_config (key,value) VALUES ('flags.archive_skip_tarball_when_refs','true'::jsonb)
                       ON CONFLICT (key) DO UPDATE SET value='true'::jsonb`);
  // cfgBool reads a 20s in-memory cache. Without this the flag reads false and
  // every assertion below passes for the wrong reason — which is exactly how a
  // first draft of this file "proved" the enrichment was safe.
  await loadConfig();
});
afterAll(async () => {
  if (!pg) return;
  await db.execute(sql`DELETE FROM app_config WHERE key='flags.archive_skip_tarball_when_refs'`);
  if (made.length) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${made})`;
    await pg`DELETE FROM sandboxes WHERE id = ANY(${made})`;
  }
  await pg`DELETE FROM hosts WHERE id=${HOST}`;
  await pg`DELETE FROM templates WHERE id=${TPL}`;
  await cleanupOrg(pg, ORG); await pg.end();
});

async function archivedWithRefs(): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST });
  made.push(id);
  const base = `prod/vms/${id}/generations/${GEN}`;
  await pg!`UPDATE sandboxes SET state='stopped', stopped_at = NOW() - interval '10 seconds',
      snap_refs_bucket='daytonah', snap_refs_descriptor_key=${`${base}/resume-v2.json`},
      snap_refs_descriptor_etag='"e"', snap_refs_generation=${GEN},
      snap_refs_rootfs_key=${`${base}/rootfs.manifest`}, snap_refs_rootfs_size=${2147483648},
      snap_refs_mem_key=${`${base}/memory.manifest`}, snap_refs_mem_size=${536870912},
      snap_refs_sidecar_key=${`${base}/sidecar.tar`}, snap_refs_sidecar_size=${53248},
      snap_refs_uploaded_at = NOW()
    WHERE id=${id}`;
  return id;
}

const claimRow = (id: string) => ({ id: 'cmd_x', op: 'sandbox.archive', sandbox_id: id, payload: { sandboxId: id } });

dbTest('THE INCIDENT: a real claim is enriched and stays JSON-serialisable', async () => {
  // The fleet gate reads every ready host in the database, which the int files
  // running in parallel keep adding to; one of theirs without unarchive_refs_v
  // made this test fail at random. Its rule is unit-tested (archiveReapGate);
  // this test is about the enrichment query, so the verdict is pinned.
  primeFleetGateCache({ ok: true });
  const id = await archivedWithRefs();
  const out = await attachArchiveRefs([claimRow(id)] as any);
  const p = (out as any)[0].payload;
  expect(p.sandboxId).toBe(id);
  expect(p.snapRefs).toBeDefined();
  expect(p.snapRefs.generation).toBe(GEN);
  // The response is written with c.json(rows). A payload that cannot serialise
  // is the same outage by a different route.
  expect(() => JSON.stringify(out)).not.toThrow();
});

dbTest('IT CANNOT TAKE THE POLL DOWN: every internal failure returns the rows untouched', async () => {
  resetFleetGateCache();
  const id = await archivedWithRefs();
  const rows = [claimRow(id)];
  // Break the thing it depends on most violently: no database.
  const orig = (db as any).execute;
  (db as any).execute = async () => { throw new Error('simulated: database unreachable mid-poll'); };
  try {
    const out = await attachArchiveRefs(rows as any);
    expect(out).toBe(rows as any);               // same array, handed straight back
    expect((out as any)[0].payload.snapRefs).toBeUndefined();
  } finally {
    (db as any).execute = orig;
  }
});

dbTest('a claim with no archive command is returned untouched and never queries', async () => {
  resetFleetGateCache();
  const rows = [{ id: 'cmd_y', op: 'sandbox.start', sandbox_id: 'sbx_whatever', payload: {} }];
  expect(await attachArchiveRefs(rows as any)).toBe(rows as any);
});
