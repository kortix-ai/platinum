// DOES THE VENDOR-COMPAT SURFACE INHERIT THE CAPABILITY GATE?
//
// This file exists because of a bug found in the sibling path. The terminal
// WebSocket upgrade is handled in server.ts BEFORE app.fetch(), so no Hono
// middleware saw it, and a cell — exec:false, files:false, pty:false — handed
// out a root shell while /exec answered 501. The gate was fine; the surface
// that skipped Hono was not.
//
// The compat surfaces (e2b's envd + control plane, daytona's toolbox and
// sessions) are the OTHER things reached outside the /v1 middleware stack, so
// the same question has to be asked of them. Reading says they are safe:
// compat/core/dispatch.ts translates a vendor call into a real
// /v1/sandboxes request and runs it through sandboxesRoute IN-PROCESS, and the
// gate is `.use('/:id/*')` registered ON that route — so it travels with it.
//
// Reading is exactly what said the terminal was covered. This measures it.
//
// What it would catch: anyone "optimising" a compat service to call the vsock
// helpers directly (processService.ts already warns that doing so skips other
// invariants) silently removes the capability gate from that surface.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';

const exec = await import('./compat/core/execService');
const files = await import('./compat/core/fileService');

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '', cellId = '', vmId = '';
let AUTH: any;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  AUTH = { role: 'org', orgId, apiKeyId: null, userId: 'u_compat_gate', scopes: undefined };
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  cellId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  vmId   = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  await pg`UPDATE sandboxes SET runtime = 'cell'    WHERE id = ${cellId}`;
  await pg`UPDATE sandboxes SET runtime = 'microvm' WHERE id = ${vmId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${cellId}, ${vmId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

// Captures the refusal rather than the message: a CompatError carries the
// status and code straight from the gate's JSON body.
async function refusalOf(fn: () => Promise<unknown>): Promise<{ status: number; code?: string }> {
  try {
    await fn();
    return { status: 0 }; // 0 = it was NOT refused, which is the failure here
  } catch (e: any) {
    return { status: e?.status ?? -1, code: e?.code };
  }
}

dbTest('e2b/daytona exec on a cell is refused by the gate, not run', async () => {
  const r = await refusalOf(() => exec.exec(AUTH, cellId, ['echo', 'hi']));
  expect(r.status, 'compat exec on a cell must be refused (0 = it ran)').toBe(501);
  expect(r.code).toBe('runtime_capability_unsupported');
});

dbTest('run-code, the other way compat reaches a shell, is refused too', async () => {
  const r = await refusalOf(() => exec.runCode(AUTH, cellId, 'print(1)', { lang: 'python' }));
  expect(r.status).toBe(501);
  expect(r.code).toBe('runtime_capability_unsupported');
});

dbTest('the compat filesystem is refused on a cell', async () => {
  for (const [what, fn] of [
    ['listDir', () => files.listDir(AUTH, cellId, '/')],
    ['readFile', () => files.readFile(AUTH, cellId, '/etc/hostname')],
    ['writeFile', () => files.writeFile(AUTH, cellId, '/tmp/x', 'x')],
  ] as const) {
    const r = await refusalOf(fn);
    expect(r.status, `compat ${what} on a cell`).toBe(501);
    expect(r.code, `compat ${what} on a cell`).toBe('runtime_capability_unsupported');
  }
});

dbTest('A MICROVM IS UNTOUCHED — compat must fail on the guest, never on the gate', async () => {
  // The host row is a fixture with no agent behind it, so this cannot succeed.
  // What matters is WHICH failure: anything but the capability refusal proves
  // the call got past the gate and went looking for the guest.
  const r = await refusalOf(() => files.listDir(AUTH, vmId, '/'));
  expect(r.code, 'a microVM must never be refused by the capability gate').not.toBe('runtime_capability_unsupported');
  expect(r.status, 'a microVM must not be given the cell refusal').not.toBe(501);
});
