// THE NET-USAGE INGEST PROBES "DID THIS HOST RUN IT" PER SANDBOX, NEVER BY
// HASHING EVERY COMMAND THE HOST WAS EVER SENT.
//
// Prod 2026-11-04: node-7 was onboarded that morning, so its host_id was rare
// in host_commands' statistics. For its reports Postgres planned ran_here as a
// hash of all its commands (4,223, through cmd_host_status_idx) and read them
// from cold pages on every report with a final record: 3.7-5.3 s per
// net-usage POST every 30 s. The six older hosts, common in the statistics,
// got the per-sandbox probe and answered in about 0.1 s.
//
// Here a host that is rare in freshly analyzed statistics stands in for
// node-7, and the statement prod runs (netUsageOwnersSql) is explained.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from './test/factories';
import { netUsageOwnersSql } from './egressMetering';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', SBX = '';
const NEW_HOST = `host_netplan_new_${process.pid}`;
const OLD = Array.from({ length: 5 }, (_, i) => `host_netplan_old${i}_${process.pid}`);
const CMD = `cmd_netplan_${process.pid}_`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  for (const h of [NEW_HOST, ...OLD]) await makeHost(pg, { id: h });
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: NEW_HOST }, { createdBy: 'usr_netplan_int' });
  // The prod shape: the old hosts carry thousands of commands each, the new
  // one a handful, and the statistics are fresh.
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
           SELECT ${CMD} || g, (${pg.array(OLD)}::text[])[1 + g % 5], ${SBX} || '_o' || (g % 4000), 'sandbox.exec',
                  '{}'::jsonb, 'done', now() - interval '1 day'
             FROM generate_series(1, 20000) g`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
           SELECT ${CMD} || 'n' || g, ${NEW_HOST}, ${SBX}, 'sandbox.start', '{}'::jsonb, 'done', now()
             FROM generate_series(1, 3) g`;
  await pg.unsafe('ANALYZE host_commands');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE id LIKE ${CMD + '%'}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg([NEW_HOST, ...OLD])}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

type Node = Record<string, any>;
function nodes(plan: Node, out: Node[] = []): Node[] {
  out.push(plan);
  for (const c of plan.Plans ?? []) nodes(c, out);
  return out;
}

dbTest('a final from a host that is rare in the statistics is probed per sandbox, not by hashing the host', async () => {
  const input = JSON.stringify([{ sandbox_id: SBX }]);
  // Through the app's client, the way ingestNetUsage sends it.
  const [row] = await db.execute(sql`EXPLAIN (FORMAT JSON) ${netUsageOwnersSql(NEW_HOST, [SBX], input)}`) as any[];
  const all = nodes((row as any)['QUERY PLAN'][0].Plan);
  const cmds = all.filter((n) => n['Relation Name'] === 'host_commands');
  expect(cmds.length, 'ran_here never reached host_commands').toBeGreaterThan(0);
  for (const n of cmds) {
    // Per sandbox: the probe's index condition is the sandbox, never the host.
    expect(String(n['Index Cond'] ?? n['Recheck Cond'] ?? '')).toContain('sandbox_id');
    expect(String(n['Index Cond'] ?? '')).not.toContain('host_id');
  }
  expect(all.some((n) => String(n['Subplan Name'] ?? '').startsWith('hashed')), 'ran_here was planned as a hashed subplan').toBe(false);

  // And it still answers: the new host did run this sandbox.
  const [owner] = await db.execute(netUsageOwnersSql(NEW_HOST, [SBX], input)) as any[];
  expect(owner.ran_here).toBe(true);
});
