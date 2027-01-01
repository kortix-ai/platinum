// Postgres refuses a NUL in text and jsonb, and half an emoji in jsonb, with the
// whole write. A host sends what a build printed, NUL and all, so one byte undid
// the build's completion at every resend: a build that had worked stayed
// 'building' until it was given up as stalled.
//
// Real Postgres, the real routes.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { BUILD_LOG_CUT, BUILD_LOG_WINDOW, BUILD_MAX_ATTEMPTS } from '../buildRetry';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: HOST, scopes: ['host:*'] });
  await next();
});
app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

const post = (path: string, body: unknown) => app.request(`/${HOST}/${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const complete = (body: unknown) => post('commands/complete', body);
const commandOf = async (id: string) => (await pg!`SELECT status, result, error_message FROM host_commands WHERE id = ${id}`)[0] as any;
const templateOf = async (id: string) => (await pg!`SELECT state, build_logs, build_last_heartbeat_at AS beat FROM templates WHERE id = ${id}`)[0] as any;

async function build(attempts = 0) {
  const templateId = await makeTemplate(pg!, { state: 'building', hostId: HOST });
  await pg!`UPDATE templates SET org_id = ${ORG} WHERE id = ${templateId}`;
  const commandId = await makeHostCommand(pg!, { hostId: HOST, templateId }, { op: 'template.build_from_context', status: 'in_progress', attempts });
  return { templateId, commandId };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  try {
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM templates WHERE org_id = ${ORG}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('a build that prints a NUL is followed while it runs, and is ready when it is done', async () => {
  const { templateId, commandId } = await build();
  expect((await post('build-logs', { templateId, chunk: 'a.txt\0b.txt\0\n', progress: true })).status).toBe(200);
  expect(await templateOf(templateId)).toMatchObject({ state: 'building', build_logs: 'a.txtb.txt\n', beat: expect.any(Date) });

  const res = await complete({ commandId, status: 'done', result: { templateId, buildLogs: 'a.txt\0b.txt\0\ndone\n', manifestS3Key: `templates/${templateId}/manifest.json` } });
  expect(await res.json()).toEqual({ ok: true });
  expect(await templateOf(templateId)).toMatchObject({ state: 'ready', build_logs: 'a.txtb.txt\ndone\n' });
  expect((await commandOf(commandId)).status).toBe('done');
});

dbTest('a failed build ends too, and its log is still known as cut', async () => {
  // The host keeps the last 32 KiB of it and does not say so: only the length does. An app's
  // log is masked by that (apps/log.ts uncut): its first line can be half a credential.
  const { templateId, commandId } = await build(BUILD_MAX_ATTEMPTS - 1);
  const buildLogs = `ret@example.com/x.git\n${'.'.repeat(BUILD_LOG_WINDOW)}`.slice(0, BUILD_LOG_WINDOW - 2) + '\0\n';
  const res = await complete({ commandId, status: 'failed', errorMessage: 'podman build: exit status 1: a\0b', result: { templateId, buildLogs } });
  expect(await res.json()).toEqual({ ok: true });
  const kept = BUILD_LOG_CUT + buildLogs.replace('\0', '');
  expect(await templateOf(templateId)).toMatchObject({ state: 'failed', build_logs: `${kept.trimEnd()}\n\n[build failed] podman build: exit status 1: ab` });
  expect(await commandOf(commandId)).toMatchObject({ status: 'failed', error_message: 'podman build: exit status 1: ab', result: { buildLogs: kept } });
});

dbTest('a start that failed in such words does not leave its sandbox starting', async () => {
  const templateId = await makeTemplate(pg!);
  await pg!`UPDATE templates SET org_id = ${ORG} WHERE id = ${templateId}`;
  for (const said of [{ errorMessage: 'boot: a\0b' }, { errorMessage: 'boot: ab', result: { console: 'half \ud83d' } }]) {
    const sandboxId = await makeSandbox(pg!, { orgId: ORG, templateId, hostId: HOST }, { state: 'starting' });
    const commandId = await makeHostCommand(pg!, { hostId: HOST, sandboxId }, { op: 'sandbox.start', status: 'in_progress' });
    const res = await complete({ commandId, status: 'failed', ...said, sandboxStateUpdate: { sandboxId, state: 'failed-start', errorMessage: said.errorMessage } });
    expect(await res.json()).toEqual({ ok: true });
    expect((await pg!`SELECT state, error_message FROM sandboxes WHERE id = ${sandboxId}`)[0]).toEqual({ state: 'failed-start', error_message: 'boot: ab' });
    expect((await commandOf(commandId)).result?.console).toBe(said.result && 'half \ufffd');
  }
});

dbTest('nothing else a host sent is changed', async () => {
  const commandId = await makeHostCommand(pg!, { hostId: HOST }, { op: 'cas.gc', status: 'in_progress' });
  const same = {
    emoji: '😀 é \ufffd', escaped: 'the six characters \\u0000 and \\ud83d', control: 'a\tb\r\n\x1b[31m\x01', base64: Buffer.from([0, 1, 2, 0xff, 0xd8, 0]).toString('base64'),
    nested: [{ n: 1.5, yes: true, none: null, list: ['', '\\'] }],
  };
  expect((await complete({ commandId, status: 'done', result: { ...same, nul: '\0' } })).status).toBe(200);
  expect((await commandOf(commandId)).result).toEqual({ ...same, nul: '' });
});

dbTest('a queued exec never answers with a part of what its command printed', async () => {
  const commandId = await makeHostCommand(pg!, { hostId: HOST }, { op: 'sandbox.exec', status: 'in_progress' });
  for (const out of [{ stdout: 'a.txt\0b.txt\0', stderr: '' }, { stdout: '', stderr: 'a\0b' }]) {
    // Refused as it was, so its caller gets an error.
    expect((await complete({ commandId, status: 'done', result: { ...out, exit_code: 0, error: '' } })).status).toBe(500);
    expect(await commandOf(commandId)).toMatchObject({ status: 'in_progress', result: null });
  }
});
