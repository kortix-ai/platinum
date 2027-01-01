// /v1/apps/log-targets against a real Postgres. Run: bun test src/api/appLogTargets.int.test.ts
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.PT_TELEMETRY_WRITE_URL = 'http://nobody.invalid';
const { appsRoute } = await import('./apps');
const { appLogTargetsRoute } = await import('./appLogTargets');
const { standing } = await import('../apps/logTargets');
const { apiOnError } = await import('../apiOnError');
const { flushAudit } = await import('../audit');
const { K, patchOrgOverride, resetConfig, setConfig } = await import('../config');

const ACTOR = 'log-targets-int-test', pg = intPg(4), URL_ = 'https://1.1.1.1/in?key=in-the-url', TOKEN = 'Bearer the-token';
let org = '', other = '', host = '', auth: Record<string, unknown> = {};
const api = new Hono<{ Variables: { auth: any } }>();
api.use('*', async (c, next) => { c.set('auth', { orgId: org, role: 'org', userId: null, apiKeyId: null, ...auth }); await next(); });
api.route('/log-targets', appLogTargetsRoute).route('/', appsRoute);
api.onError(apiOnError);
const raw = (method: string, path: string, body?: unknown) => api.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const call = async (method: string, path: string, body?: unknown) => { const r = await raw(method, path, body); return { status: r.status, body: await r.json() as any }; };
const make = (more: object = {}) => call('POST', '/log-targets', { format: 'jsonl', url: URL_, headers: { authorization: TOKEN }, ...more });
const code = async (p: Promise<{ status: number; body: any }>) => { const { status, body } = await p; return [status, body.code]; };
const list = async () => (await call('GET', '/log-targets')).body.log_targets as any[];
const revOf = async (id: string) => (await pg`SELECT rev FROM app_log_targets WHERE id = ${id}`)[0]!.rev as number;
const app = async () => (await call('POST', '/', { slug: `lt-${process.pid}-${Math.random().toString(36).slice(2, 8)}`, port: 80 })).body.id as string;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg); host = await makeHost(pg);
  await pg`UPDATE hosts SET public_ip = '8.8.4.4' WHERE id = ${host}`;
  await setConfig(K.APPS_ENABLED, true, ACTOR);
  for (const o of [org, other]) await patchOrgOverride(o, { set: { apps: 50 } }, ACTOR);
});
const clear = async () => { for (const o of [org, other]) for (const t of ['app_log_targets', 'app_log_target_state', 'apps']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${o}`; };
beforeEach(async () => { auth = {}; process.env.PT_TELEMETRY_WRITE_URL = 'http://nobody.invalid'; if (DB_READY) await clear(); });
afterAll(async () => {
  if (DB_READY) {
    await clear();
    await resetConfig(K.APPS_ENABLED, ACTOR).catch(() => {});
    for (const o of [org, other]) { await patchOrgOverride(o, { unset: ['apps'] }, ACTOR).catch(() => {}); await cleanupOrg(pg, o); }
    await pg`DELETE FROM hosts WHERE id = ${host}`;
  }
  await pg.end();
});

const FRESH = { status: 'no_data', since: null, http_status: null, error: null, last_sent_at: null, sent_lines: 0, sent_bytes: 0, dropped_lines: 0, waiting_bytes: 0, oldest_waiting_at: null };

dbTest('a target is made, listed, changed and deleted, and nothing shows its address or token, the audit log included', async () => {
  const made = await make();
  expect(made).toEqual({ status: 201, body: { id: expect.stringMatching(/^alt_/), format: 'jsonl', host: '1.1.1.1', header_names: ['authorization'], app_id: null, ...FRESH, created_at: expect.any(String), updated_at: expect.any(String) } });
  const { id } = made.body;
  expect((await call('GET', '/log-targets')).body).toEqual({ log_targets: [made.body], limit: 3 });
  const changed = await call('PATCH', `/log-targets/${id}`, { url: 'https://1.0.0.1/', headers: { 'x-key': 'another-secret' } });
  expect(changed).toMatchObject({ status: 200, body: { id, host: '1.0.0.1', header_names: ['x-key'] } });
  const [row] = await pg`SELECT * FROM app_log_targets WHERE id = ${id}`;
  expect(row!.rev).toBeGreaterThan(1);
  expect(await call('DELETE', `/log-targets/${id}`)).toEqual({ status: 200, body: { ok: true } });
  expect(await list()).toEqual([]);
  await flushAudit();
  const audit = await pg`SELECT action, metadata FROM audit_events WHERE resource_id = ${id} ORDER BY created_at`;
  expect(audit.map((a) => a.action)).toEqual(['app.log_target.create', 'app.log_target.update', 'app.log_target.delete']);
  const shown = JSON.stringify([made, changed, row, audit]);
  expect(['the-token', 'in-the-url', 'another-secret'].filter((s) => shown.includes(s))).toEqual([]);
});

dbTest('an address nothing can be sent to is refused at once, and in words that say why', async () => {
  const no = async (url: string, format = 'jsonl') => { const r = await make({ url, format }); return [r.status, r.body.code, r.body.error]; };
  for (const [url, says] of [['http://1.1.1.1/', 'https'], ['https://1.1.1.1:8443/', '443'], ['https://me:pw@1.1.1.1/', 'header'], ['logs', 'not a URL']]) expect(await no(url!)).toEqual([400, 'bad_url', expect.stringContaining(says!)]);
  // Ours by name.
  for (const url of ['https://collector.apps.platinum.dev/', 'https://platinum.dev/', 'https://api.platinum.dev./x']) expect(await no(url)).toEqual([400, 'bad_url', expect.stringContaining('a collector that runs as an app or a sandbox here cannot receive them yet')]);
  // A name that is not there, a private address, one of our hosts: one answer, which says all three.
  const words = await Promise.all(['https://nothing-here.invalid/', 'https://127.0.0.1/', 'https://10.0.0.8/', 'https://[::ffff:169.254.169.254]/', 'https://8.8.4.4/', 'https://[::ffff:8.8.4.4]/'].map((u) => no(u)));
  expect(new Set(words.map((w) => JSON.stringify(w))).size).toBe(1);
  expect(words[0]).toEqual([400, 'bad_url', expect.stringMatching(/not found.*private.*app or a sandbox that runs here/)]);
  expect(await list()).toEqual([]);
});

dbTest('OTLP without a path goes to /v1/logs, and any other address stays as it is', async () => {
  const { openTo } = await import('../apps/logTargets');
  const kept = async (format: string, url: string) => {
    const { id } = (await make({ format, url })).body, [t] = await pg`SELECT id, org_id, secret_enc FROM app_log_targets WHERE id = ${id}`;
    await call('DELETE', `/log-targets/${id}`);
    return openTo({ id: t!.id, orgId: t!.org_id, secretEnc: t!.secret_enc });
  };
  expect((await kept('otlp', 'https://1.1.1.1'))!.url).toBe('https://1.1.1.1/v1/logs');
  expect((await kept('otlp', 'https://1.1.1.1/otlp/v1/logs?a=1#x'))!.url).toBe('https://1.1.1.1/otlp/v1/logs?a=1');
  expect(await kept('jsonl', 'https://1.1.1.1')).toEqual({ url: 'https://1.1.1.1/', headers: { authorization: TOKEN } });
});

dbTest('headers of the request itself, or that say who calls, are refused by name, and no value is in the answer', async () => {
  for (const headers of [{ Host: 'a-value' }, { 'x-forwarded-for': 'a-value' }, { 'Content-Type': 'a-value' }, { 'a b': 'a-value' }, { a: 'a-value\r\nb: c' }, { a: 'a-value ' }, { A: 'a-value', a: 'a-value' }, Object.fromEntries('abcdef'.split('').map((k) => [k, 'a-value']))]) {
    const r = await make({ headers });
    expect([r.status, JSON.stringify(r.body).includes('a-value')]).toEqual([400, false]);
  }
  expect((await make({ header: {} })).status).toBe(400);
});

dbTest('a new address needs the headers again, or a token could be sent to a place its owner never named', async () => {
  const { id } = (await make()).body;
  const r = await call('PATCH', `/log-targets/${id}`, { url: 'https://1.0.0.1/' });
  expect([r.status, r.body.code, r.body.error.includes('authorization')]).toEqual([400, 'headers_required', true]);
  expect((await list())[0].host).toBe('1.1.1.1');
  // Headers alone: the address stays.
  expect((await call('PATCH', `/log-targets/${id}`, { headers: {} })).body).toMatchObject({ host: '1.1.1.1', header_names: [] });
  expect((await call('PATCH', `/log-targets/${id}`, { url: 'https://1.0.0.1/' })).body.host).toBe('1.0.0.1');
  expect(await code(call('PATCH', `/log-targets/${id}`, {}))).toEqual([400, 'bad_request']);
  expect((await call('PATCH', `/log-targets/${id}`, { format: 'otlp' })).status).toBe(400);
});

dbTest('each change has a number of its own, also in a database that was put back to before some of them', async () => {
  const { id } = (await make()).body, made = await revOf(id), change = async () => { await call('PATCH', `/log-targets/${id}`, { resume: true }); return revOf(id); };
  const before = [await change(), await change(), await change()];
  expect(new Set(before).size).toBe(3);
  await pg`UPDATE app_log_targets SET rev = ${made} WHERE id = ${id}`;
  // The clock is behind three changes at one moment by two seconds.
  await Bun.sleep(3_000);
  expect(before).not.toContain(await change());
  // Changes that come faster than the clock count on.
  await pg`UPDATE app_log_targets SET rev = ${before[0]! + 500} WHERE id = ${id}`;
  expect(await change()).toBe(before[0]! + 501);
});

dbTest('three for an organization, also when they are made at the same moment', async () => {
  const all = await Promise.all(Array.from({ length: 6 }, () => make()));
  expect(all.map((r) => r.status).sort()).toEqual([201, 201, 201, 409, 409, 409]);
  expect(all.find((r) => r.status === 409)!.body.code).toBe('log_target_limit');
  await call('DELETE', `/log-targets/${(await list())[1].id}`);
  expect((await make()).status).toBe(201);
  auth = { orgId: other };
  expect((await make()).status).toBe(201);
});

dbTest('another organization, a member, a limited key and an OAuth app cannot change one', async () => {
  const { id } = (await make()).body;
  const changes: [string, string, object?][] = [['POST', '/log-targets', { format: 'jsonl', url: URL_ }], ['PATCH', `/log-targets/${id}`, { resume: true }], ['POST', `/log-targets/${id}/test`], ['DELETE', `/log-targets/${id}`]];
  for (const [who, status] of [[{ orgRole: 'member' }, 403], [{ scopes: ['apps:write'] }, 403], [{ oauth: { clientId: 'x' }, scopes: ['*'] }, 403]] as const) {
    auth = who;
    expect(await Promise.all(changes.map(async ([m, p, b]) => (await raw(m, p, b)).status))).toEqual(changes.map(() => status));
    expect((await list()).map((t) => t.id)).toEqual([id]);
  }
  auth = { orgId: other };
  expect(await Promise.all(changes.slice(1).map(async ([m, p, b]) => (await raw(m, p, b)).status))).toEqual([404, 404, 404]);
  expect(await list()).toEqual([]);
  auth = { orgRole: 'admin' };
  expect((await call('PATCH', `/log-targets/${id}`, { resume: true })).status).toBe(200);
});

dbTest('one of a single app goes with the app, one of all stays; an app of others, or that is gone, cannot be named', async () => {
  const a = await app(), b = await app();
  const [mine, all, bs] = [(await make({ app_id: a })).body, (await make()).body, (await make({ app_id: b })).body];
  expect([mine.app_id, all.app_id]).toEqual([a, null]);
  expect((await call('DELETE', `/${a}`)).status).toBe(200);
  expect((await list()).map((t) => t.id)).toEqual([all.id, bs.id]);
  expect(await code(make({ app_id: a }))).toEqual([404, 'not_found']);
  auth = { orgId: other };
  expect(await code(make({ app_id: b }))).toEqual([404, 'not_found']);
});

dbTest('an app deleted while a target of it is made leaves none behind', async () => {
  for (let i = 0; i < 5; i++) {
    const a = await app();
    await Promise.all([make({ app_id: a }), Bun.sleep(i * 2).then(() => call('DELETE', `/${a}`))]);
    expect(await list()).toEqual([]);
  }
});

dbTest('what an app prints arrives at the address that was named here, with its headers', async () => {
  const { LOG_TARGETS, LogExport } = await import('../telemetry/logExport'), { feedTargets, keepStates } = await import('../apps/logTargets');
  const dir = mkdtempSync(join(tmpdir(), 'apitargets-')), got: [string, string | null, string][] = [];
  const x = new LogExport({ dir: join(dir, 'export'), stateDir: dir, box: 'box1', queue: { free: async () => 1e12 }, post: async (url, init) => {
    got.push([url, new Headers(init.headers).get('authorization'), JSON.parse(Buffer.from(Bun.gunzipSync(init.body as Uint8Array<ArrayBuffer>)).toString()).message]); return new Response('');
  } });
  try {
    const { id } = (await make()).body, round = () => feedTargets((async (route: string, what: any) => (route === LOG_TARGETS ? x.feed(what) : x.told(what))) as any);
    await round();
    x.take([{ org_id: org, app_id: 'app_1', ts: '2026-12-28T10:00:00.123Z', sandbox_id: 'sbx_1', boot: 'b1', pos: 0, release: 7, source: 'app', level: 'info', line: 'hello' }]);
    await x.tick(); await Bun.sleep(50);
    expect(got).toEqual([[URL_, TOKEN, 'hello']]);
    await keepStates((await round()).answer);
    expect((await list())[0]).toMatchObject({ id, status: 'ok', http_status: 200, sent_lines: 1, waiting_bytes: 0 });
  } finally { await x.stop(); rmSync(dir, { recursive: true, force: true }); }
});

dbTest('how it does is of its newest change, over all boxes', async () => {
  const { id } = (await make()).body, now = Date.now();
  await pg`UPDATE app_log_targets SET updated_at = now() - interval '9 days' WHERE id = ${id}`;
  const say = (box: string, status: string, o: { rev?: number; since?: number; sent?: number; seen?: number; http?: number } = {}) => pg`INSERT INTO app_log_target_state (target_id, box, org_id, rev, status, since, http_status, sent_at, sent_lines, sent_bytes, seen_at)
    VALUES (${id}, ${box}, ${org}, ${o.rev ?? 1}, ${status}, ${new Date(now - (o.since ?? 0) * 60_000)}, ${o.http ?? 200}, ${o.sent === undefined ? null : new Date(now - o.sent * 60_000)}, 5, 50, ${new Date(now - (o.seen ?? 0) * 60_000)}) ON CONFLICT (target_id, box) DO UPDATE SET status = excluded.status, rev = excluded.rev, since = excluded.since`;
  const how = async () => { const [t] = await list(); return [t.status, t.http_status, t.sent_lines]; };
  await say('a', 'ok', { sent: 3 });
  expect(await how()).toEqual(['ok', 200, 5]);
  await say('b', 'failing', { since: 2, http: 401 });
  expect(await how()).toEqual(['failing', 401, 10]);
  // The other box took over since, and gets through.
  await say('c', 'ok', { sent: 1 });
  expect(await how()).toEqual(['ok', 200, 15]);
  await say('d', 'off', { since: 60, http: 403 });
  expect(await how()).toEqual(['off', 403, 20]);
  // Changed: what was said before is of the target as it was, but what was sent stays sent.
  await call('PATCH', `/log-targets/${id}`, { resume: true });
  expect(await how()).toEqual(['no_data', null, 20]);
  await say('a', 'failing', { rev: await revOf(id), http: 500 });
  expect((await how())[0]).toBe('failing');
  // A box that is silent for long says nothing of now.
  expect(standing({ rev: 1, updatedAt: new Date(now) }, [{ rev: 1, status: 'failing', seenAt: new Date(now - 30 * 60_000), since: new Date(now), sentLines: 0, sentBytes: 0, droppedLines: 0, waitingBytes: 0 } as any]).status).toBe('no_data');
});

dbTest('a database that was put back: a change that counts to the number of one that was off is not off', async () => {
  const { keepStates, targetList } = await import('../apps/logTargets'), { id } = (await make()).body, ahead = 2_000_000_000, day = 24 * 3600_000;
  const off = async () => (await targetList()).targets.find((t) => t.id === id)!.off;
  await pg`UPDATE app_log_targets SET rev = ${ahead + 1}, updated_at = now() - interval '5 days' WHERE id = ${id}`;
  await keepStates({ box: 'box1', need: [], ticket: '', states: [{ target: id, org, rev: ahead + 1, status: 'off', since: new Date(Date.now() - day).toISOString(), http_status: 503, error: null, sent_at: null, sent_lines: 0, sent_bytes: 0, dropped_lines: 3, waiting_bytes: 0, oldest_at: null }] });
  expect([(await list())[0].status, !!await off()]).toEqual(['off', true]);
  await pg`UPDATE app_log_targets SET rev = ${ahead}, updated_at = now() - interval '6 days' WHERE id = ${id}`;
  const { body } = await call('PATCH', `/log-targets/${id}`, { resume: true });
  expect([await revOf(id), body.status, await off()]).toEqual([ahead + 1, 'no_data', null]);
});

dbTest('a test line goes to a target that was made or changed a moment ago, or is off, and by no other way than the lines do', async () => {
  const { LOG_TARGETS, LOG_TARGET_TEST, LogExport } = await import('../telemetry/logExport'), { keepStates, tryTarget } = await import('../apps/logTargets');
  const dir = mkdtempSync(join(tmpdir(), 'apitargets-')), got: string[] = [];
  const x = new LogExport({ dir: join(dir, 'export'), stateDir: dir, box: 'box1', post: async (url) => { got.push(url); return new Response(''); } });
  const say = (async (route: string, what: any) => JSON.parse(JSON.stringify(route === LOG_TARGETS ? await x.feed(what) : route === LOG_TARGET_TEST ? await x.test(what) : (x.told(what), {})))) as any;
  try {
    const { id } = (await make()).body, taken = { ok: true, http_status: 200, error: null }, since = () => new Date().toISOString();
    expect(await tryTarget({ id, rev: 1 }, say)).toEqual(taken);
    expect((await call('PATCH', `/log-targets/${id}`, { url: `${URL_}2`, headers: {} })).status).toBe(200);
    // As it was before the change.
    await expect(tryTarget({ id, rev: 1 }, say)).rejects.toThrow();
    const rev = await revOf(id);
    expect(await tryTarget({ id, rev }, say)).toEqual(taken);
    await keepStates({ box: 'gone', need: [], ticket: '', states: [{ target: id, org, rev, status: 'off', since: since(), http_status: 404, error: null, sent_at: null, sent_lines: 0, sent_bytes: 0, dropped_lines: 3, waiting_bytes: 0, oldest_at: null }] });
    expect(await tryTarget({ id, rev }, say)).toEqual(taken);
    expect(got).toEqual([URL_, `${URL_}2`, `${URL_}2`]);
    // Still off once the box that found it out is gone.
    await pg`DELETE FROM app_log_target_state WHERE target_id = ${id} AND box = 'gone'`;
    expect((await list())[0]).toMatchObject({ id, status: 'off', http_status: 404, dropped_lines: 0 });
  } finally { await x.stop(); rmSync(dir, { recursive: true, force: true }); }
});

dbTest('a test line without the telemetry process says so, and is paced; without a store there are no targets', async () => {
  const { id } = (await make()).body;
  const all = await Promise.all(Array.from({ length: 7 }, () => raw('POST', `/log-targets/${id}/test`)));
  expect(all.map((r) => r.status).sort()).toEqual([429, 429, 503, 503, 503, 503, 503]);
  expect(all.find((r) => r.status === 429)!.headers.get('retry-after')).toMatch(/^\d+$/);
  delete process.env.PT_TELEMETRY_WRITE_URL;
  expect(await code(call('GET', '/log-targets'))).toEqual([404, 'telemetry_off']);
});

dbTest('an organization without Apps sees no such route', async () => {
  await patchOrgOverride(org, { unset: ['apps'] }, ACTOR);
  try { expect((await call('GET', '/log-targets')).status).toBe(404); }
  finally { await patchOrgOverride(org, { set: { apps: 50 } }, ACTOR); }
});
