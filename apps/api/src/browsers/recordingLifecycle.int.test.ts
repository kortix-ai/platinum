// record: true across a browser's life, against real Postgres: a create puts the recorder in the
// guest (settings, then program, moved into place as root) and waits for it to record before the
// browser is handed out, and fails, cleaned up, when it does not start; a create without it touches
// nothing; without object storage it is refused before anything is made. A pause holds the recorder
// so its recording ends, reads the chunks out, then pauses (and releases the hold if the pause
// fails); a delete does the same and ends what is still open as deleted. A handoff with block "all"
// holds the recorder before the person gets the link and releases it when it ends; one that cannot
// hold it is not started. A resume removes a pause's hold left in the guest. A viewport is kept,
// returned, and sizes the window the guest's Chromium starts with; headful or out of bounds is a 400
// before anything exists. The sandbox layer is faked at internalRequest, the guest at invmAgent.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { BROWSER_TEMPLATE } from './image';
import { HOLDS_DIR, REC_CONFIG_FILE, REC_JS, REC_JS_FILE } from './recordingGuest';
import { HEADLESS_FRAME_HEIGHT } from './fingerprint';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
process.env.EDGE_HMAC_SECRET ??= 'rec-life-test-' + 'x'.repeat(40);

const pg = intPg();
const steps: { op: string; args?: string[]; path?: string; body?: string }[] = [];
let readyExit = 0, holdExit = 0, pauseStatus = 200;
let lastCreate: any = null;
const guest = new Map<string, Uint8Array>();

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    if (method === 'POST' && path === '/') {
      lastCreate = body;
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = ${pg.json([3000])},
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })} WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/pause')) {
      steps.push({ op: 'pause' });
      if (pauseStatus >= 400) return { status: pauseStatus, body: { error: 'host refused', code: 'host_error' } };
      await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: 'stopped' } };
    }
    if (method === 'POST' && path.endsWith('/resume')) {
      steps.push({ op: 'resume' });
      await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: 'running' } };
    }
    if (method === 'DELETE' && !path.includes('/expose/')) {
      steps.push({ op: 'delete' });
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (_sid: string, cmd: string[]) => {
    const script = cmd[2] ?? '';
    // args: [until, reason, nonce]
    if (cmd[3] === 'recording-hold') { steps.push({ op: 'hold', args: cmd.slice(5, 8) }); return { ok: true, exit_code: holdExit, stdout: '' }; }
    if (cmd[3] === 'recording-release') { steps.push({ op: 'release', args: cmd.slice(4) }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[3] === 'recording-resume') { steps.push({ op: 'release-pause', args: cmd.slice(4) }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[3] === 'recording-read') {
      const b = guest.get(cmd[4]!);
      if (!b) return { ok: true, exit_code: 1, stdout: '' };
      guest.set(cmd[5]!, b);
      return { ok: true, exit_code: 0, stdout: '' };
    }
    if (script.includes('/var/lib/pt-recorder') && script.includes('chown -h 64999:64999')) { steps.push({ op: 'prepare-dir' }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (script.includes(`mv -f ${REC_JS_FILE}.new ${REC_JS_FILE}`)) { steps.push({ op: 'place', body: script }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (script.includes('/var/lib/pt-recorder/.ready')) { steps.push({ op: 'ready' }); return { ok: true, exit_code: readyExit, stdout: '' }; }
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/155"}\n' };
  },
  writeFile: async (_sid: string, path: string, body: Uint8Array) => { steps.push({ op: 'write', path, body: new TextDecoder().decode(body) }); },
  listDir: async (_sid: string, path: string) => {
    const pre = path + '/';
    const names = new Map<string, { size: number; is_dir: boolean }>();
    for (const [p, b] of guest) { if (!p.startsWith(pre)) continue; const rest = p.slice(pre.length), i = rest.indexOf('/'); names.set(i < 0 ? rest : rest.slice(0, i), { size: i < 0 ? b.length : 0, is_dir: i >= 0 }); }
    steps.push({ op: 'list' });
    return names.size ? { ok: true, entries: [...names].map(([name, e]) => ({ name, size: e.size, mode: 0o600, is_dir: e.is_dir })) } : { ok: false };
  },
  readFileStream: async (_sid: string, path: string) => {
    const b = guest.get(path)!;
    return { size: b.length, mode: 0o600, body: new Response(b).body!, stream: null, returned: b.length, eof: true };
  },
  deletePath: async (_sid: string, path: string, recurse = false) => { for (const p of [...guest.keys()]) if (p === path || (recurse && p.startsWith(path + '/'))) guest.delete(p); return { ok: true }; },
}));
mock.module('../api/templates', () => ({ templatesRoute: new Hono() }));

const { memoryRecordingStore, setRecordingStoreForTests } = await import('./recordingStore');
setRecordingStoreForTests(memoryRecordingStore());
const { browsersRoute, browsersGate } = await import('../api/browsers');
const { startHandoff, completeHandoff } = await import('./live');
const { BrowserError } = await import('./service');
const { K, loadConfig, setConfig } = await import('../config');

let org = '', templateId = '';
const auth = () => ({ orgId: org, apiKeyId: null, role: 'org' } as any);
const call = async (method: string, path: string, body?: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
};
const ops = () => steps.map((s) => s.op);
const reset = () => { steps.length = 0; readyExit = 0; holdExit = 0; pauseStatus = 200; guest.clear(); };

/** The recorder leaves a finished recording in the guest, as a hold makes it. */
function finished(reason: string) {
  const id = `${Date.now()}-${randomBytes(2).toString('hex')}`;
  const chunk = randomBytes(4000);
  guest.set(`/var/lib/pt-recorder/${id}/meta.json`, Buffer.from(JSON.stringify({ v: 1, id, at: Date.now(), started_at: Date.now() - 5000, ended_at: Date.now(), end_reason: reason, width: 1280, height: 720, chunks: 1, bytes: chunk.length })));
  guest.set(`/var/lib/pt-recorder/${id}/000000.m4s`, chunk);
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'recordingLifecycle.int.test');
  await loadConfig();
});
afterAll(async () => {
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'recordingLifecycle.int.test');
  await pg`DELETE FROM volume_billing_interval_closes WHERE interval_id IN (SELECT id FROM volume_billing_intervals WHERE org_id = ${org})`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await pg`DELETE FROM browser_recording_chunks WHERE recording_id IN (SELECT id FROM browser_recordings WHERE org_id = ${org})`;
  await pg`DELETE FROM browser_recordings WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key LIKE 'browser.handoff.%' AND value->>'org_id' = ${org}`;
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  setRecordingStoreForTests(undefined);
});

dbTest('record: true puts the recorder in before the browser is handed out; without it nothing is written', async () => {
  reset();
  const r = await call('POST', '/v1/browsers', { record: true });
  expect(r.status).toBe(201);
  expect(r.body.record).toBe(true);
  expect(ops()).toEqual(['prepare-dir', 'write', 'write', 'place', 'ready']);
  const [cfg, js] = steps.filter((s) => s.op === 'write');
  expect(cfg!.path).toBe(`${REC_CONFIG_FILE}.new`);
  expect(JSON.parse(cfg!.body!)).toMatchObject({ dir: '/var/lib/pt-recorder', holdsDir: HOLDS_DIR, maxFps: 5, maxWidth: 1280, maxHeight: 800, maxSegmentMs: 240 * 60_000 });
  expect(JSON.parse(cfg!.body!).restricted).toBeUndefined();
  const [lim] = await pg`SELECT recording_limits FROM browsers WHERE id = ${r.body.id}`;
  expect(lim.recording_limits).toEqual({ maxSegmentMs: 240 * 60_000, maxSegmentBytes: 1024 * 1024 * 1024 });
  expect(js!.path).toBe(`${REC_JS_FILE}.new`);
  expect(js!.body).toBe(REC_JS);
  expect(steps.find((s) => s.op === 'place')!.body).toContain('chown root:root');
  const [row] = await pg`SELECT record FROM browsers WHERE id = ${r.body.id}`;
  expect(row.record).toBe(true);
  expect((await call('GET', `/v1/browsers/${r.body.id}`)).body.record).toBe(true);

  reset();
  const plain = await call('POST', '/v1/browsers', {});
  expect(plain.status).toBe(201);
  expect(plain.body.record).toBe(false);
  expect(ops()).toEqual([]);
  expect((await call('POST', '/v1/browsers', { record: 'yes' })).status).toBe(400);
});

dbTest('a recorder that does not start fails the create, cleaned up; no object storage refuses it before anything exists', async () => {
  reset();
  readyExit = 1;
  const r = await call('POST', '/v1/browsers', { record: true });
  expect(r.status).toBe(500);
  expect(r.body.code).toBe('browser_recording_failed');
  const [b] = await pg`SELECT b.failed_at, s.state FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id WHERE b.org_id = ${org} ORDER BY b.created_at DESC LIMIT 1`;
  expect(b.failed_at).not.toBeNull();
  expect(b.state).toBe('deleted');

  reset();
  setRecordingStoreForTests(null);
  const before = (await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org}`)[0].n;
  const refused = await call('POST', '/v1/browsers', { record: true });
  setRecordingStoreForTests(memoryRecordingStore());
  expect(refused.status).toBe(503);
  expect(refused.body.code).toBe('browser_recording_unavailable');
  expect((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org}`)[0].n).toBe(before);
});

dbTest('a pause ends the recording and reads it out first; a failed pause releases the hold', async () => {
  reset();
  const b = (await call('POST', '/v1/browsers', { record: true })).body;
  steps.length = 0;
  finished('paused');
  expect((await call('POST', `/v1/browsers/${b.id}/pause`)).status).toBe(200);
  expect(ops()[0]).toBe('hold');
  expect(steps[0]!.args![1]).toBe('paused');
  expect(ops().indexOf('pause')).toBeGreaterThan(ops().indexOf('list'));
  const recs = (await call('GET', `/v1/browsers/${b.id}/recordings`)).body.rows;
  expect(recs.map((r: any) => [r.status, r.end_reason, r.size_bytes])).toEqual([['ready', 'paused', 4000]]);
  const one = (await call('GET', `/v1/browsers/${b.id}/recordings/${recs[0].id}`)).body;
  expect(one.url).toContain('.mp4?t=');
  expect(guest.size).toBe(0);

  reset();
  const b2 = (await call('POST', '/v1/browsers', { record: true })).body;
  steps.length = 0;
  pauseStatus = 500;
  expect((await call('POST', `/v1/browsers/${b2.id}/pause`)).status).toBe(500);
  await Bun.sleep(50);
  const hold = steps.find((s) => s.op === 'hold')!, release = steps.find((s) => s.op === 'release')!;
  expect(release.args![0]).toBe(hold.args![2]);
});

dbTest('a delete ends the recording as deleted and reads it out first; it stays readable after the browser is gone', async () => {
  reset();
  const b = (await call('POST', '/v1/browsers', { record: true })).body;
  steps.length = 0;
  finished('deleted');
  expect((await call('DELETE', `/v1/browsers/${b.id}`)).status).toBe(200);
  expect(ops()[0]).toBe('hold');
  expect(steps[0]!.args![1]).toBe('deleted');
  expect(ops().indexOf('delete')).toBeGreaterThan(ops().indexOf('list'));
  const recs = (await call('GET', `/v1/browsers/${b.id}/recordings`)).body.rows;
  expect(recs.map((r: any) => [r.status, r.end_reason])).toEqual([['ready', 'deleted']]);
  expect((await call('DELETE', `/v1/browsers/${b.id}/recordings/${recs[0].id}`)).body).toEqual({ id: recs[0].id, deleted: true });
  expect((await call('GET', `/v1/browsers/${b.id}/recordings/${recs[0].id}`)).status).toBe(404);
});

dbTest('a handoff with block "all" holds the recorder before the person gets the link, and releases it at the end; one it cannot hold is not started', async () => {
  reset();
  const b = (await call('POST', '/v1/browsers', { record: true })).body;
  steps.length = 0;
  const h = await startHandoff(auth(), b.id, { timeout_seconds: 300, block: 'all' });
  const hold = steps.find((s) => s.op === 'hold')!;
  expect(hold.args!.slice(1, 3)).toEqual(['handoff', h.handoff.id]);
  // Held 30 s past the handoff's end, so a guest clock a little behind never lifts it early.
  expect(Number(hold.args![0])).toBe(new Date(h.handoff.expires_at).getTime() + 30_000);
  await completeHandoff(auth(), b.id, 'done');
  await Bun.sleep(50);
  expect(steps.find((s) => s.op === 'release')!.args![0]).toBe(h.handoff.id);

  // block "input": the agent still sees the screen, so the recording does too.
  steps.length = 0;
  await startHandoff(auth(), b.id, { timeout_seconds: 300, block: 'input' });
  expect(ops()).not.toContain('hold');
  await completeHandoff(auth(), b.id, 'done');

  steps.length = 0;
  holdExit = 1;
  const e = await startHandoff(auth(), b.id, { timeout_seconds: 300, block: 'all' }).then(() => null, (x) => x);
  expect(e).toBeInstanceOf(BrowserError);
  expect(e.code).toBe('browser_recording_hold_failed');
  const [state] = await pg`SELECT value FROM region_state WHERE key = ${`browser.handoff.${b.sandbox_id}`}`;
  expect(state.value.status).toBe('failed');
});

dbTest('a resume of a recorded browser removes the pause\'s hold, so it records again at once; an unrecorded one is left alone', async () => {
  reset();
  const b = (await call('POST', '/v1/browsers', { record: true })).body;
  finished('paused');
  expect((await call('POST', `/v1/browsers/${b.id}/pause`)).status).toBe(200);
  steps.length = 0;
  const r = await call('POST', `/v1/browsers/${b.id}/resume`);
  expect(r.status).toBe(200);
  expect(ops()).toEqual(['resume', 'release-pause']);
  expect(steps[1]!.args).toEqual([HOLDS_DIR]);

  reset();
  const plain = (await call('POST', '/v1/browsers', {})).body;
  expect((await call('POST', `/v1/browsers/${plain.id}/pause`)).status).toBe(200);
  steps.length = 0;
  expect((await call('POST', `/v1/browsers/${plain.id}/resume`)).status).toBe(200);
  expect(ops()).toEqual(['resume']);
});

dbTest('a viewport is kept, returned, and sizes the window Chromium starts with; headful or out of bounds is refused before anything exists', async () => {
  reset();
  const r = await call('POST', '/v1/browsers', { viewport: { width: 1280, height: 720 } });
  expect(r.status).toBe(201);
  expect(r.body.viewport).toEqual({ width: 1280, height: 720 });
  expect((await call('GET', `/v1/browsers/${r.body.id}`)).body.viewport).toEqual({ width: 1280, height: 720 });
  const env = lastCreate.envVars;
  expect(env.PT_BROWSER_WINDOW).toBe(`1280,${720 + HEADLESS_FRAME_HEIGHT}`);
  const [, sw, sh, top, bottom] = /^\{0,0 (\d+)x(\d+) workAreaTop=(\d+) workAreaBottom=(\d+)\}$/.exec(env.PT_BROWSER_SCREEN)!.map(Number);
  expect(sw).toBeGreaterThanOrEqual(1280);
  expect(sh - top - bottom).toBeGreaterThanOrEqual(720 + HEADLESS_FRAME_HEIGHT);
  // The whole fingerprint the CDP proxy reads carries the same window.
  expect(JSON.parse(Buffer.from(env.PT_BROWSER_FP, 'base64').toString()).window).toEqual({ width: 1280, height: 720 + HEADLESS_FRAME_HEIGHT });
  expect((await call('POST', '/v1/browsers', {})).body.viewport).toBeNull();

  // fingerprint: false: the window, on a screen exactly its size; nothing else of a fingerprint.
  const bare = await call('POST', '/v1/browsers', { viewport: { width: 1024, height: 640 }, fingerprint: false });
  expect(bare.status).toBe(201);
  expect(lastCreate.envVars.PT_BROWSER_WINDOW).toBe(`1024,${640 + HEADLESS_FRAME_HEIGHT}`);
  expect(lastCreate.envVars.PT_BROWSER_SCREEN).toBe(`{0,0 1024x${640 + HEADLESS_FRAME_HEIGHT} workAreaTop=0 workAreaBottom=0}`);
  expect(lastCreate.envVars.PT_BROWSER_FP).toBeUndefined();

  const before = (await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org}`)[0].n;
  for (const [body, says] of [
    [{ viewport: { width: 1280, height: 720 }, headful: true }, 'headless'],
    [{ viewport: { width: 390, height: 844 } }, 'viewport.width'],
    [{ viewport: { width: 1280, height: 2000 } }, 'viewport.height'],
    [{ viewport: { width: 1280 } }, 'viewport'],
    [{ viewport: { width: 1280, height: 720, scale: 2 } }, 'viewport'],
  ] as const) {
    const bad = await call('POST', '/v1/browsers', body);
    expect([bad.status, bad.body.code]).toEqual([400, 'bad_request']);
    expect(bad.body.error).toContain(says);
  }
  expect((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org}`)[0].n).toBe(before);
});

dbTest('a pause and a resume during a block "all" handoff never lift its hold: the resume holds it again before it lifts the pause\'s', async () => {
  reset();
  const b = (await call('POST', '/v1/browsers', { record: true })).body;
  steps.length = 0;
  const h = await startHandoff(auth(), b.id, { timeout_seconds: 300, block: 'all' });
  finished('handoff');
  // The pause's hold is a file of its own: the handoff's stays, and a failed pause releases only the pause's.
  pauseStatus = 500;
  expect((await call('POST', `/v1/browsers/${b.id}/pause`)).status).toBe(500);
  await Bun.sleep(50);
  const pauseHold = steps.filter((s) => s.op === 'hold').at(-1)!;
  expect(pauseHold.args![1]).toBe('paused');
  expect(steps.filter((s) => s.op === 'release').map((s) => s.args![0])).toEqual([pauseHold.args![2]]);
  pauseStatus = 200;
  expect((await call('POST', `/v1/browsers/${b.id}/pause`)).status).toBe(200);
  steps.length = 0;
  expect((await call('POST', `/v1/browsers/${b.id}/resume`)).status).toBe(200);
  // Resumed: the handoff's hold written again first, then the pauses' lifted; the handoff's never released.
  expect(ops()).toEqual(['resume', 'hold', 'release-pause']);
  expect(steps[1]!.args!.slice(1, 3)).toEqual(['handoff', h.handoff.id]);
  expect(Number(steps[1]!.args![0])).toBe(new Date(h.handoff.expires_at).getTime() + 30_000);
  expect(steps.some((s) => s.op === 'release' && s.args![0] === h.handoff.id)).toBe(false);
  // A hold the guest does not acknowledge leaves the pause's in place (it runs out by itself).
  await call('POST', `/v1/browsers/${b.id}/pause`);
  steps.length = 0;
  holdExit = 1;
  expect((await call('POST', `/v1/browsers/${b.id}/resume`)).status).toBe(200);
  expect(ops()).toEqual(['resume', 'hold']);
  holdExit = 0;
  await completeHandoff(auth(), b.id, 'done');
});
