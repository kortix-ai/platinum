// A snapshot builder driven by ANOTHER control-plane process must survive the
// region leader's orphan sweep. The leader's in-process inflightBuilders set
// cannot see it, and between the builder reaching 'running' and the snapshot
// enqueue no host_command is in flight — so only the row's own heartbeat
// (metadata.builderAliveAt) tells the sweep the build is alive.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { reconcileSnapshotBuilderRows } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';

async function builder(aliveSecAgo: number | null): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId }, { state: 'running' });
  await pg!`
    UPDATE sandboxes
       SET metadata = jsonb_build_object('pool', true, 'snapshotBuilder', true)
             || ${aliveSecAgo == null ? pg!`'{}'::jsonb`
                  : pg!`jsonb_build_object('builderAliveAt', now() - make_interval(secs => ${aliveSecAgo}))`}
     WHERE id = ${id}`;
  return id;
}
const state = async (id: string) =>
  ((await pg!`SELECT state FROM sandboxes WHERE id = ${id}`) as any[])[0]?.state;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

describe('snapshot-builder orphan sweep', () => {
  dbTest('spares a builder another process is still driving, reaps a silent one', async () => {
    const live = await builder(5);
    const stale = await builder(300);
    const never = await builder(null);
    await reconcileSnapshotBuilderRows();
    expect(await state(live)).toBe('running');
    expect(await state(stale)).toBe('deleted');
    expect(await state(never)).toBe('deleted');
  });
});
