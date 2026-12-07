// A browser's files end to end: a real Chromium with the guest's switches behind the real CDP
// proxy (cdp-proxy.cjs, which points downloads at the downloads directory), and the API's routes
// (api/browserFiles.ts) over the real guest script (filesGuest.ts), run here as the guest would
// run it. The guest is this test's own directory tree: every guest path (/var/lib/...) is put
// under GUEST, and Chromium's user is the user running the test. Skipped where no Chromium is
// found (PT_TEST_CHROME, or Playwright's cache).
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { afterAll, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';
import { isUpstream } from '../upstream';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright')]) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();

const scratch: string[] = [];
const procs: { kill: (s?: number) => void }[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of scratch) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'pt-files-e2e-'))); scratch.push(d); return d; };

/** The guest's file system, under this directory. */
const GUEST = tmp();
const inGuest = (p: string) => (p.startsWith('/var/lib/') ? join(GUEST, p) : p);
const ME = userInfo().username;

// The guest, as the control plane reaches it: the script runs here with the guest's paths put
// under GUEST, both root and Chromium's user (`kernel`) as this one, and Chromium's DevTools port the default
// guest's; files are read, written and removed here.
const execs: string[][] = [];
const realInvm = await import('../../invmAgent');
mock.module('../../invmAgent', () => {
  return {
    ...realInvm,
    execInvm: async (_sid: string, argv: string[]) => {
      execs.push(argv);
      // Root and Chromium's user are both this test's user here.
      const local = argv.map((a, i) => (i < 3 ? a : a === 'kernel' || a === 'root' ? ME : a === '9222' ? String(DEFAULT_DEVTOOLS) : inGuest(a)));
      const p = Bun.spawnSync(local, { stdout: 'pipe', stderr: 'pipe' });
      return { ok: true, exit_code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
    },
    readFileStream: async (_sid: string, path: string) => {
      const f = Bun.file(inGuest(path));
      const size = f.size;
      return { size, mode: 0o644, body: f.stream(), stream: f.stream(), returned: size, eof: true };
    },
    writeFileStream: async (_sid: string, path: string, body: ReadableStream<Uint8Array>, size: number) => {
      const p = inGuest(path);
      mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true });
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      if (bytes.byteLength !== size) throw new Error(`write_file got ${bytes.byteLength} bytes, ${size} declared`);
      writeFileSync(p, bytes, { mode: 0o644 });
      return { ok: true, size };
    },
    deletePath: async (_sid: string, path: string) => { rmSync(inGuest(path), { force: true }); return { ok: true }; },
  };
});
// The browser row: one running browser of org_a.
// As service.ts's: one raised as 502 or 504 answers 500, marked upstream (upstream.ts).
class BrowserError extends Error {
  public status: number;
  public readonly upstream: boolean;
  constructor(status: number, public code: string, message: string, public retryAfterS?: number) {
    super(message); this.upstream = isUpstream(status); this.status = this.upstream ? 500 : status;
  }
}
mock.module('../service', () => ({
  BrowserError,
  runningBrowserSandbox: async (auth: any, id: string) => {
    if (id !== 'brw_1') throw new BrowserError(404, 'not_found', 'browser not found');
    return { sandboxId: 'sbx_1', orgId: 'org_a' };
  },
  browserProfileSealed: async () => false,
}));
const audits: { action: string; status: string; metadata?: any }[] = [];
mock.module('../../audit', () => ({ audit: async (_c: any, action: string, e: any) => {
  // The audit writer failing for one file (the record of a download that is about to leave).
  if (e.status === 'ok' && e.metadata?.name === 'audit-fails.txt') throw new Error('the audit log is down');
  audits.push({ action, status: e.status, metadata: e.metadata });
} }));

const { browserFilesRoute } = await import('../../api/browserFiles');
const files = await import('../files');
const filter = require('./cdp-filter.cjs');
const { FILES_GUEST_SCRIPT } = await import('../filesGuest');

const DL = inGuest(files.DOWNLOAD_DIR);
const UPLOADS = inGuest(files.UPLOAD_DIR);
const api = (auth: Record<string, unknown> = { orgId: 'org_a', role: 'member' }) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/v1/browsers', browserFilesRoute);
  return (path: string, init?: RequestInit) => app.request(`/v1/browsers${path}`, init);
};
const call = api();
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

// ── the guest: Chromium and the CDP proxy ───────────────────────────────────

/** A port nothing listens on now, chosen by the kernel (other test files run guests side by side). */
const freePort = () => { const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } }); const p = l.port; l.stop(true); return p; };
/** The default guest's Chromium DevTools port, for the guest steps' 9222. */
let DEFAULT_DEVTOOLS = 0;
const SITE_BYTES = new Uint8Array(Array.from({ length: 200_000 }, (_, i) => (i * 31 + 7) & 0xff));
let bigServed = 0;
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/report') return new Response(SITE_BYTES, { headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="Q3 report.pdf"' } });
    if (u.pathname === '/again') return new Response('second', { headers: { 'content-disposition': 'attachment; filename="Q3 report.pdf"' } });
    if (u.pathname === '/sneaky') return new Response('x', { headers: { 'content-disposition': 'attachment; filename="../../.bashrc"' } });
    if (u.pathname === '/small') return new Response(`small ${u.search}`, { headers: { 'content-disposition': `attachment; filename="small${u.searchParams.get('n') ?? ''}.txt"` } });
    // A name of the site's choosing: any name, as Content-Disposition carries it.
    if (u.pathname === '/named') return new Response(`named ${u.search}`, { headers: { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(u.searchParams.get('as') ?? 'x')}` } });
    if (u.pathname === '/slowbig') {
      // 4 MiB in 64 KiB pieces 40 ms apart (about 2.6 s): progress reports cross a 1 MiB cap long before the end.
      let left = 4 * 2 ** 20;
      return new Response(new ReadableStream({
        async pull(c) { if (left <= 0) return c.close(); await Bun.sleep(40); const n = Math.min(left, 64 * 1024); left -= n; c.enqueue(new Uint8Array(n).fill(5)); },
      }), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="slowbig.bin"' } });
    }
    if (u.pathname === '/hang') {
      // 16 bytes, then nothing more, the connection held open (a server that stalled).
      let sent = false;
      return new Response(new ReadableStream({
        async pull(c) { if (!sent) { sent = true; c.enqueue(new Uint8Array(16).fill(9)); return; } await new Promise(() => {}); },
      }), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="hang${u.searchParams.get('n') ?? ''}.bin"`, 'content-length': String(2 ** 20) } });
    }
    if (u.pathname === '/slow') {
      // 900 KiB in 32 KiB pieces 100 ms apart (about 3 s): several run at once, each reporting progress as it goes.
      // `?kib=` sends that many KiB instead, at the same pace.
      const size = Number(u.searchParams.get('kib') ?? 900) * 1024;
      let left = size;
      return new Response(new ReadableStream({
        async pull(c) { if (left <= 0) return c.close(); await Bun.sleep(100); const n = Math.min(left, 32 * 1024); left -= n; c.enqueue(new Uint8Array(n).fill(7)); },
      }), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="slow${u.searchParams.get('n') ?? ''}.bin"`, 'content-length': String(size) } });
    }
    if (u.pathname === '/big') {
      // One byte over the file cap, in 1 MiB chunks.
      let left = files.DOWNLOAD_FILE_MAX + 1;
      const chunk = new Uint8Array(1 << 20);
      return new Response(new ReadableStream({
        pull(c) { if (left <= 0) return c.close(); const n = Math.min(left, chunk.length); left -= n; bigServed += n; c.enqueue(chunk.subarray(0, n)); },
      }), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="big.bin"', 'content-length': String(files.DOWNLOAD_FILE_MAX + 1) } });
    }
    if (u.pathname === '/later') {
      // A page that clicks its own download link a moment after it loads (no client message needed).
      return new Response(`<a id="a" href="${u.searchParams.get('href')}">x</a><script>setTimeout(() => document.getElementById('a').click(), 800)</script>`,
        { headers: { 'content-type': 'text/html' } });
    }
    if (u.pathname === '/fast') {
      // 2 MiB at once.
      return new Response(new Uint8Array(2 * 2 ** 20).fill(3), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="fast${u.searchParams.get('n') ?? ''}.bin"` } });
    }
    if (u.pathname === '/form') {
      return new Response(`<input type="file" id="f"><script>
        window.read = () => new Promise((res) => { const f = document.getElementById('f').files[0]; if (!f) return res(null);
          f.arrayBuffer().then((b) => crypto.subtle.digest('SHA-256', b)).then((d) => res({ name: f.name, size: f.size,
            sha256: [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('') })); });
      </script>`, { headers: { 'content-type': 'text/html' } });
    }
    return new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } });
  },
});
procs.push({ kill: () => site.stop(true) });
const SITE = `http://127.0.0.1:${site.port}`;

const guestsUp = new Map<string, Promise<string>>();
/** The CDP proxy's process of each guest, by its URL. */
const proxyPid = new Map<string, number>();
/** Chromium's HOME in the default guest: its own download folder is HOME/Downloads. */
let HOME_DIR = '';
/** Chromium as the supervisor starts it, and the proxy in front with the guest's downloads directory.
 *  `caps` (bytes a file, bytes in all, files in all) and `dl` make a guest of their own. */
function startGuest(caps = '', dl = DL, nodeArgs: string[] = []): Promise<string> {
  const key = `${caps} ${dl}`;
  let up = guestsUp.get(key);
  if (up) return up;
  const port = freePort(), devtools = freePort();
  if (!caps && dl === DL) DEFAULT_DEVTOOLS = devtools;
  up = (async () => {
    const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
    const env = { ...process.env, ...fingerprintEnv(fingerprintFor('files-e2e', { country: 'US' }, version)) } as Record<string, string>;
    const profile = tmp();
    if (!caps) HOME_DIR = profile;
    const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${devtools}`
      : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
    procs.push(Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env: { ...env, HOME: profile }, stdout: 'ignore', stderr: 'ignore' }));
    const proxy = Bun.spawn(['node', ...nodeArgs, join(import.meta.dir, 'cdp-proxy.cjs')], {
      env: { ...env, HOME: profile, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(devtools), PT_PROXY_HOST: '127.0.0.1', PT_CDP_DOWNLOAD_DIR: dl,
        ...(caps ? { PT_CDP_DOWNLOAD_CAPS: caps } : {}) },
      stdout: 'ignore', stderr: 'inherit',
    });
    procs.push(proxy);
    proxyPid.set(`ws://127.0.0.1:${port}/`, proxy.pid);
    // Chromium answering, and the proxy listening (it answers a plain request 404).
    for (let i = 0; i < 200; i++) {
      await Bun.sleep(100);
      if (await fetch(`http://127.0.0.1:${devtools}/json/version`).then((r) => r.ok, () => false)
        && await fetch(`http://127.0.0.1:${port}/`).then((r) => r.status === 404, () => false)) break;
    }
    return `ws://127.0.0.1:${port}/`;
  })();
  guestsUp.set(key, up);
  return up;
}

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error(`no connection to ${url}`)); });
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  const events: Msg[] = [];
  w.onmessage = (e) => { const m = JSON.parse(String(e.data)) as Msg; if (m.id && pend.has(m.id)) { pend.get(m.id)!(m); pend.delete(m.id); } else events.push(m); };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  /** A page on `url`, attached (flat), with Page and Runtime on. */
  const page = async (url: string, browserContextId?: string) => {
    const t = await call('Target.createTarget', { url: 'about:blank', ...(browserContextId ? { browserContextId } : {}) });
    const a = await call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true });
    const s = a.result.sessionId as string;
    await call('Page.enable', {}, s);
    await call('Runtime.enable', {}, s);
    await call('Page.navigate', { url }, s);
    // Loaded, so a link the test adds resolves against the page (a busy machine takes a while).
    for (const end = Date.now() + 15_000; Date.now() < end;) {
      const r = await call('Runtime.evaluate', { expression: 'location.href + " " + document.readyState', returnByValue: true }, s);
      if (String(r.result?.result?.value ?? '') === `${url} complete`) break;
      await Bun.sleep(50);
    }
    return s;
  };
  return { call, page, events, close: () => w.close() };
}
const until = async (ok: () => boolean, ms = 10_000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await Bun.sleep(50); return ok(); };
const listed = async () => (await (await call('/brw_1/downloads')).json()) as Awaited<ReturnType<typeof files.listDownloads>>;

// ── downloads ───────────────────────────────────────────────────────────────

test.skipIf(!chrome)('a page downloads a file: it lands in the downloads directory, and the API lists it and returns identical bytes', async () => {
  const c = await cdp(await startGuest());
  const s = await c.page(`${SITE}/`);
  // A link the page follows, as a person would click it.
  await c.call('Runtime.evaluate', { expression: `(() => { const a = document.createElement('a'); a.href = '/report'; document.body.append(a); a.click(); })()` }, s);
  expect(await until(() => existsSync(join(DL, 'Q3 report.pdf')))).toBe(true);
  // The proxy set the directory before this client connected: the client asked for nothing.
  const l = await listed();
  const f = l.downloads.find((d) => d.name === 'Q3 report.pdf')!;
  expect(f).toEqual({ name: 'Q3 report.pdf', size: SITE_BYTES.length, mime: 'application/pdf', sha256: sha(SITE_BYTES), created_at: expect.any(String) });
  expect(l.max_file_bytes).toBe(files.DOWNLOAD_FILE_MAX);
  expect(l.max_total_bytes).toBe(files.DOWNLOAD_TOTAL_MAX);

  const res = await call(`/brw_1/downloads/${encodeURIComponent('Q3 report.pdf')}`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/pdf');
  expect(res.headers.get('content-length')).toBe(String(SITE_BYTES.length));
  expect(res.headers.get('content-disposition')).toBe(`attachment; filename="Q3 report.pdf"; filename*=UTF-8''Q3%20report.pdf`);
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  const got = new Uint8Array(await res.arrayBuffer());
  expect(sha(got)).toBe(sha(SITE_BYTES));
  // The stream's staged link is gone once it was read.
  await until(() => readdirSync(inGuest(`${files.FILES_DIR}/.stage`)).length === 0);
  expect(readdirSync(inGuest(`${files.FILES_DIR}/.stage`))).toEqual([]);
  expect(audits.at(-1)).toEqual({ action: 'browser.download', status: 'ok', metadata: { name: 'Q3 report.pdf', bytes: SITE_BYTES.length } });

  // The same name again: numbered by the proxy (Chromium's own "allow" would write over the
  // first), and the listing is newest first.
  await c.call('Runtime.evaluate', { expression: `(() => { const a = document.createElement('a'); a.href = '/again'; document.body.append(a); a.click(); })()` }, s);
  expect(await until(() => existsSync(join(DL, 'Q3 report (1).pdf')))).toBe(true);
  expect(readFileSync(join(DL, 'Q3 report (1).pdf'), 'utf8')).toBe('second');
  expect(sha(readFileSync(join(DL, 'Q3 report.pdf')))).toBe(sha(SITE_BYTES));
  expect((await listed()).downloads.map((d) => d.name).slice(0, 2)).toEqual(['Q3 report (1).pdf', 'Q3 report.pdf']);
  c.close();
}, 60_000);

test.skipIf(!chrome)('a client that sends downloads to a directory of its own (Playwright) still has them kept, under the site\'s name', async () => {
  const c = await cdp(await startGuest());
  const own = tmp();
  // What Playwright's connectOverCDP sends for the default context and for every context it makes.
  expect((await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: own, eventsEnabled: true })).error).toBeUndefined();
  const ctx = (await c.call('Target.createBrowserContext', {})).result.browserContextId as string;
  expect((await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: own, eventsEnabled: true, browserContextId: ctx })).error).toBeUndefined();
  for (const [n, context] of [['1', undefined], ['2', ctx]] as const) {
    const s = await c.page(`${SITE}/`, context);
    await c.call('Runtime.evaluate', { expression: `(() => { const a = document.createElement('a'); a.href = '/small?n=${n}'; document.body.append(a); a.click(); })()` }, s);
    expect(await until(() => existsSync(join(DL, `small${n}.txt`)))).toBe(true);
    expect(readFileSync(join(DL, `small${n}.txt`), 'utf8')).toBe(`small ?n=${n}`);
  }
  // The client's own files are where it asked, under GUID names, untouched.
  expect(readdirSync(own).filter((f) => /^[0-9a-f-]{36}$/.test(f)).length).toBe(2);
  // The client gets its own events as before.
  expect(c.events.filter((e) => e.method === 'Browser.downloadProgress' && e.params.state === 'completed').length).toBe(2);
  // Its default context back to the guest's directory, as the proxy left it.
  await c.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL, eventsEnabled: false });
  c.close();
}, 60_000);

test.skipIf(!chrome)('a restricted client\'s GUID-named download in the directory is renamed to the site\'s name', async () => {
  const c = await cdp(await startGuest());
  // What the restricted filter makes of Playwright's call: the path pinned to the directory.
  expect((await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DL, eventsEnabled: true })).error).toBeUndefined();
  const s = await c.page(`${SITE}/`);
  await c.call('Runtime.evaluate', { expression: `(() => { const a = document.createElement('a'); a.href = '/small?n=3'; document.body.append(a); a.click(); })()` }, s);
  expect(await until(() => existsSync(join(DL, 'small3.txt')))).toBe(true);
  await Bun.sleep(300);
  expect(readdirSync(DL).filter((f) => /^[0-9a-f-]{36}$/.test(f) || f.startsWith('.pt-'))).toEqual([]);
  await c.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL, eventsEnabled: false });
  c.close();
}, 60_000);

test.skipIf(!chrome)('a suggested name cannot leave the directory or hide in it', async () => {
  const c = await cdp(await startGuest());
  const s = await c.page(`${SITE}/`);
  const before = new Set(readdirSync(DL));
  await c.call('Runtime.evaluate', { expression: `(() => { const a = document.createElement('a'); a.href = '/sneaky'; document.body.append(a); a.click(); })()` }, s);
  expect(await until(() => readdirSync(DL).some((f) => !before.has(f) && !f.endsWith('.crdownload')))).toBe(true);
  const added = readdirSync(DL).filter((f) => !before.has(f));
  expect(added.length).toBe(1);
  // Chromium's own rule: whatever it keeps of "../../.bashrc", it is one name inside the directory.
  expect(added[0]).not.toContain('/');
  expect(existsSync(join(DL, '..', '.bashrc'))).toBe(false);
  expect(existsSync(join(DL, '..', '..', '.bashrc'))).toBe(false);
  c.close();
}, 60_000);

test.skipIf(!chrome)('caps: a download over the file cap is cancelled and not kept; none is kept past the total cap', async () => {
  const c = await cdp(await startGuest());
  // This client hears of downloads too (the proxy's own setting, events on for this client).
  await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DL, eventsEnabled: true });
  const ended = (name: string) => () => c.events.some((e) => e.method === 'Browser.downloadProgress' && e.params.state !== 'inProgress'
    && c.events.some((w) => w.method === 'Browser.downloadWillBegin' && w.params.guid === e.params.guid && w.params.suggestedFilename === name));
  const s = await c.page(`${SITE}/`);
  await c.call('Runtime.evaluate', { expression: `(() => { const a = document.createElement('a'); a.href = '/big'; document.body.append(a); a.click(); })()` }, s);
  // While it downloads, its file is Chromium's partial one, which no listing shows.
  expect(await until(() => readdirSync(DL).some((f) => f.endsWith('.crdownload')))).toBe(true);
  expect((await listed()).downloads.some((d) => d.name.endsWith('.crdownload') || d.name.startsWith('big'))).toBe(false);
  expect(await until(ended('big.bin'), 60_000)).toBe(true);
  const leftover = () => readdirSync(DL).filter((f) => f.startsWith('big') || f.endsWith('.crdownload'));
  expect(await until(() => leftover().length === 0)).toBe(true);
  expect(bigServed).toBeGreaterThan(files.DOWNLOAD_FILE_MAX / 2);

  // The total: a file that fills the directory to its cap (sparse: no disk), then any download.
  const filler = join(DL, 'filler.bin');
  writeFileSync(filler, '');
  truncateSync(filler, files.DOWNLOAD_TOTAL_MAX);
  await c.call('Runtime.evaluate', { expression: `(() => { const a = document.createElement('a'); a.href = '/small?n=4'; document.body.append(a); a.click(); })()` }, s);
  expect(await until(ended('small4.txt'))).toBe(true);
  expect(await until(() => !existsSync(join(DL, 'small4.txt')) && leftover().length === 0)).toBe(true);
  await Bun.sleep(300);
  expect(existsSync(join(DL, 'small4.txt'))).toBe(false);
  rmSync(filler);
  c.close();
}, 90_000);

/** A click on a download link of a new page of `url` (each page's first download needs no permission). */
async function clickDownload(c: Awaited<ReturnType<typeof cdp>>, href: string, browserContextId?: string) {
  const s = await c.page(`${SITE}/`, browserContextId);
  await Bun.sleep(300);
  await c.call('Runtime.evaluate', { expression: `(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(href)}; document.body.append(a); a.click(); })()` }, s);
  return s;
}
/** Files the API lists in `dir`: regular, a listable name. */
const kept = (dir: string) => readdirSync(dir).filter((f) => files.fileName(f) && statSync(join(dir, f)).isFile());

test.skipIf(!chrome)('caps: downloads running at once cannot pass the total together; a client context\'s download is cancelled; files are counted', async () => {
  // A guest of its own with small caps: 1 MiB a file, 2 MiB in all, 3 files.
  const dl = join(tmp(), 'downloads');
  const c = await cdp(await startGuest(`${2 ** 20},${2 * 2 ** 20},3`, dl));
  // This client hears of downloads too (the proxy's own setting, events on for this client).
  await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dl, eventsEnabled: true });
  const ended = (name: string) => c.events.find((e) => e.method === 'Browser.downloadProgress' && e.params.state !== 'inProgress'
    && c.events.some((w) => w.method === 'Browser.downloadWillBegin' && w.params.guid === e.params.guid && w.params.suggestedFilename === name));
  // Five of 900 KiB at once: each under the file cap, together over the total.
  for (let i = 0; i < 5; i++) await clickDownload(c, `/slow?n=${i}`);
  expect(await until(() => [0, 1, 2, 3, 4].every((i) => ended(`slow${i}.bin`)), 30_000)).toBe(true);
  await Bun.sleep(500);
  const total = kept(dl).reduce((n, f) => n + statSync(join(dl, f)).size, 0);
  expect(total).toBeLessThanOrEqual(2 * 2 ** 20);
  expect(kept(dl).length).toBeGreaterThanOrEqual(1);
  // Cancelled while they ran (one whose last report already crossed completes, and is dropped).
  expect([0, 1, 2, 3, 4].filter((i) => ended(`slow${i}.bin`)!.params.state === 'canceled').length).toBeGreaterThanOrEqual(1);

  // A context the client made, as Playwright's newContext: its download over the file cap is cancelled there,
  // while it runs (a 4 MiB file sent slowly, so the reports cross the 1 MiB cap long before its end).
  const ctx = (await c.call('Target.createBrowserContext', {})).result.browserContextId as string;
  await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: join(tmp(), 'own'), eventsEnabled: true, browserContextId: ctx });
  await clickDownload(c, '/slowbig', ctx);
  expect(await until(() => !!ended('slowbig.bin'), 60_000)).toBe(true);
  expect(ended('slowbig.bin')!.params.state).toBe('canceled');
  expect(kept(dl)).not.toContain('slowbig.bin');
  // Sent as fast as the machine goes, a download over the cap may finish before its cancel lands: then it
  // is not kept either (the cap is on what is kept; the bytes were in the client's own folder).
  await clickDownload(c, '/big', ctx);
  expect(await until(() => !!ended('big.bin'), 60_000)).toBe(true);
  await Bun.sleep(300);
  expect(kept(dl).filter((f) => f.startsWith('big'))).toEqual([]);

  // The count: small files up to the third are kept, and the next is over.
  for (let i = 0; kept(dl).length < 3; i++) {
    if (i > 3) throw new Error(`a small download under the caps was not kept: ${kept(dl)}`);
    await clickDownload(c, `/small?n=c${i}`);
    expect(await until(() => !!ended(`smallc${i}.txt`))).toBe(true);
    await Bun.sleep(300);
  }
  await clickDownload(c, '/small?n=over');
  expect(await until(() => !!ended('smallover.txt'))).toBe(true);
  await Bun.sleep(500);
  expect(kept(dl)).not.toContain('smallover.txt');
  expect(kept(dl).length).toBe(3);
  c.close();
}, 120_000);

test.skipIf(!chrome)('a download that finishes over the cap before its cancel lands is not kept: the cap is judged again at the end', async () => {
  // A fast machine: Chromium has the whole file before the proxy's cancel arrives. Made certain here by freezing the
  // proxy while Chromium downloads, so every progress report reaches it only after the download has finished.
  const dl = tmp();
  const url = await startGuest(`${2 ** 20},${8 * 2 ** 20},10`, dl);
  const pid = proxyPid.get(url)!;
  const c = await cdp(url);
  const own = tmp();
  const ctx = (await c.call('Target.createBrowserContext', {})).result.browserContextId as string;
  expect((await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: own, eventsEnabled: true, browserContextId: ctx })).error).toBeUndefined();
  for (const [n, context] of [['d', undefined], ['c', ctx]] as const) {
    const before = c.events.length;
    await c.page(`${SITE}/later?href=${encodeURIComponent(`/fast?n=${n}`)}`, context);
    process.kill(pid, 'SIGSTOP');
    try {
      // Finished in Chromium: in the guest's directory (its default context) or in the client's own folder.
      const where = n === 'd' ? dl : own;
      expect(await until(() => readdirSync(where).some((f) => /^[0-9a-f-]{36}$/.test(f) && statSync(join(where, f)).size === 2 * 2 ** 20), 20_000)).toBe(true);
    } finally { process.kill(pid, 'SIGCONT'); }
    if (n === 'c') {
      // The client hears of it only now, through the proxy: completed, never cancelled.
      expect(await until(() => c.events.slice(before).some((e) => e.method === 'Browser.downloadProgress' && e.params.state === 'completed'))).toBe(true);
    }
    await Bun.sleep(500);
    // Not kept under any name, and no GUID file left in the guest's directory.
    expect(readdirSync(dl).filter((f) => !f.startsWith('.'))).toEqual([]);
  }
  // The client's own copy is the client's: where it asked.
  expect(readdirSync(own).filter((f) => /^[0-9a-f-]{36}$/.test(f)).length).toBe(1);
  // And a small file after them is kept: neither counted toward the caps.
  await clickDownload(c, '/small?n=after');
  expect(await until(() => kept(dl).includes('smallafter.txt'))).toBe(true);
  c.close();
}, 90_000);

test.skipIf(!chrome)('a client that set a download behavior and left does not send later downloads to Chromium\'s own folder', async () => {
  const url = await startGuest();
  const home = join(HOME_DIR, 'Downloads');
  // Playwright's connectOverCDP: its own folder for the default context, then it disconnects.
  const a = await cdp(url);
  expect((await a.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: join(tmp(), 'pw'), eventsEnabled: true })).error).toBeUndefined();
  a.close();
  await Bun.sleep(2500);
  // An agent that sets nothing: its download is the API's, and nothing is left in Chromium's own folder.
  const b = await cdp(url);
  await clickDownload(b, '/small?n=after-reset');
  expect(await until(() => existsSync(join(DL, 'smallafter-reset.txt')))).toBe(true);
  await Bun.sleep(300);
  expect(existsSync(home) ? readdirSync(home) : []).toEqual([]);
  // A client that asks for Chromium's own behavior while connected: what lands there is moved, not copied.
  expect((await b.call('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true })).error).toBeUndefined();
  await clickDownload(b, '/small?n=default');
  expect(await until(() => existsSync(join(DL, 'smalldefault.txt')))).toBe(true);
  await Bun.sleep(300);
  expect(existsSync(home) ? readdirSync(home).filter((f) => !f.endsWith('.crdownload')) : []).toEqual([]);
  b.close();
  await Bun.sleep(2000);
}, 60_000);

test.skipIf(!chrome)('a client leaving never replaces the download behavior another connected client set', async () => {
  const url = await startGuest();
  const own = tmp();
  // B sets its own folder for the default context (as Playwright does) just as A leaves.
  const a = await cdp(url);
  const b = await cdp(url);
  expect((await b.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: own, eventsEnabled: true })).error).toBeUndefined();
  a.close();
  // Past both of the proxy's set-again times after a close (200 ms, 1.5 s).
  await Bun.sleep(2000);
  await clickDownload(b, '/small?n=b-own');
  expect(await until(() => existsSync(join(DL, 'smallb-own.txt')))).toBe(true);
  // Chromium wrote it where B asked; the proxy kept its own copy as well.
  expect(readdirSync(own).filter((f) => /^[0-9a-f-]{36}$/.test(f)).length).toBe(1);
  b.close();
  await Bun.sleep(2000);
}, 30_000);

test.skipIf(!chrome)('a site\'s name is kept as one the API lists and deletes: never a partial\'s ending, never over 255 bytes', async () => {
  const c = await cdp(await startGuest());
  await clickDownload(c, `/named?as=${encodeURIComponent('statement.crdownload')}`);
  expect(await until(() => existsSync(join(DL, 'statement.download')))).toBe(true);
  expect(existsSync(join(DL, 'statement.crdownload'))).toBe(false);
  const long = `${'é'.repeat(150)}.pdf`;
  for (let i = 0; i < 2; i++) {
    const before = new Set(readdirSync(DL));
    await clickDownload(c, `/named?as=${encodeURIComponent(long)}&i=${i}`);
    expect(await until(() => readdirSync(DL).some((f) => !before.has(f) && files.fileName(f) && f.endsWith('.pdf')))).toBe(true);
  }
  const longs = kept(DL).filter((f) => f.startsWith('é'));
  expect(longs.length).toBe(2);
  for (const f of longs) expect(Buffer.byteLength(f)).toBeLessThanOrEqual(255);
  const names = (await listed()).downloads.map((d) => d.name);
  for (const f of ['statement.download', ...longs]) {
    expect(names).toContain(f);
    expect((await call(`/brw_1/downloads/${encodeURIComponent(f)}`, { method: 'DELETE' })).status).toBe(200);
  }
  c.close();
}, 60_000);

test.skipIf(!chrome)('a download without progress is cancelled after the stall time and holds the caps no more', async () => {
  // A guest of its own: 4 files in all, and 2 s without progress is a stall.
  const dl = join(tmp(), 'downloads'), runningFile = join(dl, '..', '.pt-running.json');
  const c = await cdp(await startGuest(`${2 ** 20},${2 * 2 ** 20},4,2000`, dl));
  await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dl, eventsEnabled: true });
  const ended = (name: string) => c.events.find((e) => e.method === 'Browser.downloadProgress' && e.params.state !== 'inProgress'
    && c.events.some((w) => w.method === 'Browser.downloadWillBegin' && w.params.guid === e.params.guid && w.params.suggestedFilename === name));
  const runningNow = () => { try { return JSON.parse(readFileSync(runningFile, 'utf8')).map((x: any) => x.name).sort(); } catch { return null; } };
  for (let i = 0; i < 4; i++) await clickDownload(c, `/hang?n=${i}`);
  // Seen running, for the API to list.
  expect(await until(() => JSON.stringify(runningNow()) === JSON.stringify(['hang0.bin', 'hang1.bin', 'hang2.bin', 'hang3.bin']), 5000)).toBe(true);
  // Stalled: cancelled, and the caps are free again.
  expect(await until(() => [0, 1, 2, 3].every((i) => ended(`hang${i}.bin`)?.params.state === 'canceled'), 15_000)).toBe(true);
  expect(await until(() => JSON.stringify(runningNow()) === '[]')).toBe(true);
  await clickDownload(c, '/small?n=after-stall');
  expect(await until(() => existsSync(join(dl, 'smallafter-stall.txt')))).toBe(true);
  c.close();
}, 60_000);

test.skipIf(!chrome)('the owner sees a running download in the listing, and DELETE of its name cancels it', async () => {
  const c = await cdp(await startGuest());
  await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DL, eventsEnabled: true });
  await clickDownload(c, '/hang?n=owner');
  let running: any[] = [];
  expect(await until(() => { void listed().then((l) => { running = (l as any).running ?? []; }); return running.some((r) => r.name === 'hangowner.bin' && r.received_bytes > 0); }, 10_000)).toBe(true);
  expect(running.find((r) => r.name === 'hangowner.bin')).toEqual({ name: 'hangowner.bin', received_bytes: 16, total_bytes: expect.any(Number), started_at: expect.any(String) });
  const del = await call('/brw_1/downloads/hangowner.bin', { method: 'DELETE' });
  expect([del.status, await del.json()]).toEqual([200, { name: 'hangowner.bin', cancelled: 1 }]);
  expect(await until(() => c.events.some((e) => e.method === 'Browser.downloadProgress' && e.params.state === 'canceled'
    && c.events.some((w) => w.method === 'Browser.downloadWillBegin' && w.params.guid === e.params.guid && w.params.suggestedFilename === 'hangowner.bin')))).toBe(true);
  expect(await until(() => { void listed().then((l) => { running = (l as any).running ?? []; }); return running.length === 0; })).toBe(true);
  // Nothing running and no file of that name: 404.
  expect((await call('/brw_1/downloads/hangowner.bin', { method: 'DELETE' })).status).toBe(404);
  c.close();
}, 60_000);

test.skipIf(!chrome)('the proxy reads the downloads folder again only when it changed, not on every progress report', async () => {
  // A guest of its own whose proxy counts its reads of the folder.
  const dl = join(tmp(), 'downloads'), counter = join(tmp(), 'reads'), preload = join(tmp(), 'count.cjs');
  writeFileSync(preload, `const fs = require('fs'); const real = fs.readdirSync; let n = 0;
fs.readdirSync = function (p, ...a) { if (String(p) === ${JSON.stringify(dl)}) fs.writeFileSync(${JSON.stringify(counter)}, String(++n)); return real.call(this, p, ...a); };`);
  const c = await cdp(await startGuest(`${files.DOWNLOAD_FILE_MAX},${files.DOWNLOAD_TOTAL_MAX},1000,180000`, dl, ['--require', preload]));
  await c.call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dl, eventsEnabled: true });
  // About 8 s, so Chromium reports progress well over 10 times even on a loaded machine (it reports at most
  // every half second or so; 3 s gave 7 reports on a box at load 32).
  await clickDownload(c, '/slow?n=reads&kib=2560');
  expect(await until(() => existsSync(join(dl, 'slowreads.bin')), 40_000)).toBe(true);
  const guid = c.events.find((w) => w.method === 'Browser.downloadWillBegin' && w.params.suggestedFilename === 'slowreads.bin')!.params.guid;
  const reports = c.events.filter((e) => e.method === 'Browser.downloadProgress' && e.params.guid === guid).length;
  const reads = Number(readFileSync(counter, 'utf8'));
  expect(reports).toBeGreaterThanOrEqual(10);
  expect(reads).toBeLessThanOrEqual(6);
  c.close();
}, 60_000);

test('a record of a download that fails closes its read: no staged link is left', async () => {
  mkdirSync(DL, { recursive: true });
  writeFileSync(join(DL, 'audit-fails.txt'), 'x');
  const r = await call('/brw_1/downloads/audit-fails.txt');
  expect(r.status).toBe(500);
  // Closed before the error was answered, not later by a collector.
  expect(readdirSync(inGuest(`${files.FILES_DIR}/.stage`))).toEqual([]);
  rmSync(join(DL, 'audit-fails.txt'));
});

// ── the guest steps: what Chromium's user puts in the directory leads root nowhere ──

test('a listing and a download take only regular files of Chromium\'s user, and never follow a link out', async () => {
  mkdirSync(DL, { recursive: true });
  const other = tmp();
  writeFileSync(join(other, 'secret'), 'not yours');
  // A link out, a directory, a FIFO (a read would block), a hidden file, a partial download.
  symlinkSync(join(other, 'secret'), join(DL, 'link.txt'));
  mkdirSync(join(DL, 'adir'));
  Bun.spawnSync(['mkfifo', join(DL, 'pipe')]);
  writeFileSync(join(DL, '.hidden'), 'h');
  writeFileSync(join(DL, 'half.pdf.crdownload'), 'h');
  writeFileSync(join(DL, 'plain.txt'), 'plain');
  const names = (await listed()).downloads.map((d) => d.name);
  expect(names).toContain('plain.txt');
  // The steps' own directories are root's alone; the one above them stays open, so Chromium's
  // user reaches the uploads directory beside them.
  expect(statSync(inGuest(files.FILES_DIR)).mode & 0o777).toBe(0o755);
  for (const d of ['.sums', '.sums/downloads']) expect(statSync(inGuest(`${files.FILES_DIR}/${d}`)).mode & 0o777).toBe(d === '.sums' ? 0o755 : 0o700);
  for (const n of ['link.txt', 'adir', 'pipe', '.hidden', 'half.pdf.crdownload']) expect(names).not.toContain(n);
  for (const n of ['link.txt', 'adir', 'pipe']) expect((await call(`/brw_1/downloads/${n}`)).status).toBe(404);
  for (const n of ['.hidden', 'half.pdf.crdownload']) expect((await call(`/brw_1/downloads/${n}`)).status).toBe(400);
  // A file of another user (as the proxy credentials are nobody's): the step sees only `kernel`'s.
  const asRoot = Bun.spawnSync(['node', '-e', FILES_GUEST_SCRIPT, 'stage', DL, 'root', 'plain.txt', inGuest(`${files.FILES_DIR}/.stage`), 'x1']);
  expect(JSON.parse(asRoot.stdout.toString())).toEqual({ ok: false, code: 'not_found', error: 'no such file' });
  // The directory itself swapped for a link to another place.
  const real = `${DL}.real`;
  Bun.spawnSync(['mv', DL, real]);
  symlinkSync(other, DL);
  try {
    const r = await call('/brw_1/downloads');
    // A coded 500, never a 502 the edge would swallow; a GET keeps the SDKs' retry of a 502 (Should-Retry).
    expect(r.status).toBe(500);
    expect(r.headers.get('should-retry')).toBe('true');
    expect((await r.json() as any).error).toContain('a link to another place');
    expect((await call('/brw_1/downloads/secret')).status).toBe(500);
  } finally { rmSync(DL); Bun.spawnSync(['mv', real, DL]); }
  for (const n of ['link.txt', 'pipe', '.hidden', 'half.pdf.crdownload', 'plain.txt']) rmSync(join(DL, n));
  rmSync(join(DL, 'adir'), { recursive: true });
  // A hard link of a file of Chromium's user is that user's file: listed like any.
  linkSync(join(other, 'secret'), join(DL, 'hard.txt'));
  expect((await listed()).downloads.map((d) => d.name)).toContain('hard.txt');
  rmSync(join(DL, 'hard.txt'));
});

test('a listing hashes and returns the newest 1000 files inside the guest step, and counts them all', () => {
  const d = tmp(), sums = join(tmp(), 'sums');
  for (let i = 0; i < 1005; i++) writeFileSync(join(d, `f${String(i).padStart(4, '0')}.txt`), String(i));
  const r = Bun.spawnSync(['node', '-e', FILES_GUEST_SCRIPT, 'list', d, ME, sums, '1000']);
  const a = JSON.parse(r.stdout.toString());
  expect([a.ok, a.files.length, a.count, a.total_bytes]).toEqual([true, 1000, 1005, 10 * 1 + 90 * 2 + 900 * 3 + 5 * 4]);
  // Hashed only what it returned.
  expect(readdirSync(sums).length).toBe(1000);
});

test('names that try to leave the directory are refused before the guest is asked', async () => {
  const n = execs.length;
  // A bare `..` or `.` segment never reaches a route: the URL itself drops it. These are one segment each.
  for (const bad of ['..%2F..%2Fetc%2Fpasswd', '%2Fetc%2Fpasswd', 'a%2Fb', '.bashrc', '..%2F.bashrc', 'x%00y', 'a%0Ab', `${'a'.repeat(256)}`, 'x.crdownload']) {
    for (const method of ['GET', 'HEAD', 'DELETE']) {
      const r = await call(`/brw_1/downloads/${bad}`, { method });
      expect(r.status).toBe(400);
      if (method !== 'HEAD') expect((await r.json() as any).code).toBe('bad_name');
    }
    expect((await call(`/brw_1/uploads/${bad}`, { method: 'DELETE' })).status).toBe(400);
  }
  // Every one of those was answered here, before the guest was asked.
  expect(execs.length).toBe(n);
  for (const name of ['../x', '../../etc/passwd', '/etc/passwd', '.x', 'a/b', 'a\nb', '']) {
    const r = await call(`/brw_1/uploads?name=${encodeURIComponent(name)}`, { method: 'POST', body: 'x' });
    expect(r.status).toBe(400);
  }
  expect(execs.length).toBe(n);
  expect(readdirSync(GUEST, { recursive: true }).filter((f) => String(f).endsWith('passwd'))).toEqual([]);
});

// ── uploads ─────────────────────────────────────────────────────────────────

test.skipIf(!chrome)('an upload goes into the browser; DOM.setFileInputFiles with its path, and the page reads the same bytes', async () => {
  const bytes = new Uint8Array(Array.from({ length: 50_000 }, (_, i) => (i * 13) & 0xff));
  // multipart, as curl -F file=@résumé.pdf sends it.
  const form = new FormData();
  form.append('file', new File([bytes], 'résumé.pdf', { type: 'application/pdf' }));
  const up = await call('/brw_1/uploads', { method: 'POST', body: form });
  expect(up.status).toBe(201);
  const u = await up.json() as any;
  expect(u).toEqual({ name: 'résumé.pdf', path: `${files.UPLOAD_DIR}/résumé.pdf`, size: bytes.length, sha256: sha(bytes), mime: 'application/pdf', created_at: expect.any(String) });
  expect(audits.at(-1)).toEqual({ action: 'browser.upload', status: 'ok', metadata: { name: 'résumé.pdf', bytes: bytes.length } });
  // Raw, with ?name=.
  const raw = await call('/brw_1/uploads?name=notes.txt', { method: 'POST', body: 'hello notes', headers: { 'content-type': 'application/octet-stream' } });
  expect(raw.status).toBe(201);
  expect((await raw.json() as any).sha256).toBe(sha('hello notes'));
  const l = await (await call('/brw_1/uploads')).json() as any;
  expect(l.uploads.map((f: any) => [f.name, f.path, f.size])).toEqual(expect.arrayContaining([
    ['résumé.pdf', `${files.UPLOAD_DIR}/résumé.pdf`, bytes.length], ['notes.txt', `${files.UPLOAD_DIR}/notes.txt`, 11]]));

  const c = await cdp(await startGuest());
  const s = await c.page(`${SITE}/form`);
  await Bun.sleep(300);
  const doc = await c.call('DOM.getDocument', { depth: 0 }, s);
  const input = await c.call('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '#f' }, s);
  // The path the API answered, in the guest (here, under GUEST).
  expect((await c.call('DOM.setFileInputFiles', { nodeId: input.result.nodeId, files: [inGuest(u.path)] }, s)).error).toBeUndefined();
  const read = await c.call('Runtime.evaluate', { expression: 'window.read()', awaitPromise: true, returnByValue: true }, s);
  expect(read.result.result.value).toEqual({ name: 'résumé.pdf', size: bytes.length, sha256: sha(bytes) });
  c.close();

  // The restricted filter takes exactly these paths in a file input, and no other.
  const ok = (files: string[]) => !filter.command(JSON.stringify({ id: 1, method: 'DOM.setFileInputFiles', params: { nodeId: 1, files }, sessionId: 'S' }),
    new Map([['S', { targetId: 'T', type: 'page', url: 'https://example.com/' }]])).reply;
  expect(ok([u.path])).toBe(true);
  expect(ok([`${files.DOWNLOAD_DIR}/Q3 report.pdf`])).toBe(false);
  expect(ok([`${files.UPLOAD_DIR}/../../platinum-browser/profile/Default/Cookies`])).toBe(false);

  // Removed: gone from the listing and from the browser.
  expect((await call(`/brw_1/uploads/${encodeURIComponent('résumé.pdf')}`, { method: 'DELETE' })).status).toBe(200);
  expect(existsSync(join(UPLOADS, 'résumé.pdf'))).toBe(false);
  expect((await call(`/brw_1/uploads/${encodeURIComponent('résumé.pdf')}`, { method: 'DELETE' })).status).toBe(404);
}, 60_000);

test('upload caps: one file over the cap is refused before its body is read; the total is kept', async () => {
  const n = execs.length;
  const over = await call('/brw_1/uploads?name=big.bin', { method: 'POST', body: 'x', headers: { 'content-length': String(files.uploadFileMax() + 1) } });
  expect(over.status).toBe(413);
  expect((await over.json() as any).code).toBe('payload_too_large');
  expect(execs.length).toBe(n);
  // The browser's uploads at the total cap (a sparse file: no disk): the next one is refused.
  mkdirSync(UPLOADS, { recursive: true });
  writeFileSync(join(UPLOADS, 'filler.bin'), '');
  truncateSync(join(UPLOADS, 'filler.bin'), files.UPLOAD_TOTAL_MAX);
  try {
    const full = await call('/brw_1/uploads?name=one-more.txt', { method: 'POST', body: 'x' });
    expect(full.status).toBe(413);
    expect((await full.json() as any).code).toBe('uploads_full');
    expect(existsSync(join(UPLOADS, 'one-more.txt'))).toBe(false);
    // Replacing a file of the same name counts only the new bytes.
    const same = await call('/brw_1/uploads?name=filler.bin', { method: 'POST', body: 'small now' });
    expect(same.status).toBe(201);
  } finally { rmSync(join(UPLOADS, 'filler.bin'), { force: true }); }
  // More than one part, and no part at all.
  const two = new FormData();
  two.append('a', new File(['1'], 'a.txt'));
  two.append('b', new File(['2'], 'b.txt'));
  const r2 = await call('/brw_1/uploads', { method: 'POST', body: two });
  expect(r2.status).toBe(400);
  expect((await r2.json() as any).error).toContain('one file per upload');
});

test('who may: another organization\'s key (an admin\'s too) and a browsers:read key for the bytes are refused', async () => {
  const other = api({ orgId: 'org_b', role: 'admin' });
  for (const [path, method] of [['/brw_1/downloads', 'GET'], ['/brw_1/downloads/plain.txt', 'GET'], ['/brw_1/uploads', 'GET'], ['/brw_1/uploads?name=x.txt', 'POST']] as const) {
    const r = await other(path, { method, ...(method === 'POST' ? { body: 'x' } : {}) });
    expect(r.status).toBe(403);
    expect((await r.json() as any).code).toBe('forbidden');
  }
  const reader = api({ orgId: 'org_a', role: 'member', scopes: ['browsers:read'] });
  // A download's name and hash are page content (a site picks the name): the listing needs write too.
  const list = await reader('/brw_1/downloads');
  expect(list.status).toBe(403);
  expect((await list.json() as any).error).toBe('reading a browser\'s downloads needs browsers:write');
  expect((await reader('/brw_1/uploads')).status).toBe(200);
  const bytes = await reader('/brw_1/downloads/anything.pdf');
  expect(bytes.status).toBe(403);
  expect((await bytes.json() as any).error).toBe('reading a download needs browsers:write');
  expect((await call('/brw_404/downloads')).status).toBe(404);
});
