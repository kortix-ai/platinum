// What the control plane's own rows keep of an app's build once its log is
// closed: the template, the build's commands and the host timeline, as a host's
// real completions write them. Run: bun test src/apps/buildRows.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { makeHostCommand, makeTemplate } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const agent = new Hono<{ Variables: { auth: any } }>();

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  const { hostsRoute } = await import('../api/hosts');
  agent.use('*', async (c, next) => { c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: rig.host, scopes: ['host:*'] }); await next(); });
  agent.route('/', hostsRoute);
});
afterEach(() => { rig.builds.clear(); });
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM host_events WHERE host_id = ${rig.host}`;
    await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`;
    await rig.down();
  }
  await pg.end();
});

const NOTICE = '[the output is not shown: a credential that may be in it could not be read]';
const SECRET = 'alpha-diagnostics-777';
const build_env = { K: { value: SECRET, secret: true }, MODE: { value: 'plain-visible-1' } };
/** A build that runs until this test says, as its host, how it ended. */
const HELD = { log: `phase one\nkey=${SECRET.slice(0, 18)}`, ms: 3_600_000 };

const complete = async (commandId: string, body: Record<string, unknown>) => {
  const r = await agent.request(`/${rig.host}/commands/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId, ...body }) });
  expect(r.status).toBe(200);
};
const commands = (templateId: string) => pg`SELECT id, op, status, result, error_message, payload FROM host_commands WHERE op LIKE 'template.build_from%' AND payload->>'templateId' = ${templateId}`;
const template = async (id: string) => (await pg`SELECT state, build_logs FROM templates WHERE id = ${id}`)[0]!;
const building = (d: string) => rig.until('the build', async () => {
  const id = (await rig.release(d)).template_id;
  return id && rig.built.has(id) && (id as string);
});
const events = (commandId: string) => rig.until('its event', async () => {
  const e = await pg`SELECT kind, message, context FROM host_events WHERE host_id = ${rig.host} AND (context->>'commandId' = ${commandId} OR context->>'retriedFrom' = ${commandId})`;
  return e.length > 0 && [...e];
});
const done = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

/** A repository deployed with the org's token. A commit named as the ref needs no answer from the git server. */
const repository = async (pat: string) => {
  const { encryptJson } = await import('../secrets');
  const id = `gc_${rig.org}`, token = pg.json(encryptJson({ pat }) as any);
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, token_enc) VALUES (${id}, ${rig.org}, 'github', 'pat', ${token}) ON CONFLICT (id) DO UPDATE SET token_enc = excluded.token_enc`;
  return { kind: 'git', repo: 'http://127.0.0.1:9/repo', ref: 'a'.repeat(40), connection_id: id };
};

const LOGS = `STEP 1\nusing ${SECRET} in plain-visible-1\nE: no package ${SECRET}\nwhile running runtime: exit status 100\n`;
// As a host words it: one line of the output, cut at a length.
const WHY = `rootfs build: podman build: exit status 100 — E: no package ${SECRET} from https://x.test/${SECRET.slice(0, 12)}…`;
const WHY_MASKED = 'rootfs build: podman build: exit status 100 — E: no package [REDACTED] from https://x.test/[REDACTED]…';

dbTest('a build that failed twice: no row keeps a secret, and each still says why', async () => {
  rig.builds.set('*', HELD);
  const a = await rig.create('unused', 'one', { source: await repository('pat-of-a-failed-build'), build_env });
  const t = await building(a.d);
  const [first] = await commands(t);
  await complete(first!.id, { status: 'failed', errorMessage: `podman build: connection reset by peer ${SECRET} pat-of-a-failed-build`, result: { templateId: t, buildLogs: 'pulling\n' } });
  const [again] = await commands(t);
  expect(again!.id).not.toBe(first!.id); // it was tried again
  // As when the last try went to another host.
  await pg`UPDATE host_commands SET attempts = 9, payload = payload || ${pg.json({ retryMovedFrom: { hostId: 'h', err: `reset ${SECRET}` } })} WHERE id = ${again!.id}`;
  await complete(again!.id, { status: 'failed', errorMessage: WHY, result: { templateId: t, buildLogs: LOGS } });
  const d = await rig.ended(a.d);
  await events(again!.id);
  const [row] = await commands(t);
  const kept = {
    release: [d.error, d.error_message], template: await template(t), result: row!.result, error: row!.error_message, payload: row!.payload,
    ...Object.fromEntries((await pg`SELECT kind, message, context FROM host_events WHERE host_id = ${rig.host}`).map((e) => [e.kind, e])),
  };
  expect(Object.entries(kept).filter(([, v]) => /alpha-diag|pat-of-a/.test(JSON.stringify(v))).map(([where]) => where)).toEqual([]);

  expect(d.error.message).toBe(WHY_MASKED);
  const masked = LOGS.replaceAll(SECRET, '[REDACTED]');
  expect((await template(t)).build_logs).toBe(`${masked.trimEnd()}\n\n[build failed] ${WHY_MASKED}`);
  const rows = await commands(t);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: 'failed', error_message: WHY_MASKED, result: { templateId: t, buildLogs: masked }, payload: { retryMovedFrom: { hostId: 'h', err: 'reset [REDACTED]' } } });
  const [retried] = await events(first!.id);
  expect(retried).toMatchObject({ kind: 'build_retry', context: { reason: 'podman build: connection reset by peer [REDACTED] [REDACTED]' } });
  const failed = (await events(again!.id)).find((e) => e.kind.startsWith('cmd_failed'))!;
  expect(failed.message).toBe(`template.build_from_git: ${WHY_MASKED}`);
  expect(failed.context.errorMessage).toBe(WHY_MASKED);
  await done(a.id);
});

dbTest('a build that worked keeps its output without the secret', async () => {
  rig.builds.set('*', HELD);
  const a = await rig.create('ok:1', 'one', { build_env });
  const t = await building(a.d);
  await complete((await commands(t))[0]!.id, { status: 'done', result: { templateId: t, buildLogs: `using ${SECRET} in plain-visible-1\n`, manifestS3Key: `templates/${t}/manifest.json` } });
  expect((await rig.ended(a.d)).status).toBe('live');
  expect(await template(t)).toMatchObject({ state: 'ready', build_logs: 'using [REDACTED] in plain-visible-1\n' });
  expect((await commands(t))[0]!.result).toEqual({ templateId: t, buildLogs: 'using [REDACTED] in plain-visible-1\n', manifestS3Key: `templates/${t}/manifest.json` });
  await done(a.id);
});

dbTest('a build that was cancelled inside a secret keeps no part of it', async () => {
  rig.builds.set('*', HELD);
  const a = await rig.create('cut:1', 'one', { build_env });
  const t = await building(a.d);
  await rig.until('its output', async () => (await template(t)).build_logs);
  await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
  await rig.settled(a.id);
  expect((await template(t)).build_logs).toStartWith('phase one\nkey=[REDACTED]\n[cancel] ');
  await done(a.id);
});

dbTest('one whose host was lost, its token with it, keeps nothing that may hold the token', async () => {
  rig.builds.set('*', { log: 'phase one\nusing pat-of-a-lost-build\n', ms: 3_600_000 });
  const a = await rig.create('unused', 'one', { source: await repository('pat-of-a-lost-build') });
  const t = await building(a.d);
  await rig.until('its output', async () => (await template(t)).build_logs);
  // As the reconciler leaves the command of a host that went away.
  await pg`UPDATE host_commands SET payload = payload - 'token' WHERE payload->>'templateId' = ${t}`;
  await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
  await rig.settled(a.id);
  expect((await template(t)).build_logs).toBe(NOTICE);
  expect((await commands(t))[0]!.error_message).toBe(NOTICE);
  expect((await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${a.d}`)[0]!.build_log).toEndWith(`${NOTICE}\n`);
  await done(a.id);
});

dbTest('a release that is cleaned up again leaves the masked output as it is', async () => {
  const { __setAppsPlatformForTests } = await import('./worker');
  rig.builds.set('*', { log: 'phase one\nusing pat-of-a-kept-build\n', ms: 3_600_000 });
  const a = await rig.create('unused', 'one', { source: await repository('pat-of-a-kept-build') });
  const t = await building(a.d);
  await rig.until('its output', async () => (await template(t)).build_logs);
  // Its template cannot be deleted twice: each try begins from the start.
  let tries = 0;
  const { platform, NotYet } = await import('./platform');
  __setAppsPlatformForTests({ deleteTemplate: async (d: any, id: string) => { if (++tries < 3) throw new NotYet('in use', 50); await platform.deleteTemplate(d, id); } });
  await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
  await rig.settled(a.id);
  __setAppsPlatformForTests(null);
  expect(tries).toBe(3);
  const said = (await template(t)).build_logs;
  expect(said).toStartWith('phase one\nusing [REDACTED]\n');
  expect((await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${a.d}`)[0]!.build_log).toBe(said);
  await done(a.id);
});

dbTest('a template that is no app\'s keeps every byte', async () => {
  const t = await makeTemplate(pg as any, { state: 'building' });
  await pg`UPDATE templates SET org_id = ${rig.org} WHERE id = ${t}`;
  const id = await makeHostCommand(pg as any, { hostId: rig.host, templateId: t }, { op: 'template.build_from_context', status: 'done' });
  await pg`UPDATE host_commands SET attempts = 9, payload = payload || ${pg.json({ token: SECRET })} WHERE id = ${id}`;
  const result = { templateId: t, buildLogs: LOGS };
  await complete(id, { status: 'failed', errorMessage: WHY, result });
  expect((await template(t)).build_logs).toBe(`${LOGS.trimEnd()}\n\n[build failed] ${WHY}`);
  expect((await commands(t))[0]).toMatchObject({ error_message: WHY, result, payload: { token: SECRET } });
  const failed = (await events(id)).find((e) => e.kind.startsWith('cmd_failed'))!;
  expect(failed.message).toBe(`template.build_from_context: ${WHY}`);
  expect(failed.context.errorMessage).toBe(WHY);
});
