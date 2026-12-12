// /v1/browsers/extensions and POST /v1/browsers with `extensions`, against real Postgres: the
// org's store (upload a zip, a multipart form or a CRX; list, get, delete; another org sees none
// of it), the upload's refusals (size, manifest_version, a dangerous permission not allowed by
// name), and a create that attaches extensions: checked before anything is made (unknown,
// another org's, one that could export cookies from a restricted or sealed browser), then put
// into the guest by one install step and one Chromium restart, and shown on the browser's reads.
// A create without extensions makes none of those guest calls. The sandbox layer is faked at its
// one entry point (internalRequest) and the guest at execInvm/writeFile, as in
// browsers.int.test.ts; the store, the browsers table and the service are real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from '../browsers/image';
import { makeCrx3, makeZip, probeExtension, rsaPublicKey } from '../browsers/extensions.fixture';

const pg = intPg();
const calls: { method: string; path: string; body?: any }[] = [];
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ method, path, body });
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'restore', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE') {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
// The guest: the install step answers `installAnswer`; a restart and the probes answer ok.
let installAnswer = '{"ok":true,"files":2}';
// What the load check after the restart answers (extensionsGuest.ts VERIFY_JS).
let verifyAnswer = '{"ok":true,"missing":[],"loaded":[],"why":"","log":""}';
const { VERIFY_JS } = await import('../browsers/extensionsGuest');
const guest: { op: string; argv?: string[]; path?: string; bytes?: number }[] = [];
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (_sid: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[1] === '-e' && cmd[2] === VERIFY_JS) { guest.push({ op: 'verify', argv: cmd }); return { ok: true, exit_code: 0, stdout: verifyAnswer + '\n' }; }
    if (cmd[0] === 'node' && cmd[1] === '-e') { guest.push({ op: 'install', argv: cmd }); return { ok: true, exit_code: 0, stdout: installAnswer + '\n' }; }
    if (cmd[0] === 'sh' && /chromium\*/.test(cmd[2] ?? '')) { guest.push({ op: 'restart', argv: cmd }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('/proc/net/tcp')) return { ok: true, exit_code: 0, stdout: '' };
    if (cmd[0] === 'sh' && cmd[2]?.includes('*--disable-quic*')) return { ok: true, exit_code: 0, stdout: '' };
    if (cmd[0] === 'sh' && cmd[2]?.includes('fwd.js probe')) return { ok: true, exit_code: 0, stdout: '{"ok":true,"status":200,"body":{"ip":"198.51.100.1","country":"US","timezone":"America/Chicago"}}\n' };
    guest.push({ op: 'probe' });
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/159"}\n' };
  },
  writeFile: async (_sid: string, path: string, body: Uint8Array) => { guest.push({ op: 'write', path, bytes: body.byteLength }); },
  deletePath: async (_sid: string, path: string) => { guest.push({ op: 'delete', path }); return { ok: true }; },
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  return { templatesRoute: new H().post('/from-image', (c: any) => c.json({ error: 'unused' }, 500)) };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig } = await import('../config');
const { extensionsForCreate } = await import('../browsers/extensions');
const { EXTENSION_POLICY_FILE, extensionPolicy } = await import('../browsers/extensionsGuest');
const { RESTART_CHROMIUM_CMD } = await import('../browsers/image');
const { flushAudit } = await import('../audit');

let orgA = '', orgB = '', templateId = '';
/** Organizations a test makes for itself, cleaned up with the two above. */
const extraOrgs: string[] = [];
const app = (orgId: string) => {
  const a = new Hono<any>();
  a.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
  a.use('/v1/browsers', browsersGate);
  a.use('/v1/browsers/*', browsersGate);
  a.route('/v1/browsers', browsersRoute);
  return a;
};
const call = async (orgId: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const raw = body instanceof Uint8Array || body instanceof FormData;
  const res = await app(orgId).request(path, {
    method, headers: raw ? headers : { 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body: raw ? (body as any) : JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};
const upload = (orgId: string, zip: Uint8Array, query = '') =>
  call(orgId, 'POST', `/v1/browsers/extensions${query}`, zip, { 'content-type': 'application/zip' });
const sandboxCreates = () => calls.filter((c) => c.method === 'POST' && c.path === '/');
/** The blocker of the fixture's content script, which runs in an isolated world (extensions.ts). */
const ISOLATED_CS = `content_scripts[0] runs in an isolated world with the extension's powers, which a restricted client could reach through CDP (with "world": "MAIN" a content script runs in the page's own world, without extension APIs)`;
/** The fixture with its content script in the page's own world. */
const mainWorld = (over: Record<string, unknown> = {}) => probeExtension({ content_scripts: [{ matches: ['http://*/*'], js: ['cs.js'], world: 'MAIN' }], ...over });

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'browserExtensions.int.test');
  await loadConfig();
});
afterAll(async () => {
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'browserExtensions.int.test');
  for (const org of [orgA, orgB, ...extraOrgs]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_extensions WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('the store: a zip, a multipart form or a CRX goes in; list, get and delete see only the org\'s own', async () => {
  const zip = makeZip(probeExtension({ permissions: ['storage'] }));
  const a = await upload(orgA, zip, '?name=Probe');
  expect(a.status, JSON.stringify(a.body)).toBe(201);
  expect(a.body).toMatchObject({
    name: 'Probe', version: '1.0.0', description: 'marks the page', permissions: ['storage'], host_permissions: ['http://*/*'],
    allowed_permissions: [], restricted_blockers: [ISOLATED_CS], size_bytes: zip.length, files: 2,
  });
  expect(a.body.id).toMatch(/^bex_[0-9A-Z]{26}$/);
  expect(a.body.chrome_id).toMatch(/^[a-p]{32}$/);
  expect(a.body.bundle).toBeUndefined();

  const form = new FormData();
  form.set('file', new Blob([zip]), 'probe.zip');
  form.set('name', 'From a form');
  const f = await call(orgA, 'POST', '/v1/browsers/extensions', form);
  expect([f.status, f.body.name]).toEqual([201, 'From a form']);

  const key = rsaPublicKey();
  const crx = await call(orgA, 'POST', '/v1/browsers/extensions', makeCrx3(zip, key), { 'content-type': 'application/x-chrome-extension' });
  expect(crx.status).toBe(201);
  // The CRX's key went into the manifest: the store ID, not the folder's.
  const { chromeIdForKey } = await import('../browsers/extensions');
  expect(crx.body.chrome_id).toBe(chromeIdForKey(key));

  const list = await call(orgA, 'GET', '/v1/browsers/extensions');
  expect(list.body.rows.map((r: any) => r.id)).toEqual([crx.body.id, f.body.id, a.body.id]);
  expect(list.body.total).toBe(3);
  expect((await call(orgA, 'GET', `/v1/browsers/extensions/${a.body.id}`)).body).toEqual(a.body);
  // Another org: nothing to list, read or delete.
  expect((await call(orgB, 'GET', '/v1/browsers/extensions')).body.rows).toEqual([]);
  expect((await call(orgB, 'GET', `/v1/browsers/extensions/${a.body.id}`)).status).toBe(404);
  expect((await call(orgB, 'DELETE', `/v1/browsers/extensions/${a.body.id}`)).body.code).toBe('extension_not_found');
  expect((await call(orgA, 'DELETE', `/v1/browsers/extensions/${f.body.id}`)).body).toEqual({ id: f.body.id, deleted: true });
  expect((await call(orgA, 'GET', `/v1/browsers/extensions/${f.body.id}`)).status).toBe(404);
});

dbTest('the upload\'s refusals: too big, manifest_version 2, a dangerous permission not allowed by name', async () => {
  const big = await call(orgA, 'POST', '/v1/browsers/extensions', new Uint8Array(10 * 1024 * 1024 + 1), { 'content-type': 'application/zip' });
  expect([big.status, big.body.code]).toEqual([413, 'payload_too_large']);
  const v2 = await upload(orgA, makeZip(probeExtension({ manifest_version: 2 })));
  expect([v2.status, v2.body.code]).toEqual([400, 'extension_invalid']);
  expect(v2.body.error).toContain('manifest_version must be 3');
  const dbg = await upload(orgA, makeZip(probeExtension({ permissions: ['debugger', 'storage'] })));
  expect([dbg.status, dbg.body.code]).toEqual([400, 'extension_permission_refused']);
  expect(dbg.body.error).toContain('allow_permissions=debugger');
  const bogus = await upload(orgA, makeZip(probeExtension()), '?allow_permissions=cookies');
  expect([bogus.status, bogus.body.code]).toEqual([400, 'bad_request']);
  const allowed = await upload(orgA, makeZip(probeExtension({ permissions: ['debugger'] })), '?allow_permissions=debugger');
  expect(allowed.status).toBe(201);
  expect(allowed.body.allowed_permissions).toEqual(['debugger']);
  expect(allowed.body.restricted_blockers).toEqual(['the debugger permission drives any tab over DevTools, cookies included', ISOLATED_CS]);
  expect((await call(orgA, 'POST', '/v1/browsers/extensions', new Uint8Array(0), { 'content-type': 'application/zip' })).body.code).toBe('bad_request');
});

dbTest('a create with extensions: one install step with their policy and switch, one restart, shown on reads', async () => {
  calls.length = 0; guest.length = 0; installAnswer = '{"ok":true,"files":2}';
  const e1 = (await upload(orgA, makeZip(probeExtension()), '?name=one')).body;
  const e2 = (await upload(orgA, makeZip(probeExtension({ version: '2.0' })), '?name=two')).body;
  const r = await call(orgA, 'POST', '/v1/browsers', { extensions: [e1.id, e2.id] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body.extensions).toEqual([
    { id: e1.id, name: 'one', version: '1.0.0', chrome_id: e1.chrome_id },
    { id: e2.id, name: 'two', version: '2.0', chrome_id: e2.chrome_id },
  ]);
  expect((await call(orgA, 'GET', `/v1/browsers/${r.body.id}`)).body.extensions).toEqual(r.body.extensions);
  // A bundle per extension, then one install step, then one restart, before the browser is handed out.
  const ops = guest.filter((g) => g.op !== 'probe');
  expect(ops.map((g) => g.op)).toEqual(['write', 'write', 'install', 'restart', 'verify']);
  expect(ops[4]!.argv!.slice(5)).toEqual([e1.chrome_id, e2.chrome_id]);
  expect(ops[0]!.path).toStartWith(`/tmp/pt-ext-${e1.id}-`);
  const argv = ops[2]!.argv!;
  expect(argv.slice(3, 9)).toEqual(['/var/lib/pt-browser-ext', EXTENSION_POLICY_FILE, JSON.stringify(extensionPolicy([e1.chrome_id, e2.chrome_id])),
    '/var/lib/pt-browser-launch/flags', '', `--load-extension=/var/lib/pt-browser-ext/${e1.id},/var/lib/pt-browser-ext/${e2.id}`]);
  expect(argv.slice(9)).toEqual([`${e1.id}=${ops[0]!.path}`, `${e2.id}=${ops[1]!.path}`]);
  expect(ops[3]!.argv).toEqual(RESTART_CHROMIUM_CMD);
  // Not the template's restored fast path: the create waited for Chromium after the restart.
  expect(guest.findLastIndex((g) => g.op === 'probe')).toBeGreaterThan(guest.findIndex((g) => g.op === 'restart'));
  // Deleted from the store: the running browser keeps its copy and its reads.
  await call(orgA, 'DELETE', `/v1/browsers/extensions/${e1.id}`);
  expect((await call(orgA, 'GET', `/v1/browsers/${r.body.id}`)).body.extensions).toHaveLength(2);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('with a quick managed proxy, the install step starts from the proxy\'s switches', async () => {
  calls.length = 0; guest.length = 0;
  const e = (await upload(orgA, makeZip(probeExtension()))).body;
  const r = await call(orgA, 'POST', '/v1/browsers', { extensions: [e.id], proxy: { type: 'managed', country: 'US' } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(guest.find((g) => g.op === 'install')!.argv![7]).toBe('--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic');
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('no extensions: no bundle, no install step, no restart, and no extensions on the read', async () => {
  calls.length = 0; guest.length = 0;
  const r = await call(orgA, 'POST', '/v1/browsers', {});
  expect(r.status).toBe(201);
  expect(guest.filter((g) => g.op !== 'probe')).toEqual([]);
  expect('extensions' in r.body).toBe(false);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('refused before anything is made: unknown, another org\'s, twice, or a cookie reader on a restricted or sealed browser', async () => {
  calls.length = 0;
  const cookies = (await upload(orgA, makeZip(probeExtension({ permissions: ['cookies'] })))).body;
  const benign = (await upload(orgA, makeZip(mainWorld()))).body;
  const theirs = (await upload(orgB, makeZip(probeExtension()))).body;
  expect(cookies.restricted_blockers).toEqual(['the cookies permission reads every cookie, httpOnly ones included', ISOLATED_CS]);
  expect(benign.restricted_blockers).toEqual([]);
  const cases: Array<[unknown, number, string, string]> = [
    [{ extensions: ['bex_01KZ0000000000000000000000'] }, 404, 'extension_not_found', 'bex_01KZ0000000000000000000000'],
    [{ extensions: [theirs.id] }, 404, 'extension_not_found', theirs.id],
    [{ extensions: [benign.id, benign.id] }, 400, 'bad_request', 'named twice'],
    [{ extensions: [cookies.id], cdp_access: 'restricted' }, 400, 'extension_not_allowed', 'the cookies permission reads every cookie'],
    [{ extensions: ['a', 'b', 'c', 'd', 'e', 'f'] }, 400, 'bad_request', 'extensions'],
  ];
  for (const [body, status, code, says] of cases) {
    const r = await call(orgA, 'POST', '/v1/browsers', body);
    expect([r.status, r.body.code]).toEqual([status, code]);
    expect(r.body.error).toContain(says);
  }
  expect(sandboxCreates()).toEqual([]);
  // A sealed profile refuses it too; an exportable one, and a restricted browser with a benign extension, do not.
  const sealed = `bpf_01KZEXT${String(Date.now()).slice(-6)}0000000000AA`.slice(0, 30);
  const open = `bpf_01KZEXT${String(Date.now()).slice(-6)}0000000000BB`.slice(0, 30);
  await pg`INSERT INTO browser_profiles (id, org_id, name, exportable) VALUES (${sealed}, ${orgA}, ${'sealed-' + sealed}, false), (${open}, ${orgA}, ${'open-' + open}, true)`;
  const auth = { orgId: orgA, apiKeyId: null, role: 'org' } as any;
  await expect(extensionsForCreate(auth, [cookies.id], { restricted: false, profileId: sealed })).rejects.toThrow('a browser started from a sealed profile');
  expect((await extensionsForCreate(auth, [cookies.id], { restricted: false, profileId: open })).map((e) => e.id)).toEqual([cookies.id]);
  expect((await extensionsForCreate(auth, [benign.id], { restricted: true })).map((e) => e.id)).toEqual([benign.id]);
  const viaRoute = await call(orgA, 'POST', '/v1/browsers', { extensions: [cookies.id], profile_id: sealed });
  expect([viaRoute.status, viaRoute.body.code]).toEqual([400, 'extension_not_allowed']);
  expect(sandboxCreates()).toEqual([]);
});

dbTest('an install step that fails fails the create with browser_extension_load_failed and cleans up', async () => {
  calls.length = 0; guest.length = 0; installAnswer = '{"ok":false,"error":"ENOSPC: no space left on device"}';
  const e = (await upload(orgA, makeZip(probeExtension()))).body;
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'ext-fails', extensions: [e.id] });
  expect([r.status, r.body.code]).toEqual([500, 'browser_extension_load_failed']);
  expect(r.body.error).toContain('ENOSPC');
  // The bundle left in the guest is deleted, and so is the sandbox.
  expect(guest.some((g) => g.op === 'delete' && g.path?.startsWith(`/tmp/pt-ext-${e.id}-`))).toBe(true);
  expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
  const [row] = await pg`SELECT failed_at FROM browsers WHERE org_id = ${orgA} AND name = 'ext-fails'`;
  expect(row!.failed_at).not.toBeNull();
  installAnswer = '{"ok":true,"files":2}';
}, 30_000);

dbTest('H1/M3: a restricted browser refuses declarativeNetRequest and a dangerous permission allowed at upload', async () => {
  calls.length = 0;
  const dnr = (await upload(orgA, makeZip(probeExtension({ permissions: ['declarativeNetRequest'] })))).body;
  const proxy = (await upload(orgA, makeZip(probeExtension({ permissions: ['proxy'] })), '?allow_permissions=proxy')).body;
  expect(dnr.restricted_blockers[0]).toContain('match Set-Cookie values');
  for (const e of [dnr, proxy]) {
    const r = await call(orgA, 'POST', '/v1/browsers', { extensions: [e.id], cdp_access: 'restricted' });
    expect([r.status, r.body.code]).toEqual([400, 'extension_not_allowed']);
  }
  expect(sandboxCreates()).toEqual([]);
});

dbTest('M4: the refusal is decided at create from the stored permissions, not a verdict kept from the upload', async () => {
  calls.length = 0;
  const e = (await upload(orgA, makeZip(mainWorld({ permissions: ['storage'] })))).body;
  expect(e.restricted_blockers).toEqual([]);
  // The stored permissions change (a list that grew, a row from an older release): the next create reads them.
  await pg`UPDATE browser_extensions SET permissions = ${pg.json(['storage', 'cookies'])} WHERE id = ${e.id}`;
  const r = await call(orgA, 'POST', '/v1/browsers', { extensions: [e.id], cdp_access: 'restricted' });
  expect([r.status, r.body.code]).toEqual([400, 'extension_not_allowed']);
  expect((await call(orgA, 'GET', `/v1/browsers/extensions/${e.id}`)).body.restricted_blockers).toEqual(['the cookies permission reads every cookie, httpOnly ones included']);
  expect(sandboxCreates()).toEqual([]);
});

dbTest('L8: an extension Chromium did not load fails the create with its reason, and cleans up', async () => {
  calls.length = 0; guest.length = 0;
  const e = (await upload(orgA, makeZip(probeExtension()))).body;
  verifyAnswer = JSON.stringify({ ok: false, missing: [e.chrome_id], loaded: [], why: '', log: "Could not load extension from '/var/lib/pt-browser-ext/x'. Manifest is not valid JSON." });
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'ext-not-loaded', extensions: [e.id] });
    expect([r.status, r.body.code]).toEqual([500, 'browser_extension_load_failed']);
    expect(r.body.error).toContain(`Chromium did not load ${e.id}`);
    expect(r.body.error).toContain('Manifest is not valid JSON');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
  } finally { verifyAnswer = '{"ok":true,"missing":[],"loaded":[],"why":"","log":""}'; }
}, 30_000);

dbTest('M5: one upload at a time per organization; another meanwhile is a 429 with Retry-After', async () => {
  // An upload whose body is still arriving holds the org's slot.
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const zip = makeZip(probeExtension());
  const slow = new ReadableStream<Uint8Array>({
    async start(ctl) { ctl.enqueue(zip.subarray(0, 10)); await gate; ctl.enqueue(zip.subarray(10)); ctl.close(); },
  });
  const first = app(orgA).request('/v1/browsers/extensions', { method: 'POST', headers: { 'content-type': 'application/zip' }, body: slow, duplex: 'half' } as any);
  await Bun.sleep(50);
  const busy = await upload(orgA, zip);
  expect([busy.status, busy.body.code]).toEqual([429, 'extension_upload_busy']);
  // Another organization is not held.
  expect((await upload(orgB, zip)).status).toBe(201);
  release();
  expect((await first).status).toBe(201);
  expect((await upload(orgA, zip)).status).toBe(201);
}, 30_000);

dbTest('L4: a body still arriving holds its own organization\'s slot, never the node\'s; past the deadline it is a 408 and the slot is free', async () => {
  const { UPLOADS_PER_NODE } = await import('./browserExtensions');
  const zip = makeZip(probeExtension());
  const orgs = await Promise.all(Array.from({ length: UPLOADS_PER_NODE }, () => makeOrg(pg)));
  extraOrgs.push(...orgs);
  // A body that sends 10 bytes and then nothing, from as many organizations as the node parses at once.
  const trickle = (org: string) => app(org).request('/v1/browsers/extensions', {
    method: 'POST', headers: { 'content-type': 'application/zip' }, duplex: 'half',
    body: new ReadableStream<Uint8Array>({ start(ctl) { ctl.enqueue(zip.subarray(0, 10)); } }),
  } as any);
  process.env.PT_EXTENSION_UPLOAD_BODY_MS = '1500';
  try {
    const t0 = performance.now();
    const slow = orgs.map(trickle);
    await Bun.sleep(100);
    // Another organization's upload still goes in: no parse slot is held by a body in flight.
    const other = await upload(orgB, zip);
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    // Each slow body is a 408 at the deadline, and its organization may upload again.
    const answers = await Promise.all(slow);
    expect(await Promise.all(answers.map(async (r) => [r.status, (await r.json() as any).code]))).toEqual(orgs.map(() => [408, 'request_timeout']));
    expect(performance.now() - t0).toBeLessThan(6000);
    expect((await upload(orgs[0]!, zip)).status).toBe(201);
  } finally { delete process.env.PT_EXTENSION_UPLOAD_BODY_MS; }
}, 30_000);

dbTest('R3: a restricted or sealed browser refuses an extension that runs its own code in a page\'s isolated world; a MAIN-world one is attached', async () => {
  calls.length = 0; guest.length = 0;
  // The third review's race.ts extension: storage, a worker, a content script in the default world.
  const race = (await upload(orgA, makeZip([
    { name: 'manifest.json', data: JSON.stringify({ manifest_version: 3, name: 'probe-ext', version: '1', permissions: ['storage'], host_permissions: ['*://*/*'],
      background: { service_worker: 'sw.js' }, content_scripts: [{ matches: ['http://*/*'], js: ['cs.js'], run_at: 'document_start' }] }) },
    { name: 'sw.js', data: "chrome.storage.local.set({ secret: 'ext-secret-42' });" },
    { name: 'cs.js', data: 'self.__cs = 1;' },
  ]))).body;
  const scripting = (await upload(orgA, makeZip(mainWorld({ permissions: ['scripting'] })))).body;
  const main = (await upload(orgA, makeZip(mainWorld({ permissions: ['storage'] })))).body;
  expect(race.restricted_blockers).toEqual([ISOLATED_CS]);
  expect(scripting.restricted_blockers[0]).toContain('the scripting permission injects its code into pages');
  for (const e of [race, scripting]) {
    const r = await call(orgA, 'POST', '/v1/browsers', { extensions: [e.id], cdp_access: 'restricted' });
    expect([r.status, r.body.code]).toEqual([400, 'extension_not_allowed']);
    expect(r.body.error).toContain(e.id);
    expect(r.body.error).toContain(e.restricted_blockers[0]);
  }
  const sealed = `bpf_01KZR3X${String(Date.now()).slice(-6)}0000000000CC`.slice(0, 30);
  await pg`INSERT INTO browser_profiles (id, org_id, name, exportable) VALUES (${sealed}, ${orgA}, ${'sealed-' + sealed}, false)`;
  const viaSealed = await call(orgA, 'POST', '/v1/browsers', { extensions: [race.id], profile_id: sealed });
  expect([viaSealed.status, viaSealed.body.code]).toEqual([400, 'extension_not_allowed']);
  expect(sandboxCreates()).toEqual([]);
  // Without restricted CDP or a sealed profile it is attached as before.
  const plain = await call(orgA, 'POST', '/v1/browsers', { extensions: [race.id] });
  expect(plain.status, JSON.stringify(plain.body)).toBe(201);
  await call(orgA, 'DELETE', `/v1/browsers/${plain.body.id}`);
  // A MAIN-world one is attached to a restricted browser: installed, restarted, checked.
  guest.length = 0;
  const r = await call(orgA, 'POST', '/v1/browsers', { extensions: [main.id], cdp_access: 'restricted' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(guest.filter((g) => ['install', 'restart', 'verify'].includes(g.op)).map((g) => g.op)).toEqual(['install', 'restart', 'verify']);
  expect(guest.some((g) => g.op === 'write' && g.path?.startsWith(`/tmp/pt-ext-${main.id}-`))).toBe(true);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('every upload writes one audit row in the route: a stored one with its id and digest, a refusal with its code', async () => {
  const org = await makeOrg(pg);
  extraOrgs.push(org);
  const zip = makeZip(probeExtension());
  const ok = await upload(org, zip);
  expect(ok.status).toBe(201);
  expect((await upload(org, makeZip(probeExtension({ manifest_version: 2 })))).body.code).toBe('extension_invalid');
  expect((await call(org, 'POST', '/v1/browsers/extensions', new Uint8Array(0), { 'content-type': 'application/zip' })).body.code).toBe('bad_request');
  // The org's slot held by a body still arriving: the next upload is a 429, and the slow one a 408 at the deadline.
  process.env.PT_EXTENSION_UPLOAD_BODY_MS = '800';
  try {
    const slow = app(org).request('/v1/browsers/extensions', {
      method: 'POST', headers: { 'content-type': 'application/zip' }, duplex: 'half',
      body: new ReadableStream<Uint8Array>({ start(ctl) { ctl.enqueue(zip.subarray(0, 10)); } }),
    } as any);
    await Bun.sleep(50);
    expect((await upload(org, zip)).status).toBe(429);
    expect((await slow).status).toBe(408);
  } finally { delete process.env.PT_EXTENSION_UPLOAD_BODY_MS; }
  await flushAudit();
  const rows = await pg`SELECT resource_id, status, metadata FROM audit_events
                        WHERE org_id = ${org} AND action = 'browser.extension_create' ORDER BY created_at`;
  expect(rows.map((r: any) => [r.status, r.resource_id, r.metadata.code ?? r.metadata.sha256 ?? null]).sort()).toEqual([
    ['error', null, 'bad_request'], ['error', null, 'extension_invalid'], ['error', null, 'extension_upload_busy'], ['error', null, 'request_timeout'],
    ['ok', ok.body.id, ok.body.sha256],
  ].sort());
  // None went to the safety net as an unaudited mutation.
  expect((await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${org} AND action = 'unaudited_mutation'`)[0]!.n).toBe(0);
}, 30_000);
