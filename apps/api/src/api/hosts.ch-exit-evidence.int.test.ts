// KRTX-3466: the grouped CP error retained none of the host watcher's exit status.
// Real route + migrated Postgres; no live hypervisor or error-tracker write.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from './hosts';
import { K, __setConfigValueForTest } from '../config';

let pg: ReturnType<typeof intPg>;
let org = '', tpl = '', host = '', other = '';
let cid = 0;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', role: 'host', hostId: host, scopes: ['host:*'] });
  await next();
});
app.route('/', hostsRoute);
const report = (id: string, result?: unknown, commandId = `synthetic-death-${id}`) => app.request(`/${host}/commands/complete`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ commandId, status: 'failed', result,
    sandboxStateUpdate: { sandboxId: id, state: 'failed-start', errorMessage: 'host-agent: CH process exited' } }),
});
const box = async (onHost = host, state = 'running') => {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: onHost }, { state });
  await pg`UPDATE sandboxes SET vsock_cid = ${++cid}, cpu = 1, ram_mb = 512, disk_gb = 2 WHERE id = ${id}`;
  return id;
};
async function events(id: string) {
  for (let i = 0; i < 50; i++) {
    const rows = await pg`SELECT severity, message, context FROM host_events WHERE sandbox_id = ${id} AND kind = 'ch_died'`;
    if (rows.length) return rows;
    await Bun.sleep(20);
  }
  return [];
}
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); org = await makeOrg(pg); tpl = await makeTemplate(pg);
  host = await makeHost(pg); other = await makeHost(pg);
});
afterAll(async () => {
  __setConfigValueForTest(K.CH_EXIT_EVIDENCE, undefined);
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id IN (${host}, ${other})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM hosts WHERE id IN (${host}, ${other})`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, org); await pg.end();
});
describe('synthetic CH death evidence at the caller boundary', () => {
  dbTest('heartbeat advertises the same off/on gate that accepts completion evidence', async () => {
    for (const on of [false, true]) {
      __setConfigValueForTest(K.CH_EXIT_EVIDENCE, on);
      const res = await app.request(`/${host}/heartbeat`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(res.status, await res.clone().text()).toBe(200);
      expect((await res.json() as { chExitEvidence: boolean }).chExitEvidence).toBe(on);
    }
  });
  dbTest('on: status survives in the event; state, capacity release and duplicate fencing stay unchanged', async () => {
    __setConfigValueForTest(K.CH_EXIT_EVIDENCE, true);
    const id = await box();
    await pg`UPDATE hosts SET cpu_allocated = 1, ram_allocated_mb = 512, disk_allocated_gb = 2 WHERE id = ${host}`;
    const result = { chExit: 'pid=123 exit status 0', ignored: 'not evidence' };
    const res = await report(id, result);
    expect(res.status).toBe(200); expect(await res.json()).toMatchObject({ applied: true });
    const rows = await events(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ severity: 'error', message: 'host-agent: CH process exited',
      context: { synthetic: true, chExit: result.chExit } });
    expect(rows[0].context.ignored).toBeUndefined();
    expect((await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0].state).toBe('failed-start');
    expect((await pg`SELECT cpu_allocated, ram_allocated_mb FROM hosts WHERE id = ${host}`)[0]).toMatchObject({ cpu_allocated: 0, ram_allocated_mb: 0 });
    expect(await (await report(id, result)).json()).toMatchObject({ applied: false });
    expect(await events(id)).toHaveLength(1);
  });
  dbTest('off by default and explicit off retain the legacy context, even with a new host', async () => {
    for (const on of [undefined, false]) {
      __setConfigValueForTest(K.CH_EXIT_EVIDENCE, on);
      const id = await box(); expect((await report(id, { chExit: 'exit status 7' })).status).toBe(200);
      expect((await events(id))[0].context).toEqual({ synthetic: true });
    }
  });
  dbTest('old hosts and malformed optional results remain accepted; long evidence is capped at 256 chars', async () => {
    __setConfigValueForTest(K.CH_EXIT_EVIDENCE, true);
    for (const result of [undefined, null, [], { chExit: 7 }, { chExit: 'x'.repeat(257) }]) {
      const id = await box(); expect((await report(id, result)).status).toBe(200);
      const expected = result !== null && typeof result === 'object' && 'chExit' in result && typeof result.chExit === 'string' ? { synthetic: true, chExit: 'x'.repeat(256) } : { synthetic: true };
      expect((await events(id))[0].context).toEqual(expected);
    }
  });
  dbTest('a clean exit status 0 is a non-paging warn even with evidence off; abnormal exits stay error', async () => {
    for (const on of [undefined, false, true]) {
      __setConfigValueForTest(K.CH_EXIT_EVIDENCE, on);
      const clean = await box();
      const result = on ? { cleanExit: true, chExit: 'pid=1 exit status 0' } : { cleanExit: true };
      expect((await report(clean, result)).status).toBe(200);
      const row = (await events(clean))[0];
      expect(row).toMatchObject({
        severity: 'warn', message: 'host-agent: CH process exited',
        context: on ? { synthetic: true, chExit: 'pid=1 exit status 0' } : { synthetic: true },
      });
      expect((await pg`SELECT state FROM sandboxes WHERE id = ${clean}`)[0].state).toBe('failed-start');
      for (const abnormal of [undefined, { cleanExit: false }, { cleanExit: 'true' }, { cleanExit: 1 }, { chExit: 'pid=2 exit status 7' }]) {
        const id = await box();
        expect((await report(id, abnormal)).status).toBe(200);
        expect((await events(id))[0].severity).toBe('error');
      }
    }
  });
  dbTest('evidence never bypasses host ownership, sandbox identity or a stopped row', async () => {
    __setConfigValueForTest(K.CH_EXIT_EVIDENCE, true);
    const foreign = await box(other), stopped = await box(host, 'stopped'), own = await box();
    expect(await (await report(foreign, { chExit: 'exit status 0' })).json()).toMatchObject({ applied: false });
    expect(await (await report(stopped, { chExit: 'exit status 0' })).json()).toMatchObject({ applied: false });
    expect((await report(own, { chExit: 'exit status 0' }, 'synthetic-death-wrong')).status).toBe(400);
    expect((await pg`SELECT count(*)::int AS n FROM host_events WHERE sandbox_id IN (${foreign}, ${stopped}, ${own})`)[0].n).toBe(0);
  });
});
