// The public performance graph must measure what it says: successful
// create / resume / stop commands, queued → done, with the seed-baker org left
// out. The rows are planted in a bucket 30 days ahead, which no other suite
// writes to, so the percentiles below come from these rows alone even on a
// shared database.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate, cleanupOrg } from './test/factories';
import { queryPerformance } from './status';

let pg: ReturnType<typeof postgres> | null = null;
let host = '', org = '', tpl = '', sbx = '', warm = '', madeWarmOrg = false;
const WARM_ORG = 'org_pool_warm_internal';
const B = 3 * 3600 * 1000;
const at = Math.floor((Date.now() + 30 * 86_400_000) / B) * B + 60_000;

async function cmd(op: string, secs: number, opts: { status?: string; sandboxId?: string } = {}) {
  await makeHostCommand(pg!, { hostId: host, sandboxId: opts.sandboxId ?? sbx }, {
    op, status: opts.status ?? 'done', createdAt: new Date(at), finishedAt: new Date(at + secs * 1000),
  });
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  host = await makeHost(pg);
  org = await makeOrg(pg);
  tpl = await makeTemplate(pg);
  sbx = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host });
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM bauth_organization WHERE id = ${WARM_ORG}`;
  if (!n) { await makeOrg(pg, { id: WARM_ORG, internal: true }); madeWarmOrg = true; }
  warm = await makeSandbox(pg, { orgId: WARM_ORG, templateId: tpl, hostId: host });

  for (const s of [1, 2, 3]) await cmd('sandbox.create', s);
  await cmd('sandbox.restore_clone', 4);                        // a create path too
  await cmd('sandbox.create', 500, { status: 'failed' });       // failures are not latency
  await cmd('sandbox.create', 900, { sandboxId: warm });        // seed-baker builders are not users
  await cmd('sandbox.start', 7);
  await cmd('sandbox.stop', 0.5);
  await cmd('sandbox.backup', 1000);                            // not one of the three verbs
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${host}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${sbx}, ${warm})`;
  await pg`DELETE FROM sandboxes WHERE id IN (${sbx}, ${warm})`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  if (madeWarmOrg) await cleanupOrg(pg, WARM_ORG);
  await pg.end();
});

dbTest('create, resume and stop latency per bucket, successful user commands only', async () => {
  const perf = await queryPerformance();
  const point = (key: string) =>
    perf.metrics.find((m) => m.key === key)!.series.find((p) => Date.parse(p.t) === at - 60_000);
  // create: {1, 2, 3, 4} → p50 2.5, p99 3.97. The failed 500 s and the warm 900 s would dominate either.
  expect(point('create')).toMatchObject({ p50_s: 2.5, p99_s: 3.97 });
  expect(point('resume')).toMatchObject({ p50_s: 7, p99_s: 7 });
  expect(point('stop')).toMatchObject({ p50_s: 0.5, p99_s: 0.5 });
});
