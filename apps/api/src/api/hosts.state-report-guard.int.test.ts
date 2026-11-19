// A host's completion report names the state its VM is in, and the control
// plane mirrors it onto the row. The report was `z.string()` and the UPDATE
// allowed any from-state outside the start, stop and archive fences, so:
//   - a value outside the alphabet ('paused', a typo, a newer agent's word)
//     was written verbatim, and every state list in the tree then misread it;
//   - a late completion of an unfenced op (create, restore, clone, resize boot)
//     could move an ARCHIVED row — whose image lives in S3 and whose local
//     bytes are gone — to 'running' or 'failed-start'.
// Both are now dropped (the command is still finalized), per sandboxState.ts.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const sbxIds: string[] = [];

let hostAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
app.route('/', hostsRoute);

const complete = (body: any) => {
  hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: HOST, scopes: ['host:*'] };
  return app.request(`/${HOST}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET last_heartbeat = now(), cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000 WHERE id = ${HOST}`;
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

async function boxWithCommand(state: string, op: string) {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes SET state = ${state} WHERE id = ${id}`;
  const cmd = await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, { op, status: 'in_progress' });
  return { id, cmd };
}

const state = async (id: string) => (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0].state as string;
const cmdStatus = async (id: string) => (await pg!`SELECT status FROM host_commands WHERE id = ${id}`)[0].status as string;

describe("a host's state report is held to the sandbox alphabet and its transitions", () => {
  dbTest('a state outside the alphabet is dropped; the command still finalizes', async () => {
    const { id, cmd } = await boxWithCommand('provisioning', 'sandbox.create');
    const res = await complete({ commandId: cmd, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'paused' } });
    expect(res.status).toBe(200);
    expect(await state(id)).toBe('provisioning');
    expect(await cmdStatus(cmd)).toBe('done');
  });

  dbTest('a late create completion does not boot an archived row', async () => {
    const { id, cmd } = await boxWithCommand('archived', 'sandbox.create');
    const res = await complete({ commandId: cmd, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.42.8.8' } });
    expect(res.status).toBe(200);
    expect(await state(id)).toBe('archived');
    expect(await cmdStatus(cmd)).toBe('done');
  });

  dbTest('a late restore failure does not fail an archived row', async () => {
    const { id, cmd } = await boxWithCommand('archived', 'sandbox.restore');
    const res = await complete({ commandId: cmd, status: 'failed', errorMessage: 'boom', sandboxStateUpdate: { sandboxId: id, state: 'failed-start', errorMessage: 'boom' } });
    expect(res.status).toBe(200);
    expect(await state(id)).toBe('archived');
  });

  dbTest('an ordinary create completion still lands', async () => {
    const { id, cmd } = await boxWithCommand('provisioning', 'sandbox.create');
    const res = await complete({ commandId: cmd, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.42.8.9' } });
    expect(res.status).toBe(200);
    expect(await state(id)).toBe('running');
  });
});
