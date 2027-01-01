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

/** A repository deployed with the org's token. A commit named as the ref needs no answer from the git server, and an address that names no repository none from GitHub's API. */
const repository = async (pat: string) => {
  const { encryptJson } = await import('../secrets');
  const id = `gc_${rig.org}`, token = pg.json(encryptJson({ pat }) as any);
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, token_enc) VALUES (${id}, ${rig.org}, 'github', 'pat', ${token}) ON CONFLICT (id) DO UPDATE SET token_enc = excluded.token_enc`;
  return { kind: 'git', repo: 'https://github.com/acme', ref: 'a'.repeat(40), connection_id: id };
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
  const { __setAppsPauseForTests } = await import('./worker');
  rig.builds.set('*', { log: 'phase one\nusing pat-of-a-kept-build\n', ms: 3_600_000 });
  const a = await rig.create('unused', 'one', { source: await repository('pat-of-a-kept-build') });
  const t = await building(a.d);
  await rig.until('its output', async () => (await template(t)).build_logs);
  // It cannot get to its template twice: each try begins from the start.
  let tries = 0;
  const { NotYet } = await import('./platform');
  __setAppsPauseForTests((point) => { if (point === 'release:vm-gone' && ++tries < 3) throw new NotYet('in use', 50); });
  await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
  await rig.settled(a.id);
  __setAppsPauseForTests(null);
  expect(tries).toBe(3);
  const said = (await template(t)).build_logs;
  expect(said).toStartWith('phase one\nusing [REDACTED]\n');
  expect((await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${a.d}`)[0]!.build_log).toBe(said);
  await done(a.id);
});

/** What `work` meets when it comes to a row `held` has: it runs up to there, `then` happens, and only then does it go on. */
async function meanwhile(held: (tx: any) => Promise<unknown>, waits: string, work: () => Promise<unknown>, then: (tx: any) => Promise<unknown>): Promise<void> {
  const tx = await pg.reserve();
  try {
    await tx`BEGIN`;
    await held(tx);
    const working = work();
    await rig.until(`"${waits}" to wait`, async () =>
      (await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND position(${waits} in lower(query)) > 0`).length > 0);
    await then(tx);
    await tx`COMMIT`;
    await working;
  } finally { tx.release(); }
}

dbTest('a build whose release has no variables keeps its token out of what is told on, too', async () => {
  rig.builds.set('*', { log: 'phase one\n', ms: 3_600_000 });
  const a = await rig.create('unused', 'one', { source: await repository('pat-of-a-plain-build') });
  const t = await building(a.d);
  const [first] = await commands(t);
  await complete(first!.id, { status: 'failed', errorMessage: 'connection reset by peer pat-of-a-plain-build', result: { templateId: t, buildLogs: '' } });
  expect((await events(first!.id))[0]!.context.reason).toBe('connection reset by peer [REDACTED]');
  const [last] = await commands(t);
  await pg`UPDATE host_commands SET attempts = 9 WHERE id = ${last!.id}`;
  await complete(last!.id, { status: 'failed', errorMessage: 'git: pat-of-a-plain-build was refused', result: { templateId: t, buildLogs: '' } });
  expect((await events(last!.id)).find((e) => e.kind.startsWith('cmd_failed'))!.message).toBe('template.build_from_git: git: [REDACTED] was refused');
  // No output at all: the reason is the whole log.
  expect((await rig.ended(a.d)).error.message).toBe('git: [REDACTED] was refused');
  expect((await template(t)).build_logs).toBe('[build failed] git: [REDACTED] was refused');
  await done(a.id);
});

dbTest('a build that ended as it was cancelled does not put its output back', async () => {
  const race = async (t: string, id: string) => {
    await pg`UPDATE host_commands SET attempts = 9 WHERE id = ${id}`;
    await meanwhile((tx) => tx`SELECT 1 FROM templates WHERE id = ${t} FOR UPDATE`, 'update "templates" set',
      () => complete(id, { status: 'failed', errorMessage: 'exit 1', result: { templateId: t, buildLogs: LOGS } }),
      (tx) => tx`UPDATE templates SET state = 'failed', build_logs = 'cancelled' WHERE id = ${t}`);
    return (await template(t)).build_logs;
  };
  rig.builds.set('*', { log: '', ms: 3_600_000 });
  const a = await rig.create('late:1', 'one', { build_env });
  const t = await building(a.d);
  expect(await race(t, (await commands(t))[0]!.id)).toBe('cancelled');
  await rig.ended(a.d);
  expect((await template(t)).build_logs).toBe('cancelled');
  await done(a.id);
  // One of no app is written as it always was.
  const own = await makeTemplate(pg as any, { state: 'building' });
  await pg`UPDATE templates SET org_id = ${rig.org} WHERE id = ${own}`;
  expect(await race(own, await makeHostCommand(pg as any, { hostId: rig.host, templateId: own }, { op: 'template.build_from_context', status: 'done' }))).toBe(`${LOGS.trimEnd()}\n\n[build failed] exit 1`);
});

const unfinished = async (t: string) => (await pg`SELECT id FROM host_commands WHERE op LIKE 'template.build_from%' AND payload->>'templateId' = ${t} AND finished_at IS NULL`).length;

dbTest('a cancel that meets a retry ends the retry, and leaves nothing of it', async () => {
  rig.builds.set('*', HELD);
  const a = await rig.create('unused', 'one', { source: await repository('pat-of-a-retried-build'), build_env });
  const t = await building(a.d);
  const [first] = await commands(t);
  // As /commands/complete queues a retry: the same command, under a new id.
  await meanwhile((tx) => tx`UPDATE host_commands SET id = ${`${first!.id}_again`}, status = 'pending', error_message = ${`reset ${SECRET}`} WHERE id = ${first!.id}`,
    'update host_commands', () => rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`), async () => {});
  await rig.settled(a.id);
  expect(await unfinished(t)).toBe(0);
  const [again] = await commands(t);
  expect(again).toMatchObject({ id: `${first!.id}_again`, status: 'failed', payload: { secretsForgotten: true } });
  expect(JSON.stringify([again, await template(t)])).not.toMatch(/alpha-diag|pat-of-a/);
  await done(a.id);
});

dbTest('one queued on another host after the cancel is ended before the release is closed, though no host answers', async () => {
  const { __setAppsPlatformForTests } = await import('./worker');
  const { platform } = await import('./platform');
  rig.builds.set('*', HELD);
  const a = await rig.create('moved:1', 'one', { build_env });
  const t = await building(a.d);
  let stops = 0;
  __setAppsPlatformForTests({ stopBuild: async (d: any, id: string) => {
    await platform.stopBuild(d, id);
    if (++stops === 1) await makeHostCommand(pg as any, { hostId: rig.host, templateId: id }, { status: 'in_progress', errorMessage: `reset ${SECRET}` });
  } });
  await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
  await rig.settled(a.id);
  __setAppsPlatformForTests(null);
  expect(await unfinished(t)).toBe(0);
  const rows = await commands(t);
  expect(rows).toHaveLength(2);
  for (const r of rows) expect(r.payload.secretsForgotten).toBe(true);
  expect(JSON.stringify([rows, await template(t)])).not.toContain('alpha-diag');
  await done(a.id);
});

dbTest('only a template of the app is taken for a release\'s build', async () => {
  const { platform, releaseTemplateName } = await import('./platform');
  const app = { id: `app_${rig.org}`, slug: 'same-name' }, d = { seq: 1, orgId: rig.org } as any;
  const t = await makeTemplate(pg as any, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${rig.org}, name = ${releaseTemplateName(app, 1)} WHERE id = ${t}`;
  expect(await platform.findBuild(app, d)).toBeNull();
  await pg`UPDATE templates SET app_id = ${app.id} WHERE id = ${t}`;
  expect(await platform.findBuild(app, d)).toBe(t);
  await pg`DELETE FROM templates WHERE id = ${t}`;
});

dbTest('a template that is no app\'s keeps every byte that was said, and only drops its token', async () => {
  const t = await makeTemplate(pg as any, { state: 'building' });
  await pg`UPDATE templates SET org_id = ${rig.org} WHERE id = ${t}`;
  const id = await makeHostCommand(pg as any, { hostId: rig.host, templateId: t }, { op: 'template.build_from_context', status: 'done' });
  await pg`UPDATE host_commands SET attempts = 9, payload = payload || ${pg.json({ token: SECRET })} WHERE id = ${id}`;
  const result = { templateId: t, buildLogs: LOGS };
  await complete(id, { status: 'failed', errorMessage: WHY, result });
  expect((await template(t)).build_logs).toBe(`${LOGS.trimEnd()}\n\n[build failed] ${WHY}`);
  const [ended] = await commands(t);
  expect(ended).toMatchObject({ error_message: WHY, result });
  expect(ended.payload).toEqual({ templateId: t });
  const failed = (await events(id)).find((e) => e.kind.startsWith('cmd_failed'))!;
  expect(failed.message).toBe(`template.build_from_context: ${WHY}`);
  expect(failed.context.errorMessage).toBe(WHY);
});
