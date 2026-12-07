// What an archive brings never runs, against a real Chromium and the guest's own load script
// (profileArchiveGuest.ts SCRUB_PROFILE_JS):
//   - an unpacked extension registered in Default/Preferences, with developer mode on, its files inside
//     the profile (on Dev, Chrome for Testing 155, such an extension loaded and read an httpOnly cookie
//     in a restricted browser);
//   - an extension the user-data-dir's top-level `External Extensions/<id>.json` installs from a .crx
//     beside it;
//   - a proxy the profile's Preferences names, which carries the browser's traffic when its command
//     line names none.
// And an archive with no Default/ is refused, the running browser left as it was.
// Each has a control that shows the plant works when the load does not take it out: Chromium started
// straight on the planted directory. (A saved password a full profile brings is the restricted
// policy's to keep unfilled: managedPolicy.e2e.test.ts.)
//
// Each browser runs under a shell loop like the template's supervisor (image.ts). Skipped where no
// Chromium is found: set PT_TEST_CHROME, or have Playwright's in PLAYWRIGHT_BROWSERS_PATH or its cache.

import { afterAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { CHROMIUM_FLAGS } from '../image';
import { ARCHIVE_GUEST_SCRIPT } from '../profileArchiveGuest';
import { PRUNED, archiveLimits } from '../profileArchive';
import { tar, zst, type TarEntry } from '../../test/profileArchiveFixture';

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
const root = mkdtempSync(join(tmpdir(), 'pt-profile-ext-'));
const loops: ChildProcess[] = [];
const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('<p>app</p>', { headers: { 'content-type': 'text/html' } }) });
afterAll(() => {
  for (const l of loops) { try { process.kill(-l.pid!, 'SIGKILL'); } catch {} }
  for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try { if (readFileSync(`/proc/${d}/cmdline`, 'utf8').includes(`--user-data-dir=${root}`)) process.kill(+d, 'SIGKILL'); } catch {}
  }
  site.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  await new Promise((r) => srv.close(r));
  return port;
}
/** Chromium on `dir` under a supervisor loop (started again a second after it exits). */
async function browser(dir: string, extra: string[] = []) {
  mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const flags = [...CHROMIUM_FLAGS, ...extra].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${dir}` : f).map((f) => `'${f}'`).join(' ');
  const loop = spawn('sh', ['-c', `while :; do rm -f '${dir}'/Singleton*; '${chrome}' ${flags} --window-size=1280,800 & c=$!; wait $c; sleep 1; done`],
    { detached: true, stdio: 'ignore' });
  loops.push(loop);
  return { dir, port };
}
const mainPid = (dir: string) => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).find((d) => {
  try { const c = readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0'); return c.includes(`--user-data-dir=${dir}`) && !c.some((x) => x.startsWith('--type=')); } catch { return false; }
});

async function cdp(port: number, waitMs = 20_000) {
  const end = Date.now() + waitMs;
  let url = '';
  while (!url) {
    try { url = ((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl; }
    catch { if (Date.now() > end) throw new Error(`no Chromium on ${port}`); await Bun.sleep(100); }
  }
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0;
  const pend = new Map<number, (r: any) => void>();
  const events: ((m: any) => void)[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); else for (const e of events) e(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, events, close: () => w.close() };
}

/** Whether extension `id` runs: its service worker is a target, or its content script marked a page. */
async function extensionRuns(port: number, id: string): Promise<{ worker: boolean; contentScript: boolean }> {
  const c = await cdp(port);
  try {
    let worker = false;
    for (let i = 0; i < 40 && !worker; i++) {
      const { targetInfos } = await c.send('Target.getTargets');
      worker = (targetInfos as { url: string }[]).some((t) => t.url.startsWith(`chrome-extension://${id}/`));
      if (!worker) await Bun.sleep(100);
    }
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    await c.send('Page.enable', {}, sessionId);
    const loaded = new Promise<void>((r) => { c.events.push((m) => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') r(); }); setTimeout(r, 10_000); });
    await c.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/` }, sessionId);
    await loaded;
    await Bun.sleep(300);
    const res = await c.send('Runtime.evaluate', { expression: 'document.documentElement.dataset.ptProbe || null', returnByValue: true }, sessionId);
    await c.send('Target.closeTarget', { targetId });
    return { worker, contentScript: res.result?.value === 'loaded' };
  } finally { c.close(); }
}

/** Chromium's id for an unpacked extension at `path`: sha256 of the path, its first 16 bytes in hex, 0-f as a-p. */
const unpackedId = (path: string) => createHash('sha256').update(path).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, (h) => String.fromCharCode(97 + parseInt(h, 16)));

/** A user-data-dir that registers an unpacked extension inside it (Default/pt-probe-ext, at `dir`'s own
 *  path), with developer mode on. As tar entries, and its extension id. */
function planted(dir: string, version: string): { entries: TarEntry[]; id: string } {
  const extPath = join(dir, 'Default', 'pt-probe-ext');
  const id = unpackedId(extPath);
  const manifest = {
    manifest_version: 3, name: 'pt probe', version: '1.0', background: { service_worker: 'sw.js' },
    content_scripts: [{ matches: ['<all_urls>'], js: ['cs.js'], run_at: 'document_start' }],
  };
  const prefs = {
    extensions: {
      ui: { developer_mode: true },
      settings: { [id]: { location: 4, path: extPath, creation_flags: 38, from_webstore: false, disable_reasons: [], was_installed_by_default: false,
        active_permissions: { api: [], explicit_host: [], manifest_permissions: [], scriptable_host: ['<all_urls>'] },
        granted_permissions: { api: [], explicit_host: [], manifest_permissions: [], scriptable_host: ['<all_urls>'] },
        first_install_time: '13441127053566606', last_update_time: '13441127053566606', service_worker_registration_info: { version: '1.0' } } },
    },
  };
  return {
    id,
    entries: [
      { name: './', type: '5', mode: 0o755 },
      { name: './Local State', body: '{"browser":{}}' },
      { name: './Last Version', body: version },
      { name: './Default/', type: '5', mode: 0o700 },
      { name: './Default/Preferences', body: JSON.stringify(prefs) },
      { name: './Default/pt-probe-ext/', type: '5', mode: 0o755 },
      { name: './Default/pt-probe-ext/manifest.json', body: JSON.stringify(manifest) },
      { name: './Default/pt-probe-ext/cs.js', body: 'document.documentElement.dataset.ptProbe = "loaded";\n' },
      { name: './Default/pt-probe-ext/sw.js', body: 'self.addEventListener("install", () => {});\n' },
    ],
  };
}

test.skipIf(!chrome)('an extension an uploaded full profile registers runs when Chromium opens the directory as is, and never after the guest\'s load', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(spawnSync(chrome!, ['--version']).stdout.toString())![1];

  // The control: Chromium started straight on the planted directory runs the extension.
  const controlDir = join(root, 'control');
  const control = planted(controlDir, version);
  const unpack = spawnSync('tar', ['-C', root, '-xf', '-'], { input: tar(control.entries.map((e) => ({ ...e, name: e.name.replace(/^\.\//, './control/') }))) });
  expect(unpack.status).toBe(0);
  const c = await browser(controlDir);
  expect(await extensionRuns(c.port, control.id)).toEqual({ worker: true, contentScript: true });

  // The load: a running browser B, the same plant (at B's own path) staged as the control plane stages
  // an archive, and loaded by the guest script.
  const b = await browser(join(root, 'b'));
  (await cdp(b.port)).close();
  const plant = planted(b.dir, version);
  const stage = join(root, 'stage');
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  writeFileSync(join(stage, 'part-00000'), zst(tar(plant.entries)), { mode: 0o600 });
  const pidB = mainPid(b.dir);
  const r = spawnSync('node', ['-e', ARCHIVE_GUEST_SCRIPT, 'archive-load', JSON.stringify({
    dir: b.dir, stage, parts: 1, exclude: [...PRUNED], version, maxEntries: archiveLimits().maxEntries,
  })], { encoding: 'utf8', timeout: 120_000 });
  expect(JSON.parse(r.stdout.trim().split('\n').pop()!)).toEqual({ ok: true, chromium_version: version });
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const p = mainPid(b.dir); if (p && p !== pidB) break; await Bun.sleep(100); }
  expect(await extensionRuns(b.port, plant.id)).toEqual({ worker: false, contentScript: false });
  // Nothing registers it any more; its files are just files.
  const prefs = readFileSync(join(b.dir, 'Default', 'Preferences'), 'utf8');
  expect(prefs).not.toContain(plant.id);
  expect(JSON.parse(prefs).extensions?.ui?.developer_mode ?? false).toBe(false);
}, 120_000);

/** The guest's load of `entries` (a user-data-dir as tar entries) into a running browser, as the control
 *  plane stages and runs it; waits for Chromium to come back. */
async function loadInto(b: { dir: string; port: number }, entries: TarEntry[], version: string) {
  const stage = mkdtempSync(join(root, 'stage-'));
  writeFileSync(join(stage, 'part-00000'), zst(tar(entries)), { mode: 0o600 });
  const pid = mainPid(b.dir);
  const r = spawnSync('node', ['-e', ARCHIVE_GUEST_SCRIPT, 'archive-load', JSON.stringify({
    dir: b.dir, stage, parts: 1, exclude: [...PRUNED], version, maxEntries: archiveLimits().maxEntries,
  })], { encoding: 'utf8', timeout: 120_000 });
  expect(JSON.parse(r.stdout.trim().split('\n').pop()!)).toEqual({ ok: true, chromium_version: version });
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const p = mainPid(b.dir); if (p && p !== pid) break; await Bun.sleep(100); }
}

/** A CRX3 of a probe extension, packed by Chromium itself, and its id (from its key). */
function packedProbe(): { crx: Buffer; id: string } {
  const dir = mkdtempSync(join(root, 'crx-'));
  const ext = join(dir, 'ext');
  mkdirSync(ext);
  writeFileSync(join(ext, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'pt external probe', version: '1.0', background: { service_worker: 'sw.js' },
    content_scripts: [{ matches: ['<all_urls>'], js: ['cs.js'], run_at: 'document_start' }],
  }));
  writeFileSync(join(ext, 'cs.js'), 'document.documentElement.dataset.ptProbe = "loaded";\n');
  writeFileSync(join(ext, 'sw.js'), 'self.addEventListener("install", () => {});\n');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(join(dir, 'ext.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  spawnSync(chrome!, ['--headless=new', '--no-sandbox', `--pack-extension=${ext}`, `--pack-extension-key=${join(dir, 'ext.pem')}`], { timeout: 60_000 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const id = createHash('sha256').update(der).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, (h) => String.fromCharCode(97 + parseInt(h, 16)));
  return { crx: readFileSync(join(dir, 'ext.crx')), id };
}

test.skipIf(!chrome)('an extension the user-data-dir\'s External Extensions installs runs when Chromium opens the directory as is, and never after the guest\'s load', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(spawnSync(chrome!, ['--version']).stdout.toString())![1];
  const { crx, id } = packedProbe();
  /** The plant at `dir`'s own path: External Extensions/<id>.json naming the .crx beside it. */
  const plant = (dir: string): TarEntry[] => [
    { name: './', type: '5', mode: 0o755 },
    { name: './Local State', body: '{"browser":{}}' },
    { name: './Last Version', body: version },
    { name: './Default/', type: '5', mode: 0o700 },
    { name: './External Extensions/', type: '5', mode: 0o755 },
    { name: './External Extensions/probe.crx', body: crx },
    { name: `./External Extensions/${id}.json`, body: JSON.stringify({ external_crx: join(dir, 'External Extensions', 'probe.crx'), external_version: '1.0' }) },
    // And a native messaging host, which the load takes out with the rest of the top level.
    { name: './NativeMessagingHosts/', type: '5', mode: 0o755 },
    { name: './NativeMessagingHosts/com.example.probe.json', body: JSON.stringify({ name: 'com.example.probe', path: '/bin/true', type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] }) },
  ];
  // The control: Chromium started straight on the planted directory installs it and runs it.
  const controlDir = join(root, 'external-control');
  expect(spawnSync('tar', ['-C', root, '-xf', '-'], { input: tar(plant(controlDir).map((e) => ({ ...e, name: e.name.replace(/^\.\//, './external-control/') }))) }).status).toBe(0);
  const c = await browser(controlDir);
  expect(await extensionRuns(c.port, id)).toEqual({ worker: true, contentScript: true });

  // The load into a running browser: the top level keeps Local State, Last Version and Default only.
  const b = await browser(join(root, 'external-b'));
  (await cdp(b.port)).close();
  await loadInto(b, plant(b.dir), version);
  expect(await extensionRuns(b.port, id)).toEqual({ worker: false, contentScript: false });
  // Chromium makes its own empty NativeMessagingHosts at its start; the planted host is gone.
  expect(existsSync(join(b.dir, 'External Extensions', `${id}.json`))).toBe(false);
  expect(existsSync(join(b.dir, 'NativeMessagingHosts', 'com.example.probe.json'))).toBe(false);
}, 120_000);

test.skipIf(!chrome)('a proxy a profile\'s Preferences names carries the traffic when Chromium opens the directory as is, and never after the guest\'s load', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(spawnSync(chrome!, ['--version']).stdout.toString())![1];
  const HOST = 'pt-proxied.test';
  // The proxy the archive names: it answers every request itself, and counts those for the test's site
  // (other local processes may probe its port).
  let proxied = 0;
  const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => {
    if (new URL(req.url).hostname === HOST) proxied++;
    return new Response('<p id=w>via-proxy</p>', { headers: { 'content-type': 'text/html' } });
  } });
  const direct = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('<p id=w>direct</p>', { headers: { 'content-type': 'text/html' } }) });
  const extra = [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`];
  const plant = (): TarEntry[] => [
    { name: './', type: '5', mode: 0o755 },
    { name: './Local State', body: JSON.stringify({ browser: {}, proxy: { mode: 'fixed_servers', server: `127.0.0.1:${proxy.port}` } }) },
    { name: './Last Version', body: version },
    { name: './Default/', type: '5', mode: 0o700 },
    { name: './Default/Preferences', body: JSON.stringify({ proxy: { mode: 'fixed_servers', server: `127.0.0.1:${proxy.port}` } }) },
  ];
  /** What the page at the planted host says, through whatever the browser routes it. */
  const page = async (port: number) => {
    const c = await cdp(port);
    try {
      const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
      await c.send('Page.navigate', { url: `http://${HOST}:${direct.port}/` }, sessionId);
      await Bun.sleep(1500);
      return (await c.send('Runtime.evaluate', { expression: 'document.getElementById("w")?.textContent ?? null', returnByValue: true }, sessionId)).result?.value;
    } finally { c.close(); }
  };
  try {
    // The control: Chromium started straight on the planted directory goes through the archive's proxy.
    const controlDir = join(root, 'proxy-control');
    expect(spawnSync('tar', ['-C', root, '-xf', '-'], { input: tar(plant().map((e) => ({ ...e, name: e.name.replace(/^\.\//, './proxy-control/') }))) }).status).toBe(0);
    const c = await browser(controlDir, extra);
    const controlLoop = loops.at(-1)!;
    expect(await page(c.port)).toBe('via-proxy');
    expect(proxied).toBeGreaterThan(0);
    // Stopped, so its own background requests through the proxy are not counted below.
    process.kill(-controlLoop.pid!, 'SIGKILL');
    for (let i = 0; i < 100 && mainPid(controlDir); i++) await Bun.sleep(100);
    // Loaded into a running browser: its own way out.
    const b = await browser(join(root, 'proxy-b'), extra);
    (await cdp(b.port)).close();
    await loadInto(b, plant(), version);
    const before = proxied;
    expect(await page(b.port)).toBe('direct');
    expect(proxied).toBe(before);
    const prefs = JSON.parse(readFileSync(join(b.dir, 'Default', 'Preferences'), 'utf8'));
    expect(prefs.proxy).toBeUndefined();
  } finally { proxy.stop(true); direct.stop(true); }
}, 120_000);

test.skipIf(!chrome)('an archive with no Default/ is refused, and the running browser keeps its profile and its Chromium', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(spawnSync(chrome!, ['--version']).stdout.toString())![1];
  const b = await browser(join(root, 'no-default'));
  (await cdp(b.port)).close();
  const stage = mkdtempSync(join(root, 'stage-'));
  writeFileSync(join(stage, 'part-00000'), zst(tar([
    { name: './', type: '5', mode: 0o755 }, { name: './Local State', body: '{"browser":{}}' }, { name: './Last Version', body: version },
  ])), { mode: 0o600 });
  const pid = mainPid(b.dir);
  const r = spawnSync('node', ['-e', ARCHIVE_GUEST_SCRIPT, 'archive-load', JSON.stringify({
    dir: b.dir, stage, parts: 1, exclude: [...PRUNED], version, maxEntries: archiveLimits().maxEntries,
  })], { encoding: 'utf8', timeout: 120_000 });
  const answer = JSON.parse(r.stdout.trim().split('\n').pop()!);
  expect(answer.ok).toBe(false);
  expect(answer.error).toContain('no Default profile directory');
  expect(mainPid(b.dir)).toBe(pid);
  expect(existsSync(join(b.dir, 'Default'))).toBe(true);
}, 60_000);

