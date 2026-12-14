// /v1/browsers/:id/downloads and /uploads against real Postgres: who may reach a browser's files
// (its own organization; never another's key, an admin's included; the bytes only with
// browsers:write), a browser that is not running, a browser started from a sealed profile, and
// what the audit log records. The sandbox layer is faked at internalRequest and the guest at the
// invmAgent calls, as in browsers.int.test.ts: the guest's files are an in-memory store the faked
// guest steps answer from. The tables, the routes and the audit writer are real.
// The guest steps themselves run for real in browsers/guest/files.e2e.test.ts.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from '../browsers/image';
import { FILES_GUEST_SCRIPT } from '../browsers/filesGuest';
import { CDP_FILTER_FILE } from '../browsers/image';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
let templateId = '';

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'POST' && path.endsWith('/pause')) {
      await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: 'stopped' } };
    }
    if (method === 'POST' && path.endsWith('/resume')) {
      await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: 'running' } };
    }
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));

// The guest's two directories, per sandbox: name -> bytes. Kept across a pause, as the root disk is.
const disks = new Map<string, { downloads: Map<string, Uint8Array>; uploads: Map<string, Uint8Array> }>();
const disk = (sid: string) => { let d = disks.get(sid); if (!d) disks.set(sid, d = { downloads: new Map(), uploads: new Map() }); return d; };
const guestSteps: { sandboxId: string; argv: string[] }[] = [];
// Sizes a listing reports instead of the bytes held (a file the size of a cap, without the memory).
const sizes = new Map<string, number>();
// Sandboxes whose guest holds the restricted CDP filter (a restricted browser).
const restricted = new Set<string>();
// How long a write takes in the guest.
let writeMs = 0;
const staged = new Map<string, Uint8Array>();
/** An upload's parts as written, and the part count of each join. */
const partFiles = new Map<string, Uint8Array>();
/** The guest's free disk the parts step reports (KB); undefined = not reported. */
let guestFreeKb: number | undefined;
/** Part writes the guest has begun (each reads its whole range first, then takes `writeMs`). */
let partWritesStarted = 0;
const joins: number[] = [];
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const answer = (o: object) => ({ ok: true, exit_code: (o as any).ok ? 0 : 1, stdout: JSON.stringify(o) + '\n' });
const realInvm = await import('../invmAgent');
// Taken before mock.module, which rebinds the module's exports (realInvm's included) to the mock's.
const realMaxWrite = realInvm.maxWriteFilePayloadBytes;
/** The transport's single write the guest steps see (null: 16 MiB - 4 KiB; the load lane runs 128 MiB). */
let writeMax: number | null = null;
// An upload "over one transport write" must stay under the 100 MiB upload cap, so these tests take a 16 MiB write
// unless one sets writeMax; the real default (realMaxWrite) is 128 MiB, as in Production, since #4466.
const oneWrite = () => writeMax ?? Math.min(realMaxWrite(), 16 * 2 ** 20 - 4096);
mock.module('../invmAgent', () => ({
  ...realInvm,
  maxWriteFilePayloadBytes: oneWrite,
  execInvm: async (sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[2] === FILES_GUEST_SCRIPT) {
      guestSteps.push({ sandboxId, argv: cmd.slice(3) });
      const [mode, dir, ...rest] = cmd.slice(3);
      const which = dir!.endsWith('/downloads') ? disk(sandboxId).downloads : disk(sandboxId).uploads;
      if (mode === 'list') {
        const rows = [...which].map(([name, b]) => ({ name, size: sizes.get(name) ?? b.length, created_at: '2026-12-04T10:00:00.000Z', sha256: sha(b) }));
        return answer({ ok: true, files: rows, count: rows.length, total_bytes: rows.reduce((n, r) => n + r.size, 0) });
      }
      if (mode === 'stage') {
        const [, name, stageDir, id] = rest;
        const b = which.get(name!);
        if (!b) return answer({ ok: false, code: 'not_found', error: 'no such file' });
        staged.set(`${stageDir}/${id}`, b);
        return answer({ ok: true, path: `${stageDir}/${id}`, size: b.length });
      }
      if (mode === 'remove') return answer(which.delete(rest[0]!) ? { ok: true } : { ok: false, code: 'not_found', error: 'no such file' });
    }
    // An upload over one transport write: the parts directory, then the join (files.ts writeInParts).
    if (cmd[0] === 'sh' && cmd[3] === 'mkdir') return answer({ ok: true, ...(guestFreeKb === undefined ? {} : { free_kb: guestFreeKb }) });
    if (cmd[0] === 'sh' && cmd[3] === 'join') {
      const [dest, , ...names] = cmd.slice(4);
      const bufs = names.map((n) => partFiles.get(n));
      for (const n of names) partFiles.delete(n);
      if (bufs.some((b) => !b)) return answer({ ok: false, code: 'join_failed', error: 'exit 1' });
      joins.push(names.length);
      disk(sandboxId).uploads.set(dest!.slice(dest!.lastIndexOf('/') + 1), Buffer.concat(bufs as Uint8Array[]));
      return answer({ ok: true });
    }
    if (cmd[0] === 'rm') { for (const n of cmd.slice(3)) partFiles.delete(n); return { ok: true, exit_code: 0, stdout: '' }; }
    // Whether the guest holds the restricted CDP filter (files.ts refuseSealedFullAccess).
    if (cmd[0] === 'test' && cmd[2] === CDP_FILTER_FILE) return { ok: true, exit_code: restricted.has(sandboxId) ? 0 : 1, stdout: '' };
    // Every other exec is the CDP probe: Chromium answers.
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  readFileStream: async (_sid: string, path: string) => {
    const b = staged.get(path)!;
    return { size: b.length, mode: 0o644, body: new Blob([b]).stream(), stream: new Blob([b]).stream(), returned: b.length, eof: true };
  },
  writeFileStream: async (sid: string, path: string, body: ReadableStream<Uint8Array>, size: number) => {
    if (path.startsWith('/var/lib/pt-browser-files/parts/')) partWritesStarted++;
    const b = new Uint8Array(await new Response(body).arrayBuffer());
    await Bun.sleep(writeMs);
    expect(b.length).toBe(size);
    // No single write is over what the host transport carries.
    expect(size).toBeLessThanOrEqual(oneWrite());
    if (path.startsWith('/var/lib/pt-browser-files/parts/')) { partFiles.set(path, b); return { ok: true, size }; }
    disk(sid).uploads.set(path.slice(path.lastIndexOf('/') + 1), b);
    return { ok: true, size };
  },
  deletePath: async (_sid: string, path: string) => { staged.delete(path); return { ok: true }; },
  writeFile: async () => {},
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  return { templatesRoute: new H().post('/from-image', (c: any) => c.json({ error: 'no builds here' }, 500)) };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig } = await import('../config');
const { flushAudit } = await import('../audit');

type As = { scopes?: string[]; role?: string };
function appAs(orgId: string, as: As = {}) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: as.role ?? 'org', ...(as.scopes ? { scopes: as.scopes } : {}) }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
const req = (orgId: string, method: string, path: string, init: RequestInit = {}, as: As = {}) =>
  appAs(orgId, as).request(path, { method, ...init });
const json = async (orgId: string, method: string, path: string, body?: unknown, as: As = {}) => {
  const res = await req(orgId, method, path, body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}, as);
  return { status: res.status, body: await res.json() as any };
};
const setFlag = async (on: boolean) => { await setConfig(K.BROWSERS_ENABLED, on, 'browserFiles.int.test'); await loadConfig(); };

let orgA = '';
let orgB = '';
beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setFlag(true);
});
afterAll(async () => {
  if (!DB_READY) return;
  await setFlag(false);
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

const newBrowser = async (body: Record<string, unknown> = {}) => {
  const made = await json(orgA, 'POST', '/v1/browsers', body);
  expect(made.status).toBe(201);
  return made.body as { id: string; sandbox_id: string };
};
const PDF = new TextEncoder().encode('%PDF-1.7 the invoice');

dbTest('the owner lists a page\'s downloads, reads one whole, and removes it; each read of bytes is audited', async () => {
  const b = await newBrowser({ name: 'files-owner' });
  disk(b.sandbox_id).downloads.set('Invoice 12.pdf', PDF);
  const l = await json(orgA, 'GET', `/v1/browsers/${b.id}/downloads`);
  expect(l.status).toBe(200);
  expect(l.body).toEqual({
    downloads: [{ name: 'Invoice 12.pdf', size: PDF.length, mime: 'application/pdf', created_at: '2026-12-04T10:00:00.000Z', sha256: sha(PDF) }], running: [],
    total_bytes: PDF.length, max_file_bytes: 256 * 2 ** 20, max_total_bytes: 2 ** 30, max_files: 1000, truncated: false,
  });
  // The steps ran against this browser's own sandbox, on the downloads directory as Chromium's user.
  expect(guestSteps.at(-1)).toEqual({ sandboxId: b.sandbox_id, argv: ['list', '/var/lib/platinum-browser/downloads', 'kernel', '/var/lib/pt-browser-files/.sums/downloads', '1000', '/var/lib/platinum-browser/.pt-running.json'] });

  const got = await req(orgA, 'GET', `/v1/browsers/${b.id}/downloads/${encodeURIComponent('Invoice 12.pdf')}`);
  expect(got.status).toBe(200);
  expect(new Uint8Array(await got.arrayBuffer())).toEqual(PDF);
  expect(got.headers.get('content-disposition')).toBe(`attachment; filename="Invoice 12.pdf"; filename*=UTF-8''Invoice%2012.pdf`);
  expect(staged.size).toBe(0);

  const del = await json(orgA, 'DELETE', `/v1/browsers/${b.id}/downloads/${encodeURIComponent('Invoice 12.pdf')}`);
  expect(del).toEqual({ status: 200, body: { name: 'Invoice 12.pdf', deleted: true } });
  expect((await json(orgA, 'GET', `/v1/browsers/${b.id}/downloads/${encodeURIComponent('Invoice 12.pdf')}`)).body.code).toBe('file_not_found');

  await flushAudit();
  const rows = await pg`SELECT action, status, metadata FROM audit_events WHERE org_id = ${orgA} AND resource_id = ${b.id}
                         AND action IN ('browser.download', 'browser.download_delete') ORDER BY created_at`;
  expect(rows.map((r: any) => [r.action, r.status, r.metadata.name])).toEqual([
    ['browser.download', 'ok', 'Invoice 12.pdf'], ['browser.download_delete', 'ok', 'Invoice 12.pdf'], ['browser.download', 'error', 'Invoice 12.pdf'],
  ]);
}, 20_000);

dbTest('another organization reaches none of a browser\'s files: its keys see no browser, an admin\'s key is refused, the guest is never asked', async () => {
  const b = await newBrowser({ name: 'files-tenancy' });
  disk(b.sandbox_id).downloads.set('statement.pdf', PDF);
  const n = guestSteps.length;
  const routes: [string, string, RequestInit?][] = [
    ['GET', `/v1/browsers/${b.id}/downloads`], ['GET', `/v1/browsers/${b.id}/downloads/statement.pdf`],
    ['DELETE', `/v1/browsers/${b.id}/downloads/statement.pdf`], ['GET', `/v1/browsers/${b.id}/uploads`],
    ['POST', `/v1/browsers/${b.id}/uploads?name=x.txt`, { body: 'planted' }], ['DELETE', `/v1/browsers/${b.id}/uploads/x.txt`],
  ];
  for (const [method, path, init] of routes) {
    const other = await req(orgB, method, path, init);
    expect([method, path, other.status, (await other.json() as any).code]).toEqual([method, path, 404, 'not_found']);
    // An operator's admin token reads every org's browser rows, but not their files.
    const admin = await req(orgB, method, path, init, { role: 'admin' });
    expect([method, path, admin.status, (await admin.json() as any).code]).toEqual([method, path, 403, 'forbidden']);
  }
  expect(guestSteps.length).toBe(n);
  expect(disk(b.sandbox_id).downloads.has('statement.pdf')).toBe(true);
  expect(disk(b.sandbox_id).uploads.has('x.txt')).toBe(false);
}, 20_000);

dbTest('a browsers:read key lists the uploads, but neither lists nor reads the downloads (a site picks their names)', async () => {
  const b = await newBrowser({ name: 'files-read-key' });
  disk(b.sandbox_id).downloads.set('export.csv', new TextEncoder().encode('a,b\n'));
  const read: As = { scopes: ['browsers:read'] };
  expect(await json(orgA, 'GET', `/v1/browsers/${b.id}/downloads`, undefined, read)).toEqual({ status: 403, body: { error: 'reading a browser\'s downloads needs browsers:write', code: 'forbidden' } });
  expect((await json(orgA, 'GET', `/v1/browsers/${b.id}/uploads`, undefined, read)).status).toBe(200);
  const bytes = await json(orgA, 'GET', `/v1/browsers/${b.id}/downloads/export.csv`, undefined, read);
  expect(bytes).toEqual({ status: 403, body: { error: 'reading a download needs browsers:write', code: 'forbidden' } });
  expect(staged.size).toBe(0);
  for (const as of [{ scopes: ['browsers:write'] }, { scopes: ['*'] }, {}]) {
    expect((await req(orgA, 'GET', `/v1/browsers/${b.id}/downloads`, {}, as)).status).toBe(200);
    expect((await req(orgA, 'GET', `/v1/browsers/${b.id}/downloads/export.csv`, {}, as)).status).toBe(200);
  }
});

dbTest('a paused browser keeps its files: refused while paused, served again once resumed', async () => {
  const b = await newBrowser({ name: 'files-pause' });
  disk(b.sandbox_id).downloads.set('kept.pdf', PDF);
  expect((await json(orgA, 'POST', `/v1/browsers/${b.id}/pause`, {})).status).toBe(200);
  const n = guestSteps.length;
  for (const path of [`/v1/browsers/${b.id}/downloads`, `/v1/browsers/${b.id}/downloads/kept.pdf`, `/v1/browsers/${b.id}/uploads`]) {
    const r = await json(orgA, 'GET', path);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('browser_not_running');
    expect(r.body.error).toContain('resume it first');
  }
  const up = await json(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=a.txt`, undefined);
  expect(up.status).toBe(409);
  expect(guestSteps.length).toBe(n);
  expect((await json(orgA, 'POST', `/v1/browsers/${b.id}/resume`, {})).status).toBe(200);
  expect((await json(orgA, 'GET', `/v1/browsers/${b.id}/downloads`)).body.downloads.map((f: any) => f.name)).toEqual(['kept.pdf']);
  expect(new Uint8Array(await (await req(orgA, 'GET', `/v1/browsers/${b.id}/downloads/kept.pdf`)).arrayBuffer())).toEqual(PDF);
}, 30_000);

dbTest('uploads: raw or multipart, into the uploads directory, with the in-browser path; names and caps refused', async () => {
  const b = await newBrowser({ name: 'files-upload' });
  const raw = await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=${encodeURIComponent('cv 2026.pdf')}`, { body: PDF });
  expect(raw.status).toBe(201);
  const r = await raw.json() as any;
  expect(r).toEqual({ name: 'cv 2026.pdf', path: '/var/lib/pt-browser-files/uploads/cv 2026.pdf', size: PDF.length, sha256: sha(PDF), mime: 'application/pdf', created_at: expect.any(String) });
  expect(disk(b.sandbox_id).uploads.get('cv 2026.pdf')).toEqual(PDF);

  const form = new FormData();
  form.append('file', new File(['photo bytes'], 'photo.png', { type: 'image/png' }));
  const mp = await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads`, { body: form });
  expect(mp.status).toBe(201);
  expect(await mp.json()).toMatchObject({ name: 'photo.png', path: '/var/lib/pt-browser-files/uploads/photo.png', size: 11, mime: 'image/png', sha256: sha('photo bytes') });
  // ?name= wins over the part's filename.
  const named = new FormData();
  named.append('file', new File(['z'], 'ignored.txt'));
  expect((await (await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=chosen.txt`, { body: named })).json() as any).name).toBe('chosen.txt');

  const listed = await json(orgA, 'GET', `/v1/browsers/${b.id}/uploads`);
  expect(listed.body.uploads.map((f: any) => [f.name, f.path]).sort()).toEqual([
    ['chosen.txt', '/var/lib/pt-browser-files/uploads/chosen.txt'], ['cv 2026.pdf', '/var/lib/pt-browser-files/uploads/cv 2026.pdf'],
    ['photo.png', '/var/lib/pt-browser-files/uploads/photo.png']]);

  // Names that would leave the directory, from the query or from the part, and no name at all.
  const evil = new FormData();
  evil.append('file', new File(['x'], '../../../etc/cron.d/x'));
  const refused = [
    await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=${encodeURIComponent('../profile/Default/Cookies')}`, { body: 'x' }),
    await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=.bashrc`, { body: 'x' }),
    await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads`, { body: evil }),
    await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads`, { body: 'no name' }),
  ];
  expect(refused.map((x) => x.status)).toEqual([400, 400, 400, 400]);
  expect([...disk(b.sandbox_id).uploads.keys()].sort()).toEqual(['chosen.txt', 'cv 2026.pdf', 'photo.png']);

  // Over the file cap, said by Content-Length: refused before the body is read.
  const big = await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=big.bin`, { body: 'x', headers: { 'content-length': String(200 * 2 ** 20) } });
  expect(big.status).toBe(413);
  expect(await big.json()).toMatchObject({ code: 'payload_too_large' });

  // Removed.
  expect((await json(orgA, 'DELETE', `/v1/browsers/${b.id}/uploads/photo.png`)).body).toEqual({ name: 'photo.png', deleted: true });
  expect(disk(b.sandbox_id).uploads.has('photo.png')).toBe(false);

  await flushAudit();
  const rows = await pg`SELECT status, metadata FROM audit_events WHERE org_id = ${orgA} AND resource_id = ${b.id} AND action = 'browser.upload' ORDER BY created_at`;
  expect(rows.filter((x: any) => x.status === 'ok').map((x: any) => x.metadata.name)).toEqual(['cv 2026.pdf', 'photo.png', 'chosen.txt']);
  expect(rows.filter((x: any) => x.status === 'error').length).toBe(5);
}, 30_000);

dbTest('a browser started from a sealed profile: its downloads are served only when its CDP is restricted, and only to its owner', async () => {
  const p = await json(orgA, 'POST', '/v1/browsers/profiles', { name: 'sealed-files', exportable: false });
  expect(p.status).toBe(201);
  const b = await newBrowser({ name: 'files-sealed', profile_id: p.body.id });
  disk(b.sandbox_id).downloads.set('account-export.zip', PDF);
  // Full access: a CDP client could have saved the cookie database as a download (file://).
  for (const path of [`/v1/browsers/${b.id}/downloads`, `/v1/browsers/${b.id}/downloads/account-export.zip`]) {
    const r = await json(orgA, 'GET', path);
    expect([r.status, r.body.code]).toEqual([403, 'profile_sealed']);
  }
  // Refused before the guest's files were read.
  expect(guestSteps.filter((g) => g.sandboxId === b.sandbox_id && g.argv[1]?.endsWith('/downloads'))).toEqual([]);
  // Uploads and removals are not reads of its state.
  expect((await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=cv.pdf`, { body: PDF })).status).toBe(201);
  // Restricted: no tab can reach file://, so the downloads are served, to its owner only.
  restricted.add(b.sandbox_id);
  expect((await json(orgA, 'GET', `/v1/browsers/${b.id}/downloads`)).body.downloads.map((f: any) => f.name)).toEqual(['account-export.zip']);
  expect((await req(orgA, 'GET', `/v1/browsers/${b.id}/downloads/account-export.zip`)).status).toBe(200);
  expect((await req(orgB, 'GET', `/v1/browsers/${b.id}/downloads/account-export.zip`, {}, { role: 'admin' })).status).toBe(403);
  expect((await req(orgB, 'GET', `/v1/browsers/${b.id}/downloads/account-export.zip`)).status).toBe(404);
  // The seal itself is unchanged: the profile's state is still never downloaded.
  expect((await json(orgA, 'GET', `/v1/browsers/profiles/${p.body.id}/state`)).body.code).toBe('profile_sealed');

  // A profile sealed after the browser started from it counts the same.
  const q = await json(orgA, 'POST', '/v1/browsers/profiles', { name: 'sealed-later' });
  const c = await newBrowser({ name: 'files-sealed-later', profile_id: q.body.id });
  disk(c.sandbox_id).downloads.set('x.pdf', PDF);
  expect((await json(orgA, 'GET', `/v1/browsers/${c.id}/downloads`)).status).toBe(200);
  expect((await json(orgA, 'PATCH', `/v1/browsers/profiles/${q.body.id}`, { exportable: false })).status).toBe(200);
  expect((await json(orgA, 'GET', `/v1/browsers/${c.id}/downloads`)).body.code).toBe('profile_sealed');
});

dbTest('the downloads refusal follows the browser\'s seal, not its profile\'s row: a mark from a load or a save, and a sealed profile deleted since', async () => {
  const refused = async (id: string) => {
    for (const path of [`/v1/browsers/${id}/downloads`, `/v1/browsers/${id}/downloads/Cookies`]) {
      const r = await json(orgA, 'GET', path);
      expect([path, r.status, r.body.code]).toEqual([path, 403, 'profile_sealed']);
    }
  };
  // (a) Started from no profile, then marked: as load-profile of a sealed profile, or a save into one, marks it.
  const plain = await newBrowser({ name: 'files-marked' });
  disk(plain.sandbox_id).downloads.set('Cookies', PDF);
  expect((await json(orgA, 'GET', `/v1/browsers/${plain.id}/downloads`)).status).toBe(200);
  await pg`UPDATE browsers SET sealed_at = now() WHERE id = ${plain.id}`;
  await refused(plain.id);
  // (b) Started from a profile sealed since (marked at the seal), then the profile is deleted.
  const q = await json(orgA, 'POST', '/v1/browsers/profiles', { name: 'files-sealed-deleted' });
  const c = await newBrowser({ name: 'files-sealed-deleted', profile_id: q.body.id });
  disk(c.sandbox_id).downloads.set('Cookies', PDF);
  expect((await json(orgA, 'PATCH', `/v1/browsers/profiles/${q.body.id}`, { exportable: false })).status).toBe(200);
  expect((await json(orgA, 'DELETE', `/v1/browsers/profiles/${q.body.id}`)).status).toBe(200);
  await refused(c.id);
  // (c) Its profile sealed in another region (no mark here), then deleted before this browser was asked.
  const r = await json(orgA, 'POST', '/v1/browsers/profiles', { name: 'files-sealed-elsewhere' });
  const d = await newBrowser({ name: 'files-sealed-elsewhere', profile_id: r.body.id });
  disk(d.sandbox_id).downloads.set('Cookies', PDF);
  await pg`UPDATE browser_profiles SET exportable = false WHERE id = ${r.body.id}`;
  expect((await pg`SELECT sealed_at FROM browsers WHERE id = ${d.id}`)[0].sealed_at).toBeNull();
  expect((await json(orgA, 'DELETE', `/v1/browsers/profiles/${r.body.id}`)).status).toBe(200);
  await refused(d.id);
  // Never read from the guest.
  for (const b of [plain, c, d]) expect(guestSteps.filter((g) => g.sandboxId === b.sandbox_id && g.argv.some((x) => x.includes('Cookies')))).toEqual([]);
  // An exportable profile deleted leaves its browsers' downloads served.
  const e = await json(orgA, 'POST', '/v1/browsers/profiles', { name: 'files-open-deleted' });
  const f = await newBrowser({ name: 'files-open-deleted', profile_id: e.body.id });
  disk(f.sandbox_id).downloads.set('x.pdf', PDF);
  expect((await json(orgA, 'DELETE', `/v1/browsers/profiles/${e.body.id}`)).status).toBe(200);
  expect((await json(orgA, 'GET', `/v1/browsers/${f.id}/downloads`)).status).toBe(200);
});

dbTest('two uploads at once cannot both pass the browser\'s total', async () => {
  const b = await newBrowser({ name: 'files-upload-race' });
  disk(b.sandbox_id).uploads.set('filler.bin', new Uint8Array(1));
  sizes.set('filler.bin', 2 ** 30 - 30);
  writeMs = 300;
  try {
    const [r1, r2] = await Promise.all([
      req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=one.txt`, { body: 'x'.repeat(20) }),
      req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=two.txt`, { body: 'y'.repeat(20) }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 413]);
    expect(disk(b.sandbox_id).uploads.size).toBe(2);
  } finally { writeMs = 0; sizes.delete('filler.bin'); }
});

/** Bytes that are not all one value, so a misplaced or repeated range changes the hash. */
const noise = (n: number) => { const b = new Uint8Array(n); let x = 2463534242; for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; b[i] = x & 255; } return b; };

dbTest('an upload over one transport write goes up in parts and lands whole, byte-exact, with no part left behind', async () => {
  const b = await newBrowser({ name: 'files-big' });
  const one = realInvm.maxWriteFilePayloadBytes();
  const big = noise(one + 3 * 2 ** 20);
  for (let i = 0; i < big.length; i += 65536) big.set(crypto.getRandomValues(new Uint8Array(Math.min(65536, big.length - i))), i);
  const res = await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=big.bin`, { body: big, headers: { 'content-length': String(big.length) } });
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ name: 'big.bin', size: big.length, sha256: sha(big) });
  expect(sha(disk(b.sandbox_id).uploads.get('big.bin')!)).toBe(sha(big));
  expect(joins.at(-1)).toBe(2);
  expect(partFiles.size).toBe(0);
  // The listing reports the real cap: what one upload may be, not one transport write.
  const l = await json(orgA, 'GET', `/v1/browsers/${b.id}/uploads`);
  expect(l.body.max_file_bytes).toBe(100 * 2 ** 20);
}, 60_000);

/** A request body that sends `bytes` in 64 KiB chunks, holding everything from `holdAt` on until `release()` answers true (or 3 s). */
const heldBody = (bytes: Uint8Array, holdAt: number, release: () => boolean, endAt = bytes.length) => new ReadableStream<Uint8Array>({
  async start(controller) {
    const send = (from: number, to: number) => { for (let i = from; i < to; i += 65536) controller.enqueue(bytes.slice(i, Math.min(to, i + 65536))); };
    send(0, holdAt);
    for (let t = 0; t < 60 && !release(); t++) await Bun.sleep(50);
    send(holdAt, endAt);
    controller.close();
  },
});

dbTest('a raw upload over one transport write sends its first part to the guest while the rest of the body still arrives', async () => {
  const b = await newBrowser({ name: 'files-overlap' });
  const one = realInvm.maxWriteFilePayloadBytes();
  const big = noise(one + 3 * 2 ** 20);
  let firstPartWhileReceiving = false;
  const body = heldBody(big, one, () => (firstPartWhileReceiving = partFiles.size > 0));
  const res = await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=ov.bin`, { body, headers: { 'content-length': String(big.length) }, duplex: 'half' } as RequestInit);
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ name: 'ov.bin', size: big.length, sha256: sha(big) });
  expect(sha(disk(b.sandbox_id).uploads.get('ov.bin')!)).toBe(sha(big));
  expect(firstPartWhileReceiving).toBe(true);
  expect(partFiles.size).toBe(0);
}, 60_000);

dbTest('with the transport\'s single write raised to 128 MiB (the load lane), a raw upload over 16 MiB still sends a 16 MiB part to the guest while the rest of the body arrives', async () => {
  const b = await newBrowser({ name: 'files-overlap-wide' });
  const part = 16 * 2 ** 20;
  const big = noise(part + 4 * 2 ** 20);
  let firstPartWhileReceiving = false;
  const joinsBefore = joins.length;
  writeMax = 128 * 2 ** 20 - 4096;
  try {
    const body = heldBody(big, part, () => (firstPartWhileReceiving = partFiles.size > 0));
    const res = await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=wide.bin`, { body, headers: { 'content-length': String(big.length) }, duplex: 'half' } as RequestInit);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ name: 'wide.bin', size: big.length, sha256: sha(big) });
    expect(sha(disk(b.sandbox_id).uploads.get('wide.bin')!)).toBe(sha(big));
    expect(firstPartWhileReceiving).toBe(true);
    // This upload's own join, of its two 16 MiB-at-most parts.
    expect(joins.length).toBe(joinsBefore + 1);
    expect(joins.at(-1)).toBe(2);
    expect(partFiles.size).toBe(0);
  } finally { writeMax = null; }
}, 60_000);

dbTest('a raw upload over one transport write whose body ends short is a length mismatch, and no part is left behind, not even one still being written', async () => {
  const b = await newBrowser({ name: 'files-overlap-short' });
  const one = realInvm.maxWriteFilePayloadBytes();
  const big = noise(one + 3 * 2 ** 20);
  const started = partWritesStarted;
  writeMs = 300;
  try {
    // The body ends short while the guest is still writing part 0.
    const body = heldBody(big, one, () => partWritesStarted > started, one + 2 ** 20);
    const res = await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=short.bin`, { body, headers: { 'content-length': String(big.length) }, duplex: 'half' } as RequestInit);
    expect(res.status).toBe(400);
    expect((await res.json() as { code: string }).code).toBe('content_length_mismatch');
    expect(partWritesStarted).toBeGreaterThan(started);
    await Bun.sleep(400);
    expect(disk(b.sandbox_id).uploads.has('short.bin')).toBe(false);
    expect(partFiles.size).toBe(0);
  } finally { writeMs = 0; }
}, 60_000);

dbTest('a multipart upload of a file over a few hundred KB completes (its byte range stops before the body ends)', async () => {
  const b = await newBrowser({ name: 'files-multipart-2mb' });
  const pdf = noise(2 * 2 ** 20);
  const form = new FormData();
  form.append('file', new File([pdf], 'scan 2026.pdf', { type: 'application/pdf' }));
  const res = await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads`, { body: form });
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ name: 'scan 2026.pdf', size: pdf.length, sha256: sha(pdf) });
  expect(sha(disk(b.sandbox_id).uploads.get('scan 2026.pdf')!)).toBe(sha(pdf));
}, 30_000);

dbTest('an upload the browser has no disk for is refused up front with the numbers (507), and nothing is written', async () => {
  const b = await newBrowser({ name: 'files-disk-full' });
  const big = noise(realInvm.maxWriteFilePayloadBytes() + 2 ** 20);
  guestFreeKb = 10 * 1024; // 10 MB free
  try {
    const before = partFiles.size;
    const res = await req(orgA, 'POST', `/v1/browsers/${b.id}/uploads?name=big2.bin`, { body: big, headers: { 'content-length': String(big.length) } });
    expect(res.status).toBe(507);
    const body = await res.json() as any;
    expect(body.code).toBe('browser_disk_full');
    expect(body.error).toMatch(/has 10 MB free/);
    expect(partFiles.size).toBe(before);
    expect(disk(b.sandbox_id).uploads.has('big2.bin')).toBe(false);
  } finally { guestFreeKb = undefined; }
}, 60_000);
