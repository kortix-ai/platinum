// Live links and the handoff, against real Postgres: POST /v1/browsers/:id/live-url (TTL, mode,
// org scoping), what the control plane does with the link's token at the upgrade (signature,
// host, revocation, rotate, expiry), and the handoff's life (start, one at a time, GET, the
// agent's gate, complete by the API or by the link's page, timeout, audit). The sandbox layer is
// faked at internalRequest, the guest at execInvm.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE, HEADFUL_TEMPLATE } from '../browsers/image';
import { ulid } from 'ulid';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
const gen = new Map<string, number>();
// Sandboxes resumed through the sandbox layer.
const resumes: string[] = [];

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    const exposures = (sid: string) => pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: gen.get(sid) ?? 0 } } });
    if (method === 'POST' && path === '/') {
      // A real sandbox id: its preview host names it as `3000-<lowercase ulid>`.
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { id: `sbx_${ulid()}`, state: 'running' });
      gen.set(id, 0);
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb, metadata = ${exposures(id)} WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    // Rotate: the unexpose bumps the port's generation, the expose after it mints at the new one.
    const m = /^\/(sbx_[^/]+)\/expose(?:\/3000)?$/.exec(path);
    if (m && method === 'DELETE') {
      gen.set(m[1]!, (gen.get(m[1]!) ?? 0) + 1);
      await pg`UPDATE sandboxes SET exposed_ports = '[]'::jsonb,
                 metadata = metadata || ${pg.json({ revoked_generations: { 3000: gen.get(m[1]!) } })} WHERE id = ${m[1]!}`;
      return { status: 200, body: {} };
    }
    if (m && method === 'POST') {
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = metadata || ${pg.json({ exposures: { 3000: { public: false, has_token: true, generation: gen.get(m[1]!) ?? 0 } } })} WHERE id = ${m[1]!}`;
      return { status: 200, body: {} };
    }
    const resume = /^\/(sbx_[^/]+)\/resume$/.exec(path);
    if (resume && method === 'POST') {
      resumes.push(resume[1]!);
      await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${resume[1]!}`;
      return { status: 200, body: { id: resume[1], state: 'running' } };
    }
    if (method === 'DELETE') {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
// Every guest command, and whether the CAPTCHA hold's guest call cannot reach the guest.
const guestCmds: { sid: string; cmd: string[] }[] = [];
let guestDown = false;
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sid: string, cmd: string[]) => {
    guestCmds.push({ sid, cmd });
    if (guestDown && cmd.some((a) => a.includes('captcha-hold'))) throw new Error('host unreachable');
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  writeFile: async () => {},
  deletePath: async () => ({ ok: true }),
}));

const { browsersRoute, browsersGate } = await import('./browsers');
const { browserLiveRoute } = await import('./browserLive');
const { liveUpgrade, cdpMessage, tagCdpSocket, _test } = await import('../browsers/liveRelay');
const { HANDOFF_SETTLE_MS, mintLiveToken, readLiveToken } = await import('../browsers/live');
const { flushAudit } = await import('../audit');
const { K, loadConfig, setConfig, __setConfigValueForTest } = await import('../config');

let orgA = '', orgB = '', templateId = '';
const call = async (org: string, method: string, path: string, body?: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org', userId: null }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  app.route('/v1/browsers', browserLiveRoute);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
};
/** The upgrade the control plane sees for a CDP URL: its host, its `?t=`. */
const upgrade = (cdpUrl: string, host?: string) => {
  const u = new URL(cdpUrl.replace(/^ws/, 'http'));
  return liveUpgrade(new Request(u.toString(), { headers: { host: host ?? u.host, upgrade: 'websocket' } }));
};
const verdict = (r: unknown) => (r instanceof Response ? r.headers.get('x-pt-edge-verdict') : 'through');
const now = () => Math.floor(Date.now() / 1000);

let browserId = '', sandboxId = '';
beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'browserLive.int.test');
  await loadConfig();
  const r = await call(orgA, 'POST', '/v1/browsers', {});
  expect(r.status).toBe(201);
  browserId = r.body.id;
  sandboxId = r.body.sandbox_id;
});
afterAll(async () => {
  if (!DB_READY) return;
  _test.reset();
  await setConfig(K.BROWSERS_ENABLED, false, 'browserLive.int.test');
  await pg`DELETE FROM region_state WHERE key LIKE 'browser.handoff.%' AND value->>'org_id' IN (${orgA}, ${orgB})`;
  await pg`DELETE FROM token_revocations WHERE token LIKE ${`live:${browserId}:%`}`;
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('live-url: a view link by default, its TTL honoured and bounded; the page carries the CDP URL in its fragment', async () => {
  const r = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { ttl_seconds: 120 });
  expect(r.status).toBe(200);
  expect(r.body.mode).toBe('view');
  expect(r.body.id).toMatch(/^lvl_[0-9A-Z]{26}$/);
  expect(r.body.cdp_url).toMatch(/^wss?:\/\/3000-[a-z0-9]+\..*\?t=lv1\./);
  expect(r.body.url).toBe(`https://platinum.dev/live#${r.body.cdp_url}`);
  const left = (Date.parse(r.body.expires_at) - Date.now()) / 1000;
  expect(left).toBeGreaterThan(110);
  expect(left).toBeLessThanOrEqual(121);
  const claims = readLiveToken(new URL(r.body.cdp_url.replace(/^ws/, 'http')).searchParams.get('t')!)!;
  expect(claims).toMatchObject({ s: sandboxId, b: browserId, o: orgA, m: 'view', k: r.body.id });
  for (const body of [{ ttl_seconds: 59 }, { ttl_seconds: 86401 }, { mode: 'admin' }, { mode: 'view', extra: 1 }]) {
    expect((await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, body)).status).toBe(400);
  }
  const c = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { mode: 'control' });
  expect(c.body.mode).toBe('control');
  expect((Date.parse(c.body.expires_at) - Date.now()) / 1000).toBeGreaterThan(3590);
  // A drive link: its token says drive, and the upgrade takes it as drive (its scope: liveScope.ts POLICIES.drive).
  const d = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { mode: 'drive', ttl_seconds: 900 });
  expect(d.status).toBe(200);
  expect(d.body.mode).toBe('drive');
  const dt = new URL(d.body.cdp_url.replace(/^ws/, 'http')).searchParams.get('t')!;
  expect(readLiveToken(dt)).toMatchObject({ m: 'drive', b: browserId, o: orgA });
  const up = await upgrade(d.body.cdp_url);
  expect(verdict(up)).toBe('through');
  expect((up as { link: { m: string } }).link.m).toBe('drive');
  // A control link's token rewritten to drive no longer verifies.
  const ct = new URL(c.body.cdp_url.replace(/^ws/, 'http')).searchParams.get('t')!;
  const [p, body, sig] = ct.split('.');
  const raised = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), m: 'drive' })).toString('base64url');
  expect(verdict(await upgrade(c.body.cdp_url.replace(ct, `${p}.${raised}.${sig}`)))).toBe('live-bad-token');
});

dbTest('org scoping: another organization cannot mint, revoke, hand off or read the handoff of this browser', async () => {
  expect((await call(orgB, 'POST', `/v1/browsers/${browserId}/live-url`, {})).status).toBe(404);
  expect((await call(orgB, 'DELETE', `/v1/browsers/${browserId}/live-url/lvl_01KX0000000000000000000000`)).status).toBe(404);
  expect((await call(orgB, 'POST', `/v1/browsers/${browserId}/handoff`, {})).status).toBe(404);
  expect((await call(orgB, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {})).status).toBe(404);
  expect((await call(orgB, 'GET', `/v1/browsers/${browserId}`)).status).toBe(404);
});

dbTest('the upgrade: a good link goes on with a preview token of ours; a raised scope, another host or an expired link does not', async () => {
  const r = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { mode: 'view' });
  const ok = await upgrade(r.body.cdp_url);
  expect(verdict(ok)).toBe('through');
  const inner = new URL((ok as { req: Request }).req.url).searchParams.get('t')!;
  expect(inner.startsWith('lv1.')).toBe(false);
  expect(inner.split('.').length).toBe(2);
  expect((ok as { link: { m: string } }).link.m).toBe('view');
  // The client rewrites its token's mode to control: the signature no longer holds.
  const t = new URL(r.body.cdp_url.replace(/^ws/, 'http')).searchParams.get('t')!;
  const [p, body, sig] = t.split('.');
  const raised = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), m: 'control' })).toString('base64url');
  expect(verdict(await upgrade(r.body.cdp_url.replace(t, `${p}.${raised}.${sig}`)))).toBe('live-bad-token');
  // The same token on another sandbox's host, or another port of this one.
  const host = new URL(r.body.cdp_url.replace(/^ws/, 'http')).host;
  expect(verdict(await upgrade(r.body.cdp_url, host.replace(/^3000-[a-z0-9]+/, '3000-0000000000')))).toBe('live-wrong-host');
  expect(verdict(await upgrade(r.body.cdp_url, host.replace(/^3000-/, '8080-')))).toBe('live-wrong-host');
  // Expired: the TTL gates new connections.
  const claims = readLiveToken(t)!;
  const expired = mintLiveToken({ ...claims, x: now() - 1 });
  expect(verdict(await upgrade(r.body.cdp_url.replace(t, expired)))).toBe('live-bad-token');
  // Signed, but for a browser of another organization: no such browser.
  expect(verdict(await upgrade(r.body.cdp_url.replace(t, mintLiveToken({ ...claims, o: orgB }))))).toBe('live-no-browser');
  // Anything that is not a live token is not this module's.
  expect(await upgrade(r.body.cdp_url.replace(t, 'abc.def'))).toBeNull();
});

dbTest('the display stream: a headful browser\'s link opens it on /.pt/screen; a headless one, a preview token or a misspelling do not', async () => {
  const screenOf = (u: string) => { const x = new URL(u); x.pathname = '/.pt/screen'; return x.toString(); };
  // Headless: no stream, and its link's token on the stream's path is refused.
  const plain = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { mode: 'view' });
  expect(plain.status).toBe(200);
  expect(plain.body.screen_url).toBeNull();
  expect(verdict(await upgrade(screenOf(plain.body.cdp_url)))).toBe('live-no-display');
  // The same sandbox on a headful template.
  const headful = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${HEADFUL_TEMPLATE}, org_id = NULL WHERE id = ${headful}`;
  const [{ template_id: was }] = await pg`SELECT template_id FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`UPDATE sandboxes SET template_id = ${headful} WHERE id = ${sandboxId}`;
  try {
    // flags.browser_display_stream off (the default): no stream, and the path refuses the link.
    __setConfigValueForTest(K.BROWSER_DISPLAY_STREAM, false);
    const off = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { mode: 'control' });
    expect(off.status).toBe(200);
    expect(off.body.screen_url).toBeNull();
    expect(verdict(await upgrade(screenOf(off.body.cdp_url)))).toBe('live-screen-off');
    expect(await upgrade(off.body.cdp_url)).toMatchObject({ screen: false, display: false });
    // On for this org only (limits.org_overrides): the stream.
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { browserDisplayStream: true } });
    const r = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { mode: 'control' });
    expect(r.status).toBe(200);
    expect(r.body.screen_url).toBe(screenOf(r.body.cdp_url));
    const ok = await upgrade(r.body.screen_url);
    expect(verdict(ok)).toBe('through');
    expect(ok).toMatchObject({ screen: true, display: true, link: { m: 'control' } });
    expect(new URL((ok as { req: Request }).req.url).pathname).toBe('/.pt/screen');
    // Its CDP link says the browser streams (Platinum.getLiveInfo `screen`).
    expect(await upgrade(r.body.cdp_url)).toMatchObject({ screen: false, display: true });
    // A drive link has no stream (live.ts screenFor): no screen_url, its token refused on the path, and its
    // CDP link says so.
    const drive = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { mode: 'drive' });
    expect(drive.status).toBe(200);
    expect(drive.body.screen_url).toBeNull();
    expect(verdict(await upgrade(screenOf(drive.body.cdp_url)))).toBe('live-screen-drive');
    expect(await upgrade(drive.body.cdp_url)).toMatchObject({ screen: false, display: false, link: { m: 'drive' } });
    // Nor does a control link limited to origins: the display shows every tab and the address bar, its
    // CDP view only the tabs on its origins. Its CDP link says it has none, so its page uses the screencast.
    const limited = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { mode: 'control', allowed_origins: ['https://www.linkedin.com'] });
    expect(limited.status).toBe(200);
    expect(limited.body.screen_url).toBeNull();
    expect(verdict(await upgrade(screenOf(limited.body.cdp_url)))).toBe('live-screen-limited');
    expect(await upgrade(limited.body.cdp_url)).toMatchObject({ screen: false, display: false, link: { m: 'control' } });
    // A view link has it.
    const view = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, { mode: 'view' });
    expect(verdict(await upgrade(view.body.screen_url))).toBe('through');
    // Another spelling of the path with a live token: refused, never sent on as a CDP path.
    for (const p of ['/.pt/screen/', '/.PT/screen', '/x/.pt/screen']) {
      const u = new URL(r.body.screen_url); u.pathname = p;
      expect(verdict(await upgrade(u.toString()))).toBe('live-bad-screen-path');
    }
    // The browser's own CDP URL (a preview token) never opens the stream: in the query or a header.
    const cdp = await call(orgA, 'POST', `/v1/browsers/${browserId}/cdp-url`, {});
    expect(cdp.status).toBe(200);
    expect(verdict(await upgrade(screenOf(cdp.body.cdp_url)))).toBe('live-screen-needs-live-link');
    const bare = new URL(screenOf(cdp.body.cdp_url).replace(/^ws/, 'http'));
    const token = bare.searchParams.get('t')!;
    bare.search = '';
    expect(verdict(await liveUpgrade(new Request(bare.toString(), { headers: { host: bare.host, upgrade: 'websocket', 'x-pt-token': token } }))))
      .toBe('live-screen-needs-live-link');
    // A revoked link's stream is refused like its CDP link.
    expect((await call(orgA, 'DELETE', `/v1/browsers/${browserId}/live-url/${r.body.id}`)).status).toBe(200);
    expect(verdict(await upgrade(r.body.screen_url))).toBe('live-revoked');
  } finally {
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    await pg`UPDATE sandboxes SET template_id = ${was} WHERE id = ${sandboxId}`;
    await pg`DELETE FROM templates WHERE id = ${headful}`;
  }
});

dbTest('revocation: one link by its id, and every link by rotating the CDP URL', async () => {
  const a = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, {});
  const b = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, {});
  const rev = await call(orgA, 'DELETE', `/v1/browsers/${browserId}/live-url/${a.body.id}`);
  expect(rev).toEqual({ status: 200, body: { id: a.body.id, revoked: true } });
  expect(verdict(await upgrade(a.body.cdp_url))).toBe('live-revoked');
  expect(verdict(await upgrade(b.body.cdp_url))).toBe('through');
  expect((await call(orgA, 'DELETE', `/v1/browsers/${browserId}/live-url/not-a-link`)).status).toBe(400);
  const rot = await call(orgA, 'POST', `/v1/browsers/${browserId}/cdp-url`, { rotate: true });
  expect(rot.status).toBe(200);
  expect(verdict(await upgrade(b.body.cdp_url))).toBe('live-rotated');
  // A link minted after the rotate carries the new generation.
  const c = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, {});
  expect(verdict(await upgrade(c.body.cdp_url))).toBe('through');
});

dbTest('handoff: one at a time, shown on GET, the agent is held, and the person\'s Done ends it', async () => {
  _test.reset();
  const h = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { instructions: 'Enter the 2FA code', timeout_seconds: 120 });
  expect(h.status).toBe(200);
  expect(h.body.mode).toBe('control');
  expect(h.body.handoff).toMatchObject({ status: 'active', block: 'input', instructions: 'Enter the 2FA code', ended_at: null });
  expect(Math.abs(Date.parse(h.body.expires_at) - Date.parse(h.body.handoff.expires_at))).toBeLessThan(1000);
  // When its control links take input at the latest: HANDOFF_SETTLE_MS after the row's written_at,
  // the database's clock in the statement after the insert committed (to the microsecond).
  const settle = Date.parse(h.body.handoff.input_at) - Date.parse(h.body.handoff.started_at);
  expect(settle).toBeGreaterThanOrEqual(HANDOFF_SETTLE_MS - 50);
  expect(settle).toBeLessThan(HANDOFF_SETTLE_MS + 2000);
  const [row] = await pg`SELECT value->>'input_at' AS input_at, value->>'written_at' AS written_at FROM region_state WHERE key = ${`browser.handoff.${sandboxId}`}`;
  expect(row.input_at).toBe(h.body.handoff.input_at);
  expect(row.written_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
  expect(Date.parse(row.input_at) - Date.parse(row.written_at)).toBeGreaterThanOrEqual(HANDOFF_SETTLE_MS - 1);
  expect(Date.parse(row.input_at) - Date.parse(row.written_at)).toBeLessThanOrEqual(HANDOFF_SETTLE_MS);
  const again = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, {});
  expect(again.status).toBe(409);
  expect(again.body.code).toBe('handoff_active');
  const got = await call(orgA, 'GET', `/v1/browsers/${browserId}`);
  expect(got.body.handoff).toMatchObject({ id: h.body.handoff.id, status: 'active' });

  // The handoff's link opens (this process reads the handoff first); an agent's socket is gated.
  const up = await upgrade(h.body.cdp_url);
  expect(verdict(up)).toBe('through');
  expect(_test.gates.get(sandboxId)?.id).toBe(h.body.handoff.id);
  const sent: string[] = [], answered: string[] = [];
  const agent: any = { data: { kind: 'sandbox-proxy', sbxId: sandboxId, previewPort: 3000, pendingFromClient: [], pendingBytes: 0,
    upstream: { readyState: 1, bufferedAmount: 0, send: (m: string) => sent.push(m) } }, readyState: 1, send: (m: string) => answered.push(m) };
  await tagCdpSocket(agent.data);
  expect(cdpMessage(agent, JSON.stringify({ id: 1, method: 'Input.dispatchMouseEvent', params: {} }))).toBe(true);
  expect(JSON.parse(answered[0]!).error.message).toContain(`handoff ${h.body.handoff.id}`);

  // The person presses Done on the link's page.
  const person: any = { data: { kind: 'sandbox-proxy', sbxId: sandboxId, previewPort: 3000, pendingFromClient: [], pendingBytes: 0 }, readyState: 1,
    send: (m: string) => answered.push(m), close: () => {}, getBufferedAmount: () => 0 };
  await tagCdpSocket(person.data, (up as { link: any }).link);
  person.data.wrapClient(person);
  cdpMessage(person, JSON.stringify({ id: 5, method: 'Platinum.completeHandoff', params: { result: 'done', note: 'code entered' } }));
  for (let i = 0; i < 50 && !answered.some((m) => JSON.parse(m).id === 5); i++) await Bun.sleep(20);
  expect(JSON.parse(answered.find((m) => JSON.parse(m).id === 5)!).result).toEqual({ id: h.body.handoff.id, status: 'done' });
  expect(_test.gates.has(sandboxId)).toBe(false);
  expect(cdpMessage(agent, JSON.stringify({ id: 2, method: 'Input.dispatchMouseEvent', params: {} }))).toBe(false);

  const after = await call(orgA, 'GET', `/v1/browsers/${browserId}`);
  expect(after.body.handoff).toMatchObject({ id: h.body.handoff.id, status: 'done', note: 'code entered' });
  expect(after.body.handoff.ended_at).not.toBeNull();
  expect(verdict(await upgrade(h.body.cdp_url))).toBe('live-handoff-ended');
  const twice = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
  expect(twice.status).toBe(409);
  expect(twice.body.code).toBe('no_active_handoff');
});

dbTest('handoff mode: a control link unless "drive" is asked for; the drive link is the handoff\'s own, and ends with it', async () => {
  const claims = (url: string) => readLiveToken(new URL(url.replace(/^ws/, 'http')).searchParams.get('t')!)!;
  const start = (body: unknown) => call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, body);
  // Nothing asked: control, as before.
  const plain = await start({ timeout_seconds: 60 });
  expect(plain.status).toBe(200);
  expect(plain.body.mode).toBe('control');
  expect(claims(plain.body.cdp_url)).toMatchObject({ m: 'control', h: plain.body.handoff.id });
  await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
  // A handoff's link acts: view is not one of its modes.
  for (const mode of ['view', 'admin', null]) expect((await start({ mode })).status).toBe(400);
  const h = await start({ mode: 'drive', timeout_seconds: 60 });
  expect(h.status).toBe(200);
  expect(h.body.mode).toBe('drive');
  expect(claims(h.body.cdp_url)).toMatchObject({ m: 'drive', h: h.body.handoff.id, b: browserId, o: orgA });
  await _test.pollOnce();
  const up = await upgrade(h.body.cdp_url) as { link: any };
  expect(verdict(up)).toBe('through');
  expect(up.link).toMatchObject({ m: 'drive', h: h.body.handoff.id });
  // Ended, it opens nothing: a drive link of a handoff lives no longer than a control one.
  await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
  await _test.pollOnce();
  expect(verdict(await upgrade(h.body.cdp_url))).toBe('live-handoff-ended');
  await flushAudit();
  const starts = await pg`SELECT metadata FROM audit_events WHERE org_id = ${orgA} AND action = 'browser.handoff' AND metadata->>'handoff_id' IN (${plain.body.handoff.id}, ${h.body.handoff.id}) ORDER BY created_at`;
  expect(starts.map((r: any) => r.metadata.mode)).toEqual(['control', 'drive']);
});

dbTest('handoff: complete by the API with a result, and a timeout ends one by itself; each is audited', async () => {
  _test.reset();
  const h = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { block: 'all', timeout_seconds: 30 });
  expect(h.body.handoff.block).toBe('all');
  const done = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, { result: 'failed', note: 'no code arrived' });
  expect(done.status).toBe(200);
  expect(done.body.handoff).toMatchObject({ id: h.body.handoff.id, status: 'failed', note: 'no code arrived' });
  for (const body of [{ timeout_seconds: 29 }, { timeout_seconds: 3601 }, { block: 'some' }, { instructions: 'x'.repeat(2001) }]) {
    expect((await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, body)).status).toBe(400);
  }

  const t = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 30 });
  await pg`UPDATE region_state SET value = value || ${pg.json({ expires_at: new Date(Date.now() - 1000).toISOString() })}
           WHERE key = ${`browser.handoff.${sandboxId}`}`;
  const read = await call(orgA, 'GET', `/v1/browsers/${browserId}`);
  expect(read.body.handoff).toMatchObject({ id: t.body.handoff.id, status: 'timeout' });
  // A new one may start once the last has ended.
  const next = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, {});
  expect(next.status).toBe(200);
  // handoff_id ends only that handoff: the one that timed out (t) is not the active one, so the next
  // person's stays; a malformed id is a 400.
  const stale = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, { handoff_id: t.body.handoff.id });
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('no_active_handoff');
  expect((await call(orgA, 'GET', `/v1/browsers/${browserId}`)).body.handoff).toMatchObject({ id: next.body.handoff.id, status: 'active' });
  expect((await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, { handoff_id: 'hnd_x' })).status).toBe(400);
  const own = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, { handoff_id: next.body.handoff.id });
  expect(own.status).toBe(200);
  expect(own.body.handoff).toMatchObject({ id: next.body.handoff.id, status: 'done' });

  await flushAudit();
  const rows = await pg`SELECT action, metadata FROM audit_events WHERE org_id = ${orgA} AND resource_id = ${browserId}
                        AND action LIKE 'browser.%' ORDER BY created_at`;
  const actions = rows.map((r: any) => r.action);
  for (const a of ['browser.live_url', 'browser.live_url_revoke', 'browser.handoff', 'browser.handoff_complete']) expect(actions).toContain(a);
  const ends = rows.filter((r: any) => r.action === 'browser.handoff_complete').map((r: any) => r.metadata.status);
  expect(ends).toEqual(expect.arrayContaining(['done', 'failed', 'timeout']));
  // No audit row carries a token.
  expect(JSON.stringify(rows)).not.toContain('lv1.');
});

dbTest('handoff on a solve_captchas browser: the guest holds its solver (the end and the id) before the link is out; complete and timeout clear only their own hold; a paused browser is resumed first; a guest that cannot take the hold fails the start', async () => {
  const { CAPTCHA_HOLD_FILE, captchaHoldClearCmd, captchaHoldCmd } = await import('../browsers/image');
  const holds = () => guestCmds.filter((g) => g.cmd.includes(CAPTCHA_HOLD_FILE));
  const settle = () => Bun.sleep(100);
  _test.reset();
  try {
    // Without solve_captchas: no guest call for it, and nothing resumed.
    guestCmds.length = 0; resumes.length = 0;
    expect((await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 })).status).toBe(200);
    await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
    await settle();
    expect(holds()).toEqual([]);

    await pg`UPDATE browsers SET solve_captchas = true WHERE id = ${browserId}`;
    guestCmds.length = 0;
    const h = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 });
    expect(h.status).toBe(200);
    // Written before the start answered, with the handoff's end and id; root's, moved into place.
    expect(holds()).toEqual([{ sid: sandboxId, cmd: captchaHoldCmd(Date.parse(h.body.handoff.expires_at), h.body.handoff.id) }]);
    expect(holds()[0].cmd[2]).toContain('chown root:root');
    // The record says so, the read does not.
    expect(h.body.handoff.captcha_hold).toBeUndefined();
    expect((await call(orgA, 'GET', `/v1/browsers/${browserId}`)).body.handoff.captcha_hold).toBeUndefined();
    await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
    await settle();
    // The clear names its handoff: the guest removes the file only while it still names that one.
    expect(holds().at(-1)).toEqual({ sid: sandboxId, cmd: captchaHoldClearCmd(h.body.handoff.id) });

    // A timeout lets go too, of its own hold only.
    guestCmds.length = 0;
    const t = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 30 });
    expect(t.status).toBe(200);
    await pg`UPDATE region_state SET value = value || ${pg.json({ expires_at: new Date(Date.now() - 1000).toISOString() })}
             WHERE key = ${`browser.handoff.${sandboxId}`}`;
    expect((await call(orgA, 'GET', `/v1/browsers/${browserId}`)).body.handoff.status).toBe('timeout');
    await settle();
    expect(holds().map((g) => g.cmd)).toEqual([captchaHoldCmd(Date.parse(t.body.handoff.expires_at), t.body.handoff.id), captchaHoldClearCmd(t.body.handoff.id)]);

    // A paused browser: resumed before the start, so its guest takes the hold.
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sandboxId}`;
    expect((await call(orgA, 'GET', `/v1/browsers/${browserId}`)).body.status).toBe('paused');
    guestCmds.length = 0; resumes.length = 0;
    const p = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 });
    expect(p.status).toBe(200);
    expect(resumes).toEqual([sandboxId]);
    expect(holds().map((g) => g.cmd)).toEqual([captchaHoldCmd(Date.parse(p.body.handoff.expires_at), p.body.handoff.id)]);
    await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
    await settle();

    // A guest that cannot take the hold fails the start: 503, and the handoff it began ended as failed.
    guestDown = true;
    const down = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 });
    expect([down.status, down.body.code]).toEqual([503, 'browser_not_ready']);
    const after = (await call(orgA, 'GET', `/v1/browsers/${browserId}`)).body.handoff;
    expect(after.status).toBe('failed');
    guestDown = false;
    expect((await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 })).status).toBe(200);
  } finally {
    guestDown = false;
    // A failed check above must not leave a handoff active, or the browser paused, for the next test.
    await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
    await settle();
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${sandboxId}`;
    await pg`UPDATE browsers SET solve_captchas = false WHERE id = ${browserId}`;
  }
});

dbTest('handoff on a browser whose CAPTCHA agent clicks challenge pages (captcha.click) or slides DataDome\'s slider (captcha.slide): held as a solve_captchas solver is; captcha without either takes no hold', async () => {
  const { CAPTCHA_HOLD_FILE, captchaHoldClearCmd, captchaHoldCmd } = await import('../browsers/image');
  const holds = () => guestCmds.filter((g) => g.cmd.includes(CAPTCHA_HOLD_FILE));
  _test.reset();
  try {
    await pg`UPDATE browsers SET captcha = ${pg.json({ solve: 'auto' })} WHERE id = ${browserId}`;
    guestCmds.length = 0;
    expect((await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 })).status).toBe(200);
    await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
    await Bun.sleep(100);
    expect(holds()).toEqual([]);

    await pg`UPDATE browsers SET captcha = ${pg.json({ solve: 'auto', click: true })} WHERE id = ${browserId}`;
    guestCmds.length = 0;
    const h = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 });
    expect(h.status).toBe(200);
    expect(holds()).toEqual([{ sid: sandboxId, cmd: captchaHoldCmd(Date.parse(h.body.handoff.expires_at), h.body.handoff.id) }]);
    await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
    await Bun.sleep(100);
    expect(holds().at(-1)).toEqual({ sid: sandboxId, cmd: captchaHoldClearCmd(h.body.handoff.id) });

    // The slide rung (captcha.slide, DataDome's slider) is held the same way, without the click.
    await pg`UPDATE browsers SET captcha = ${pg.json({ solve: 'auto', slide: true })} WHERE id = ${browserId}`;
    guestCmds.length = 0;
    const h2 = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 });
    expect(h2.status).toBe(200);
    expect(holds()).toEqual([{ sid: sandboxId, cmd: captchaHoldCmd(Date.parse(h2.body.handoff.expires_at), h2.body.handoff.id) }]);
    await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
    await Bun.sleep(100);
    expect(holds().at(-1)).toEqual({ sid: sandboxId, cmd: captchaHoldClearCmd(h2.body.handoff.id) });

    // The platform rung (captcha.platform_auto: it reloads pages after a switch) is held the same way.
    await pg`UPDATE browsers SET captcha = ${pg.json({ solve: 'manual', platform_auto: true })} WHERE id = ${browserId}`;
    guestCmds.length = 0;
    const h3 = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 });
    expect(h3.status).toBe(200);
    expect(holds()).toEqual([{ sid: sandboxId, cmd: captchaHoldCmd(Date.parse(h3.body.handoff.expires_at), h3.body.handoff.id) }]);
    await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
    await Bun.sleep(100);
  } finally {
    await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff/complete`, {});
    await Bun.sleep(100);
    await pg`UPDATE browsers SET captcha = NULL WHERE id = ${browserId}`;
  }
});

dbTest('another process: a handoff started or ended elsewhere reaches this one by the poll, and so does a revoke', async () => {
  const h = await call(orgA, 'POST', `/v1/browsers/${browserId}/handoff`, { timeout_seconds: 60 });
  // This process forgets everything, as a second control-plane process would never have known, and
  // its last read is fresh: the handoff's link still opens (one more read before refusing it).
  // (Each poll's after-work round is awaited first: a poll that lands while one runs leaves its own out.)
  await _test.tidied();
  _test.reset();
  _test.markFresh();
  expect(_test.gates.has(sandboxId)).toBe(false);
  expect(verdict(await upgrade(h.body.cdp_url))).toBe('through');
  expect(_test.gates.get(sandboxId)?.id).toBe(h.body.handoff.id);
  await _test.tidied();
  _test.reset();
  await _test.pollOnce();
  await _test.tidied();
  expect(_test.gates.get(sandboxId)?.id).toBe(h.body.handoff.id);
  // A page open on a view link of this browser, on this process.
  const v = await call(orgA, 'POST', `/v1/browsers/${browserId}/live-url`, {});
  const up = await upgrade(v.body.cdp_url) as { link: any };
  const got: string[] = [];
  let closed: [number, string] | undefined;
  const page: any = { data: { kind: 'sandbox-proxy', sbxId: sandboxId, previewPort: 3000, pendingFromClient: [], pendingBytes: 0 }, readyState: 1,
    send: (m: string) => got.push(m), close: (code: number, reason: string) => { closed = [code, reason]; }, getBufferedAmount: () => 0 };
  await tagCdpSocket(page.data, up.link);
  page.data.wrapClient(page);
  // Ended by the other process: only the row says so.
  await pg`UPDATE region_state SET value = value || ${pg.json({ status: 'done', ended_at: new Date().toISOString(), note: null })}
           WHERE key = ${`browser.handoff.${sandboxId}`}`;
  // Ends and revokes are read just after the poll, off its path.
  await _test.pollOnce();
  await _test.tidied();
  expect(_test.gates.has(sandboxId)).toBe(false);
  expect(got.map((m) => JSON.parse(m))).toContainEqual({ method: 'Platinum.handoffEnded', params: { id: h.body.handoff.id, status: 'done', note: null } });
  // Revoked by the other process: the catalogue row closes this process's socket on the next poll.
  await pg`INSERT INTO token_revocations (token, reason) VALUES (${`live:${browserId}:${v.body.id}`}, 'test') ON CONFLICT DO NOTHING`;
  await _test.pollOnce();
  await _test.tidied();
  expect(closed).toEqual([1008, 'live link revoked']);
});

dbTest('allowed_origins: a control or drive link carries its origin rules in its token, and its upgrade asks the guest for them', async () => {
  const path = `/v1/browsers/${browserId}/live-url`;
  const r = await call(orgA, 'POST', path, { mode: 'drive', allowed_origins: ['https://www.LinkedIn.com/', 'https://accounts.google.com'], allow_subdomains: true });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ mode: 'drive', allow_subdomains: true,
    allowed_origins: ['https://www.linkedin.com', 'https://accounts.google.com'], origin_rules: ['https://*.linkedin.com', 'https://*.google.com'] });
  const t = new URL(r.body.cdp_url.replace(/^ws/, 'http')).searchParams.get('t')!;
  expect(readLiveToken(t)!.a).toEqual(['https://*.linkedin.com', 'https://*.google.com']);
  // The upgrade sends the rules on to the guest; one the client put in its URL is replaced.
  const up = await upgrade(`${r.body.cdp_url}&pt_origins=${encodeURIComponent('https://evil.example')}&PT_ORIGINS=x`);
  expect(verdict(up)).toBe('through');
  const q = new URL((up as { req: Request }).req.url).searchParams;
  expect(q.getAll('pt_origins')).toEqual(['https://*.linkedin.com,https://*.google.com']);
  expect(q.has('PT_ORIGINS')).toBe(false);
  // An unlimited link asks the guest for nothing, whatever its client adds.
  const plain = await call(orgA, 'POST', path, { mode: 'drive' });
  expect(plain.body.allowed_origins).toBeUndefined();
  const pu = await upgrade(`${plain.body.cdp_url}&pt_origins=${encodeURIComponent('https://evil.example')}`);
  expect(new URL((pu as { req: Request }).req.url).searchParams.has('pt_origins')).toBe(false);
  // The rules cannot be changed: the signature covers them.
  const [p, body, sig] = t.split('.');
  const wider = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), a: ['https://*.example.com'] })).toString('base64url');
  expect(verdict(await upgrade(r.body.cdp_url.replace(t, `${p}.${wider}.${sig}`)))).toBe('live-bad-token');
  // Exact origins without allow_subdomains; a control link takes them too.
  const c = await call(orgA, 'POST', path, { mode: 'control', allowed_origins: ['https://www.linkedin.com'] });
  expect(c.status).toBe(200);
  expect(c.body).toMatchObject({ allow_subdomains: false, origin_rules: ['https://www.linkedin.com'] });
  // Refused: a view link, allow_subdomains alone, paths, private or local hosts, a public suffix with subdomains, other schemes, too many.
  for (const [body, why] of [
    [{ mode: 'view', allowed_origins: ['https://a.example'] }, 'a view link cannot navigate'],
    [{ mode: 'drive', allow_subdomains: true }, 'needs allowed_origins'],
    [{ mode: 'drive', allowed_origins: [] }, 'allowed_origins'],
    [{ mode: 'drive', allowed_origins: ['https://www.linkedin.com/login'] }, 'is not an origin'],
    [{ mode: 'drive', allowed_origins: ['https://user:pw@www.linkedin.com'] }, 'carries credentials'],
    [{ mode: 'drive', allowed_origins: ['http://localhost:3000'] }, 'not on the public web'],
    [{ mode: 'drive', allowed_origins: ['http://10.0.0.5'] }, 'not on the public web'],
    [{ mode: 'drive', allowed_origins: ['https://example.com:9222'] }, 'not on the public web'],
    [{ mode: 'drive', allowed_origins: ['https://github.io'], allow_subdomains: true }, 'public suffix'],
    [{ mode: 'drive', allowed_origins: ['data:text/html,x'] }, 'not an http(s) origin'],
    [{ mode: 'drive', allowed_origins: Array.from({ length: 21 }, (_, i) => `https://s${i}.example.com`) }, 'allowed_origins'],
  ] as const) {
    const res = await call(orgA, 'POST', path, body);
    expect([why, res.status]).toEqual([why, 400]);
    expect(String(res.body.error)).toContain(why);
  }
  // A site on a private suffix is that site, not the suffix.
  const gh = await call(orgA, 'POST', path, { mode: 'drive', allowed_origins: ['https://acme.github.io'], allow_subdomains: true });
  expect(gh.body.origin_rules).toEqual(['https://*.acme.github.io']);
});
