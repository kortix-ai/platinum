// Full browser profiles (format "full") through /v1/browsers against real Postgres: versions kept
// and pruned, rollback, delete erasing every object and key, a sealed full profile refusing its
// archive to every key, uploads checked whole, capture from a running browser and load into a new
// one, the Chromium downgrade refusal, and formats that do not mix. The object store is the
// in-memory one (profileArchiveStore.ts memoryArchiveStore); the sandbox layer is faked at
// internalRequest and the guest at its file and exec calls, which keep a small fake filesystem.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, beforeEach, mock } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from '../browsers/image';
import { profileArchive, tar, zst, userDataDir } from '../test/profileArchiveFixture';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
const sbxCreates: string[] = [];

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _q?: any, service?: any) => {
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      sbxCreates.push(id);
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));

// The guest: a file map per sandbox, and the archive steps. archive-capture writes `captureArchive`
// where it is told; archive-load reads the staged parts back and answers `loadAnswer`.
const guestFs = new Map<string, Uint8Array>();
const guestSteps: { op: string; sandboxId: string; args?: any }[] = [];
let captureArchive: Uint8Array = profileArchive();
let loadAnswer: Record<string, unknown> = { ok: true, chromium_version: '155.0.8059.84' };
let loadedBytes: Buffer | null = null;
// A capture exec that never answers (the control plane's timeout, a lost guest connection).
let captureThrows = false;
// A guest write that takes this long (a slow link into the guest).
let writeDelayMs = 0;
let probes = 0;
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[3] === 'archive-capture') {
      const args = JSON.parse(cmd[4]);
      guestSteps.push({ op: 'capture', sandboxId, args });
      if (captureThrows) throw new Error('vsock exec: no answer within 120000 ms');
      guestFs.set(`${sandboxId}:${args.out}`, captureArchive);
      return { ok: true, exit_code: 0, stdout: JSON.stringify({ ok: true, path: args.out, bytes: captureArchive.length, unpacked_bytes: 1, chromium_version: '155.0.8059.84' }) + '\n' };
    }
    if (cmd[0] === 'node' && cmd[3] === 'archive-load') {
      const args = JSON.parse(cmd[4]);
      guestSteps.push({ op: 'load', sandboxId, args });
      const parts: Uint8Array[] = [];
      for (let i = 0; i < args.parts; i++) parts.push(guestFs.get(`${sandboxId}:${args.stage}/part-${String(i).padStart(5, '0')}`)!);
      loadedBytes = Buffer.concat(parts);
      return { ok: true, exit_code: loadAnswer.ok ? 0 : 1, stdout: JSON.stringify(loadAnswer) + '\n' };
    }
    if (cmd[0] === 'mkdir') { guestSteps.push({ op: 'mkdir', sandboxId, args: cmd }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('kill -CONT')) { guestSteps.push({ op: 'release', sandboxId, args: cmd }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('/proc/net/tcp')) return { ok: true, exit_code: 0, stdout: '' };
    // Every other exec is the CDP probe: Chromium answers.
    probes++;
    guestSteps.push({ op: 'probe', sandboxId });
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/155.0.8059.84"}\n' };
  },
  readFileStream: async (sandboxId: string, path: string) => {
    const b = guestFs.get(`${sandboxId}:${path}`);
    if (!b) throw new Error(`no such file: ${path}`);
    return { size: b.length, mode: 0o600, returned: b.length, eof: true, body: new Response(b).body, stream: new Response(b).body };
  },
  writeFile: async (sandboxId: string, path: string, body: Uint8Array, mode?: number) => {
    if (writeDelayMs) await Bun.sleep(writeDelayMs);
    guestSteps.push({ op: 'write', sandboxId, args: { path, bytes: body.byteLength, mode } });
    guestFs.set(`${sandboxId}:${path}`, Buffer.from(body));
  },
  deletePath: async (sandboxId: string, path: string) => {
    guestSteps.push({ op: 'delete', sandboxId, args: { path } });
    guestFs.delete(`${sandboxId}:${path}`);
    return { ok: true };
  },
}));

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig } = await import('../config');
const { setProfileArchiveStoreForTests, memoryArchiveStore } = await import('../browsers/profileArchiveStore');
const { archiveAad, decryptStream, openDataKey } = await import('../browsers/profileArchive');
const { flushAudit } = await import('../audit');

function appAs(orgId: string, opts: { scopes?: string[]; role?: string } = {}) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: opts.role ?? 'org', ...(opts.scopes ? { scopes: opts.scopes } : {}) }); await next(); });
  app.use('/v1/browsers/*', browsersGate);
  app.use('/v1/browsers', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
async function call(orgId: string, method: string, path: string, body?: unknown, opts: { scopes?: string[]; role?: string; raw?: Uint8Array } = {}) {
  const res = await appAs(orgId, opts).request(path, {
    method,
    headers: opts.raw ? { 'content-type': 'application/zstd', 'content-length': String(opts.raw.length) } : { 'content-type': 'application/json' },
    ...(opts.raw ? { body: opts.raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json: any = null;
  try { json = JSON.parse(bytes.toString('utf8')); } catch { /* binary */ }
  return { status: res.status, headers: res.headers, body: json, bytes };
}
const upload = (orgId: string, pid: string, archive: Uint8Array) => call(orgId, 'PUT', `/v1/browsers/profiles/${pid}/archive`, undefined, { raw: archive });
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

let orgA = '', orgB = '', templateId = '';
let store = memoryArchiveStore();

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'browsers.fullprofiles.int.test');
  await loadConfig();
});
beforeEach(() => {
  store = memoryArchiveStore();
  setProfileArchiveStoreForTests(store);
  guestSteps.length = 0;
  captureArchive = profileArchive();
  loadAnswer = { ok: true, chromium_version: '155.0.8059.84' };
  loadedBytes = null;
  captureThrows = false;
  writeDelayMs = 0;
  delete process.env.PT_BROWSER_PROFILE_LOAD_BUDGET_MS;
  delete process.env.PT_BROWSER_PROFILE_ARCHIVE_MAX_BYTES;
  delete process.env.PT_BROWSER_PROFILE_ARCHIVE_CONCURRENCY;
});
afterAll(async () => {
  setProfileArchiveStoreForTests(undefined);
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'browsers.fullprofiles.int.test');
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('a full profile keeps its last 3 versions, rolls back to a kept one, and delete erases every object and key', async () => {
  const made = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'versions', format: 'full' });
  expect(made.status).toBe(201);
  expect(made.body).toMatchObject({ format: 'full', archive: null, cookie_count: 0, state_bytes: 0 });
  const pid = made.body.id;

  const archives = [1, 2, 3, 4].map((n) => profileArchive('155.0.8059.84', `v${n}`));
  for (const [i, a] of archives.entries()) {
    const r = await upload(orgA, pid, a);
    expect(r.status).toBe(200);
    expect(r.body.archive).toMatchObject({ version: i + 1, bytes: a.length, chromium_version: '155.0.8059.84', source: 'upload', sha256: sha(a) });
  }
  const versions = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/versions`);
  expect(versions.body.current).toBe(4);
  expect(versions.body.versions.map((v: any) => v.version)).toEqual([4, 3, 2]);
  expect(JSON.stringify(versions.body)).not.toMatch(/dek|ptpa|"kid"/);
  // Version 1's object is gone; three stay, each sealed: no tar or profile bytes readable in it.
  expect(store.objects.size).toBe(3);
  expect(store.deleted).toEqual([`test/browser-profiles/${orgA}/${pid}/v1.ptpa`]);
  for (const obj of store.objects.values()) {
    expect(Buffer.from(obj).includes('Default/Cookies')).toBe(false);
    expect(Buffer.from(obj).subarray(0, 4).toString('latin1')).toBe('PTPA');
  }
  // Each object opens only under its own row's key and the AAD naming org, profile and version.
  const [row] = await pg`SELECT archives FROM browser_profiles WHERE id = ${pid}`;
  const v4 = row.archives.find((a: any) => a.version === 4);
  expect(v4.kid).toMatch(/^[0-9a-f]{16}$/);
  const open = async (version: number, aadVersion: number) => {
    const a = row.archives.find((x: any) => x.version === version);
    const key = openDataKey(a.dek, archiveAad(orgA, pid, version));
    return Buffer.from(await new Response(new Response(store.objects.get(a.key)!).body!.pipeThrough(decryptStream(key, archiveAad(orgA, pid, aadVersion)))).arrayBuffer());
  };
  expect(sha(await open(4, 4))).toBe(sha(archives[3]));
  await expect(open(4, 3)).rejects.toMatchObject({ code: 'profile_archive_corrupt' });

  const down = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/archive`);
  expect(down.status).toBe(200);
  expect(down.headers.get('content-type')).toBe('application/zstd');
  expect(down.headers.get('x-pt-profile-version')).toBe('4');
  expect(sha(down.bytes)).toBe(sha(archives[3]));

  const back = await call(orgA, 'POST', `/v1/browsers/profiles/${pid}/rollback`, { version: 2 });
  expect(back.status).toBe(200);
  expect(back.body.archive.version).toBe(2);
  expect(sha((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/archive`)).bytes)).toBe(sha(archives[1]));
  const gone = await call(orgA, 'POST', `/v1/browsers/profiles/${pid}/rollback`, { version: 1 });
  expect([gone.status, gone.body.code]).toEqual([404, 'not_found']);
  expect(gone.body.error).toMatch(/keeps 2, 3, 4/);
  // Another org sees none of it.
  expect((await call(orgB, 'GET', `/v1/browsers/profiles/${pid}/versions`)).status).toBe(404);
  expect((await call(orgB, 'GET', `/v1/browsers/profiles/${pid}/archive`)).status).toBe(404);
  expect((await upload(orgB, pid, archives[0])).status).toBe(404);

  expect((await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`)).status).toBe(200);
  expect(store.objects.size).toBe(0);
  expect(store.deleted.sort()).toEqual([1, 2, 3, 4].map((v) => `test/browser-profiles/${orgA}/${pid}/v${v}.ptpa`).sort());
  expect((await pg`SELECT id FROM browser_profiles WHERE id = ${pid}`).length).toBe(0);
});

dbTest('a sealed full profile refuses its archive to every key, an admin key included, and the audit log says why', async () => {
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'sealed-full', format: 'full', exportable: false });
  expect((await upload(orgA, pid, profileArchive())).status).toBe(200);
  const leaked: string[] = [];
  const keys: [string, { scopes?: string[]; role?: string }][] = [['org key', {}], ['admin', { role: 'admin' }], ['browsers:write', { scopes: ['browsers:write'] }], ['*', { scopes: ['*'] }]];
  for (const [who, opts] of keys) {
    const r = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/archive`, undefined, opts);
    if (r.status !== 403 || r.body?.code !== 'profile_sealed') leaked.push(who);
  }
  expect(leaked).toEqual([]);
  // A key that may only read browsers is refused before the seal is even looked at.
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/archive`, undefined, { scopes: ['browsers:read'] })).body.code).toBe('forbidden');
  await flushAudit();
  const audits = await pg`SELECT metadata FROM audit_events WHERE action = 'browser.profile_download' AND resource_id = ${pid} AND status = 'error'`;
  expect(audits.filter((a: any) => a.metadata?.code === 'profile_sealed' && a.metadata?.format === 'full').length).toBeGreaterThanOrEqual(1);
  // It still loads into browsers: the create runs the load step.
  const started = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid });
  expect(started.status).toBe(201);
  expect(guestSteps.some((s) => s.op === 'load')).toBe(true);
  await call(orgA, 'DELETE', `/v1/browsers/${started.body.id}`);
});

dbTest('save-profile format full captures a running browser; a create with the profile loads it before answering', async () => {
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'captured-full' });
  const source = await call(orgA, 'POST', '/v1/browsers', { name: 'src' });
  expect(source.status).toBe(201);
  const sid = source.body.sandbox_id;

  const saved = await call(orgA, 'POST', `/v1/browsers/${source.body.id}/save-profile`, { profile_id: pid, format: 'full' });
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ format: 'full', chromium_restarted: true, archive: { version: 1, source: 'capture', browser_id: source.body.id, sha256: sha(captureArchive) } });
  const cap = guestSteps.find((s) => s.op === 'capture')!;
  expect(cap.args).toMatchObject({ dir: '/var/lib/platinum-browser/profile', port: 9222, user: 'kernel' });
  expect(cap.args.exclude).toEqual(expect.arrayContaining(['Cache', 'Code Cache', 'GPUCache', 'ShaderCache', 'Crashpad', 'Singleton*', 'LOCK', 'CacheStorage']));
  expect(cap.args.out).toMatch(/^\/var\/lib\/pt-profile-stage\/save-[0-9A-Z]{26}\.tar\.zst$/);
  // The staged archive is removed from the guest once it is stored.
  expect(guestFs.has(`${sid}:${cap.args.out}`)).toBe(false);
  // Keeping the service-worker cache keeps CacheStorage in the copy.
  guestSteps.length = 0;
  expect((await call(orgA, 'POST', `/v1/browsers/${source.body.id}/save-profile`, { profile_id: pid, service_worker_cache: true })).body.archive.version).toBe(2);
  expect(guestSteps.find((s) => s.op === 'capture')!.args.exclude).not.toContain('CacheStorage');
  await flushAudit();
  const audit = await pg`SELECT metadata FROM audit_events WHERE action = 'browser.save_profile' AND resource_id = ${pid} ORDER BY created_at DESC LIMIT 1`;
  expect(audit[0].metadata).toMatchObject({ browser_id: source.body.id, format: 'full', version: 2 });

  // A create with the profile: the archive goes into the guest in parts and is swapped in before the browser is answered.
  guestSteps.length = 0;
  const started = await call(orgA, 'POST', '/v1/browsers', { name: 'signed-in', profile_id: pid });
  expect(started.status).toBe(201);
  const load = guestSteps.find((s) => s.op === 'load')!;
  expect(load.args).toMatchObject({ dir: '/var/lib/platinum-browser/profile', user: 'kernel', version: '155.0.8059.84', parts: 1, maxEntries: 200000 });
  expect(load.args.exclude).toContain('Singleton*');
  expect(load.args.exclude).not.toContain('CacheStorage');
  expect(sha(loadedBytes!)).toBe(sha(captureArchive));
  expect(guestSteps.filter((s) => s.op === 'write').every((s) => s.args.mode === 0o600 && s.args.path.startsWith(load.args.stage + '/part-'))).toBe(true);

  // A guest whose Chromium is older than the one that wrote the profile refuses it; nothing is left behind.
  loadAnswer = { ok: false, code: 'profile_chromium_newer', error: 'this profile was written by Chromium 155.0.8059.84, newer than this browser\'s Chromium 154.0.1.0' };
  const refused = await call(orgA, 'POST', '/v1/browsers', { name: 'older', profile_id: pid });
  expect([refused.status, refused.body.code]).toEqual([409, 'profile_chromium_newer']);
  const [left] = await pg`SELECT failed_at, deleted_at FROM browsers WHERE org_id = ${orgA} AND name = 'older'`;
  expect(left.failed_at).not.toBeNull();
  // Any other load failure is browser_profile_load_failed.
  loadAnswer = { ok: false, error: 'tar exited 2' };
  expect((await call(orgA, 'POST', '/v1/browsers', { name: 'broken', profile_id: pid })).body.code).toBe('browser_profile_load_failed');

  for (const b of [source.body.id, started.body.id]) await call(orgA, 'DELETE', `/v1/browsers/${b}`);
});

dbTest('a profile a newer Chromium wrote is refused at create, before any sandbox is made', async () => {
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'from-the-future', format: 'full' });
  expect((await upload(orgA, pid, profileArchive('999.0.0.0'))).body.archive.chromium_version).toBe('999.0.0.0');
  const before = sbxCreates.length;
  const r = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid });
  expect([r.status, r.body.code]).toEqual([409, 'profile_chromium_newer']);
  expect(r.body.error).toMatch(/Chromium 999\.0\.0\.0, newer than this browser's Chromium 155\./);
  expect(sbxCreates.length).toBe(before);
});

dbTest('uploads are checked whole: a refused archive leaves no object and no version', async () => {
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'checked', format: 'full' });
  const cases: [string, Uint8Array, number, string, RegExp][] = [
    ['path traversal', zst(tar([...userDataDir(), { name: '../../etc/cron.d/x', body: 'x' }])), 400, 'archive_invalid', /leaves the profile directory/],
    ['symlink', zst(tar([...userDataDir(), { name: 'Default/l', type: '2', link: '/etc/shadow' }])), 400, 'archive_invalid', /symbolic link/],
    ['device file', zst(tar([...userDataDir(), { name: 'Default/d', type: '3' }])), 400, 'archive_invalid', /device file/],
    ['not zstd', tar(userDataDir()), 400, 'archive_invalid', /not zstd/],
    ['no Last Version', zst(tar(userDataDir().filter((e) => e.name !== './Last Version'))), 400, 'archive_invalid', /Last Version/],
  ];
  for (const [what, bytes, status, code, msg] of cases) {
    const r = await upload(orgA, pid, bytes);
    expect([what, r.status, r.body.code]).toEqual([what, status, code]);
    expect(r.body.error).toMatch(msg);
  }
  // The size cap: a declared length past it is refused before a byte is read, a body past it as it streams.
  process.env.PT_BROWSER_PROFILE_ARCHIVE_MAX_BYTES = '200';
  const big = profileArchive('155.0.8059.84', 'x'.repeat(5000));
  expect(big.length).toBeGreaterThan(200);
  const declared = await upload(orgA, pid, big);
  expect([declared.status, declared.body.code, declared.body.max_bytes]).toEqual([413, 'payload_too_large', 200]);
  const streamed = await appAs(orgA).request(`/v1/browsers/profiles/${pid}/archive`, {
    method: 'PUT', body: new ReadableStream({ start(c) { c.enqueue(big); c.close(); } }), duplex: 'half',
  } as RequestInit);
  expect(streamed.status).toBe(413);
  delete process.env.PT_BROWSER_PROFILE_ARCHIVE_MAX_BYTES;

  expect(store.objects.size).toBe(0);
  expect(store.deleted.length).toBe(cases.length + 1);
  const got = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`);
  expect(got.body.archive).toBeNull();
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/versions`)).body.versions).toEqual([]);
  await flushAudit();
  const audits = await pg`SELECT metadata FROM audit_events WHERE action = 'browser.profile_upload' AND resource_id = ${pid} AND status = 'error'`;
  expect(audits.map((a: any) => a.metadata?.code)).toContain('archive_invalid');
});

dbTest('formats do not mix: a state profile refuses an archive and a full one refuses a state; an empty one takes either', async () => {
  const state = { cookies: [{ name: 'sid', value: 's', domain: 'a.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] };
  const { body: { id: sp } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'is-state' });
  expect((await call(orgA, 'PUT', `/v1/browsers/profiles/${sp}/state`, state)).status).toBe(200);
  const r1 = await upload(orgA, sp, profileArchive());
  expect([r1.status, r1.body.code]).toEqual([409, 'profile_format_mismatch']);
  const browser = await call(orgA, 'POST', '/v1/browsers', { name: 'mixer' });
  guestSteps.length = 0;
  const r2 = await call(orgA, 'POST', `/v1/browsers/${browser.body.id}/save-profile`, { profile_id: sp, format: 'full' });
  expect([r2.status, r2.body.code]).toEqual([409, 'profile_format_mismatch']);
  // Refused before the browser's Chromium was touched.
  expect(guestSteps.filter((s) => s.op === 'capture')).toEqual([]);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${sp}/archive`)).body.code).toBe('profile_format_mismatch');

  const { body: { id: fp } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'is-full', format: 'full' });
  expect((await upload(orgA, fp, profileArchive())).status).toBe(200);
  expect((await call(orgA, 'PUT', `/v1/browsers/profiles/${fp}/state`, state)).body.code).toBe('profile_format_mismatch');
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${fp}/state`)).body.code).toBe('profile_format_mismatch');
  // save-profile without a format saves the profile's own: the full capture.
  const own = await call(orgA, 'POST', `/v1/browsers/${browser.body.id}/save-profile`, { profile_id: fp });
  expect([own.status, own.body.archive.version, own.body.chromium_restarted]).toEqual([200, 2, true]);
  expect((await call(orgA, 'POST', `/v1/browsers/${browser.body.id}/save-profile`, { profile_id: fp, format: 'state' })).body.code).toBe('profile_format_mismatch');

  // An empty profile of either format takes the other: it becomes what was put in.
  const { body: { id: e1 } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'empty-state' });
  expect((await upload(orgA, e1, profileArchive())).body.format).toBe('full');
  const { body: { id: e2 } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'empty-full', format: 'full' });
  expect((await call(orgA, 'PUT', `/v1/browsers/profiles/${e2}/state`, state)).body.format).toBe('state');
  await call(orgA, 'DELETE', `/v1/browsers/${browser.body.id}`);
});

dbTest('without object storage a full profile answers 503 profile_storage_unavailable, before any sandbox; state profiles still work', async () => {
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'stored-then-not', format: 'full' });
  expect((await upload(orgA, pid, profileArchive())).status).toBe(200);
  setProfileArchiveStoreForTests(null);
  const r = await upload(orgA, pid, profileArchive());
  expect([r.status, r.body.code]).toEqual([503, 'profile_storage_unavailable']);
  const before = sbxCreates.length;
  expect((await call(orgA, 'POST', '/v1/browsers', { profile_id: pid })).body.code).toBe('profile_storage_unavailable');
  expect(sbxCreates.length).toBe(before);
  const { body: { id: sp } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'plain' });
  expect((await call(orgA, 'PUT', `/v1/browsers/profiles/${sp}/state`, { cookies: [], origins: [] })).status).toBe(200);
});

dbTest('two saves at once each get a version; the last to finish is current and both stay kept', async () => {
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'racing', format: 'full' });
  const [a, b] = await Promise.all([upload(orgA, pid, profileArchive('155.0.8059.84', 'a')), upload(orgA, pid, profileArchive('155.0.8059.84', 'b'))]);
  expect([a.status, b.status]).toEqual([200, 200]);
  expect([a.body.archive.version, b.body.archive.version].sort()).toEqual([1, 2]);
  const v = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/versions`);
  expect(v.body.versions.map((x: any) => x.version)).toEqual([2, 1]);
  expect([1, 2]).toContain(v.body.current);
});

dbTest('a capture whose exec fails lets Chromium go at once and waits for it, instead of leaving it stopped for the guest watchdog', async () => {
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'capture-lost', format: 'full' });
  const b = await call(orgA, 'POST', '/v1/browsers', { name: 'lost' });
  guestSteps.length = 0;
  captureThrows = true;
  const r = await call(orgA, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: pid });
  expect([r.status, r.body.code]).toEqual([500, 'browser_profile_save_failed']);
  const ops = guestSteps.filter((s) => s.sandboxId === b.body.sandbox_id).map((s) => s.op);
  // The capture, then the release (end the capture, continue the supervisor), then the CDP probe.
  expect(ops.indexOf('release')).toBeGreaterThan(ops.indexOf('capture'));
  expect(ops.lastIndexOf('probe')).toBeGreaterThan(ops.indexOf('release'));
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`)).body.archive).toBeNull();
  await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
});

dbTest('archive uploads and captures of one org are capped at once: another waits with 429 and Retry-After; another org is not held up', async () => {
  process.env.PT_BROWSER_PROFILE_ARCHIVE_CONCURRENCY = '1';
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'one-at-a-time', format: 'full' });
  const archive = profileArchive();
  let release!: () => void;
  const stalled = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(archive.subarray(0, 10)); release = () => { c.enqueue(archive.subarray(10)); c.close(); }; },
  });
  const first = appAs(orgA).request(`/v1/browsers/profiles/${pid}/archive`, { method: 'PUT', body: stalled, duplex: 'half' } as RequestInit);
  await Bun.sleep(100);
  const second = await upload(orgA, pid, archive);
  expect([second.status, second.body.code]).toEqual([429, 'profile_archive_busy']);
  expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);
  // The cap is per org.
  const { body: { id: other } } = await call(orgB, 'POST', '/v1/browsers/profiles', { name: 'other-org', format: 'full' });
  expect((await upload(orgB, other, archive)).status).toBe(200);
  release();
  expect((await first).status).toBe(200);
  // The slot is free again once the first one is done.
  expect((await upload(orgA, pid, archive)).status).toBe(200);
});

dbTest('a full-profile load has one time budget: one that runs out fails the create with browser_profile_load_failed instead of running on', async () => {
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'slow-link', format: 'full' });
  expect((await upload(orgA, pid, profileArchive())).status).toBe(200);
  // A 1 s budget and a guest write of 0.9 s: staging fits, nothing is left to unpack in.
  process.env.PT_BROWSER_PROFILE_LOAD_BUDGET_MS = '1000';
  writeDelayMs = 900;
  guestSteps.length = 0;
  const t0 = Date.now();
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'slow-load', profile_id: pid });
  expect([r.status, r.body.code]).toEqual([500, 'browser_profile_load_failed']);
  expect(r.body.error).toMatch(/left no time to unpack it/);
  expect(Date.now() - t0).toBeLessThan(5_000);
  expect(guestSteps.some((s) => s.op === 'load')).toBe(false);
  const [row] = await pg`SELECT failed_at FROM browsers WHERE org_id = ${orgA} AND name = 'slow-load'`;
  expect(row.failed_at).not.toBeNull();
  // A larger archive (two parts) on the same slow link: the second part would not start in time.
  const big = zst(tar([...userDataDir(), { name: './Default/blob', body: randomBytes(9 << 20) }]));
  const { body: { id: bigPid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'slow-link-big', format: 'full' });
  expect((await upload(orgA, bigPid, big)).status).toBe(200);
  writeDelayMs = 800;
  const r2 = await call(orgA, 'POST', '/v1/browsers', { name: 'slow-load-big', profile_id: bigPid });
  expect([r2.status, r2.body.code]).toEqual([500, 'browser_profile_load_failed']);
  expect(r2.body.error).toMatch(/staging it in the browser did not finish within the 1 s a full-profile load may take \(8\.0 of 9\.\d MiB staged\)/);
});
