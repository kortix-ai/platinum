// load-profile against a real Chromium, with the guest's own scripts and switches: a RUNNING
// browser signed in as bob is given alice's profile.
//
//   - state: Chromium starts again on an empty profile directory (profileArchiveGuest.ts
//     archive-wipe) and alice's state is loaded into it as a create loads it; bob's open tab, which
//     keeps writing his cookie and localStorage, his IndexedDB and his Cache Storage are all gone;
//   - full (profileArchiveGuest.ts archive-load, as a create runs it): alice's whole profile
//     directory replaces bob's, Chromium restarts on it (an open CDP client is closed), and nothing
//     of bob's is left, IndexedDB included.
//
// Each browser runs under a shell loop like the template's supervisor (image.ts). Skipped where no
// Chromium is found: set PT_TEST_CHROME, or have Playwright's in PLAYWRIGHT_BROWSERS_PATH or its cache.

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

import { afterAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { CHROMIUM_FLAGS } from '../image';
import { ARCHIVE_GUEST_SCRIPT } from '../profileArchiveGuest';
import { PROFILE_GUEST_SCRIPT } from '../profileGuest';
import { PRUNED, archiveLimits, prunePatterns } from '../profileArchive';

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
const root = mkdtempSync(join(tmpdir(), 'pt-profile-load-'));
const loops: ChildProcess[] = [];
const servers: { stop: (f?: boolean) => void }[] = [];
afterAll(() => {
  for (const l of loops) { try { process.kill(-l.pid!, 'SIGKILL'); } catch {} }
  for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try { if (readFileSync(`/proc/${d}/cmdline`, 'utf8').includes(`--user-data-dir=${root}`)) process.kill(+d, 'SIGKILL'); } catch {}
  }
  for (const s of servers) s.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  await new Promise((r) => srv.close(r));
  return port;
}
async function browser(name: string) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${dir}` : f).map((f) => `'${f}'`).join(' ');
  loops.push(spawn('sh', ['-c', `while :; do rm -f '${dir}'/Singleton*; '${chrome}' ${flags} --window-size=1280,800 & c=$!; wait $c; sleep 1; done`],
    { detached: true, stdio: 'ignore' }));
  return { dir, port };
}

async function cdp(port: number, waitMs = 20_000) {
  const end = Date.now() + waitMs;
  let url = '';
  while (!url) {
    try { url = ((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl; }
    catch { if (Date.now() > end) throw new Error(`no Chromium on ${port}`); await Bun.sleep(100); }
  }
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let open = true;
  const closed = new Promise<void>((r) => { w.addEventListener('close', () => { open = false; r(); }); });
  let id = 0;
  const pend = new Map<number, (r: any) => void>();
  const events: ((m: any) => void)[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); else for (const e of events) e(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  /** A tab at `url`, loaded; `expr` evaluated in it (promises awaited). */
  const visit = async (url: string, expr: string) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    const loaded = new Promise<void>((r) => { events.push((m) => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') r(); }); setTimeout(r, 10_000); });
    await send('Page.navigate', { url }, sessionId);
    await loaded;
    const res = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    await send('Target.closeTarget', { targetId });
    if (res.exceptionDetails) throw new Error(`page script failed: ${JSON.stringify(res.exceptionDetails).slice(0, 300)}`);
    return res.result.value;
  };
  return { send, visit, closed, isOpen: () => open, close: () => w.close() };
}

const mainPid = (dir: string) => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).find((d) => {
  try { const c = readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0'); return c.includes(`--user-data-dir=${dir}`) && !c.some((x) => x.startsWith('--type=')); } catch { return false; }
});
async function restarted(dir: string, port: number, old: string | undefined) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const p = mainPid(dir); if (p && p !== old) break; await Bun.sleep(100); }
  return cdp(port);
}
function guest(script: string, mode: string, ...args: string[]) {
  // The state script reads this test browser's DevTools port from PT_PROFILE_CDP_PORT (stateScript).
  const port = script.startsWith(STATE_PORT_TAG) ? script.slice(STATE_PORT_TAG.length, script.indexOf('\n')) : null;
  if (port !== null) script = script.slice(script.indexOf('\n') + 1);
  const r = spawnSync('node', ['-e', script, mode, ...args], { encoding: 'utf8', timeout: 120_000, env: port === null ? process.env : { ...process.env, PT_PROFILE_CDP_PORT: port } });
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try { return JSON.parse(line); } catch { return { ok: false, error: `no answer (exit ${r.status}): ${r.stderr?.slice(-400)}` }; }
}
/** The state script, talking to this test browser's DevTools port instead of the guest's 9222: guest() reads the port from a first line and passes it as PT_PROFILE_CDP_PORT. */
const STATE_PORT_TAG = '//port=';
const stateScript = (port: number) => `${STATE_PORT_TAG}${port}\n${PROFILE_GUEST_SCRIPT}`;

// ── two sites (different hosts, so different cookie jars): /login?u= signs in, /me says who ──

function site() {
  return Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const u = new URL(req.url);
      const cookies = Object.fromEntries((req.headers.get('cookie') ?? '').split(/;\s*/).filter(Boolean).map((c) => c.split('=')));
      if (u.pathname === '/login') {
        const who = u.searchParams.get('u') ?? 'nobody';
        const h = new Headers({ 'content-type': 'text/html' });
        h.append('set-cookie', `pt_session=${who}; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax`);
        h.append('set-cookie', `pt_${who}_only=1; Max-Age=86400; Path=/; SameSite=Lax`);
        return new Response(`<script>
          localStorage.setItem('pt_user', '${who}'); localStorage.setItem('pt_${who}_only', '1');
          window.done = new Promise((ok, no) => { const r = indexedDB.open('app', 1);
            r.onupgradeneeded = () => r.result.createObjectStore('auth');
            r.onsuccess = () => { const tx = r.result.transaction('auth', 'readwrite'); tx.objectStore('auth').put('${who}', 'user');
              tx.oncomplete = () => { r.result.close(); ok('signed in'); }; tx.onerror = () => no(tx.error); }; r.onerror = () => no(r.error); });
        </script>`, { headers: h });
      }
      if (u.pathname === '/me') return Response.json({ user: cookies.pt_session ?? null, cookies: Object.keys(cookies).sort() });
      return new Response('<p>app</p>', { headers: { 'content-type': 'text/html' } });
    },
  });
}
const s1 = site(), s2 = site();
servers.push(s1, s2);
const ONE = `http://127.0.0.1:${s1.port}`, TWO = `http://localhost:${s2.port}`;

/** What the browser holds, read the way the site and its scripts read it. */
const LOOK = `(async () => {
  const me = await (await fetch('/me')).json();
  const idb = await new Promise((ok) => { const r = indexedDB.open('app'); r.onupgradeneeded = () => r.transaction.abort(); r.onerror = () => ok(null);
    r.onsuccess = () => { const db = r.result; if (!db.objectStoreNames.contains('auth')) { db.close(); return ok(null); }
      const g = db.transaction('auth').objectStore('auth').get('user'); g.onsuccess = () => { db.close(); ok(g.result ?? null); }; g.onerror = () => ok(null); }; });
  const ls = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); ls[k] = localStorage.getItem(k); }
  return { user: me.user, cookies: me.cookies, localStorage: ls, indexedDB: idb };
})()`;

async function signIn(port: number, who: string, origins: string[]) {
  const c = await cdp(port);
  for (const o of origins) expect(await c.visit(`${o}/login?u=${who}`, 'window.done')).toBe('signed in');
  c.close();
}

test.skipIf(!chrome)('load-profile, state: bob\'s running browser, an open tab writing back and IndexedDB and Cache Storage included, holds alice\'s state and nothing of bob\'s', async () => {
  // Alice's state, as save-profile captures it.
  const a = await browser('state-a');
  await signIn(a.port, 'alice', [ONE]);
  const captured = guest(stateScript(a.port), 'capture', a.dir);
  expect(captured.ok).toBe(true);
  expect(captured.state.origins.map((o: any) => o.origin)).toEqual([ONE]);

  // Bob, signed in on both sites, with stores a state capture never sees (IndexedDB, Cache Storage)
  // and a tab that keeps writing his cookie and localStorage back every 200 ms.
  const b = await browser('state-b');
  await signIn(b.port, 'bob', [ONE, TWO]);
  const cb = await cdp(b.port);
  expect(await cb.visit(`${ONE}/`, `(async () => { const c = await caches.open('app'); await c.put('/x', new Response('bob-cached')); return 'cached'; })()`)).toBe('cached');
  const { targetId } = await cb.send('Target.createTarget', { url: `${ONE}/` });
  const { sessionId } = await cb.send('Target.attachToTarget', { targetId, flatten: true });
  await Bun.sleep(500);
  await cb.send('Runtime.evaluate', { expression: `setInterval(() => { document.cookie = 'pt_js=bob; max-age=86400; path=/'; localStorage.setItem('pt_user', 'bob'); localStorage.setItem('pt_spa_token', 'bob-spa'); }, 200); 'ok'` }, sessionId);
  await Bun.sleep(500);
  const pid = mainPid(b.dir);

  // Before: the create's load into the running browser only adds. Bob's items stay, the tab writes his back.
  const m = await browser('state-merge');
  await signIn(m.port, 'bob', [ONE, TWO]);
  const file = join(root, 'alice.json');
  writeFileSync(file, JSON.stringify(captured.state), { mode: 0o600 });
  expect(guest(stateScript(m.port), 'load', file).ok).toBe(true);
  const merged = guest(stateScript(m.port), 'capture', m.dir).state;
  const bobLeft = (st: any) => st.cookies.filter((x: any) => x.name === 'pt_bob_only' || x.name === 'pt_js' || x.value === 'bob').length
    + st.origins.reduce((n: number, o: any) => n + o.localStorage.filter((i: any) => i.name === 'pt_bob_only' || i.value === 'bob' || i.value === 'bob-spa').length, 0);
  expect(bobLeft(merged)).toBeGreaterThan(0);

  // load-profile: an empty profile directory (Chromium restarts on it), then the create's load.
  const stage = join(root, 'stage-wipe');
  const t0 = Date.now();
  const w = guest(ARCHIVE_GUEST_SCRIPT, 'archive-wipe', JSON.stringify({ dir: b.dir, stage }));
  expect(w).toEqual({ ok: true });
  const back = await restarted(b.dir, b.port, pid);
  back.close();
  writeFileSync(file, JSON.stringify(captured.state), { mode: 0o600 });
  const r = guest(stateScript(b.port), 'load', file);
  const loadMs = Date.now() - t0;
  expect(r).toMatchObject({ ok: true, cookies: captured.state.cookies.length, origins: 1 });
  expect(mainPid(b.dir)).not.toBe(pid);
  // The writing tab went with the old Chromium, and so did the CDP client that opened it.
  await Promise.race([cb.closed, Bun.sleep(5_000)]);
  expect(cb.isOpen()).toBe(false);
  await Bun.sleep(1_500);

  const c = await cdp(b.port);
  const CACHED = `(async () => { const c = await caches.open('app'); const r = await c.match('/x'); return r ? await r.text() : null; })()`;
  const one = { ...(await c.visit(`${ONE}/`, LOOK)), cache: await c.visit(`${ONE}/`, CACHED) };
  const two = await c.visit(`${TWO}/`, LOOK);
  c.close();
  expect(one).toEqual({ user: 'alice', cookies: ['pt_alice_only', 'pt_session'], localStorage: { pt_user: 'alice', pt_alice_only: '1' }, indexedDB: null, cache: null });
  expect(two).toEqual({ user: null, cookies: [], localStorage: {}, indexedDB: null });
  const after = guest(stateScript(b.port), 'capture', b.dir).state;
  expect(bobLeft(after)).toBe(0);
  expect(after.cookies.map((x: any) => `${x.domain}|${x.name}`).sort()).toEqual(captured.state.cookies.map((x: any) => `${x.domain}|${x.name}`).sort());
  expect(existsSync(file)).toBe(false);
  console.log(`[profile-load-e2e] ${JSON.stringify({ mode: 'state', wipe_and_load_ms: loadMs, cookies: r.cookies,
    bob_items_left_after_merge_load: bobLeft(merged), bob_items_left_after_load_profile: bobLeft(after) })}`);
}, 120_000);

test.skipIf(!chrome)('load-profile, full: alice\'s whole profile directory replaces a running browser\'s, Chromium restarts on it and its CDP clients are closed', async () => {
  const limits = archiveLimits();
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(spawnSync(chrome!, ['--version']).stdout.toString())![1];
  // Alice's full profile, as save-profile format full captures it.
  const a = await browser('full-a');
  await signIn(a.port, 'alice', [ONE]);
  const stage = join(root, 'stage');
  const out = join(stage, 'alice.tar.zst');
  const cap = guest(ARCHIVE_GUEST_SCRIPT, 'archive-capture', JSON.stringify({ dir: a.dir, out, port: a.port, exclude: prunePatterns(), maxBytes: limits.maxArchiveBytes, maxUnpacked: limits.maxUnpackedBytes }));
  expect(cap).toMatchObject({ ok: true, chromium_version: version });

  // Bob, running and signed in on both sites, with a CDP client attached.
  const b = await browser('full-b');
  await signIn(b.port, 'bob', [ONE, TWO]);
  const watcher = await cdp(b.port);
  const pid = mainPid(b.dir);
  // The archive staged in parts, as the control plane stages it, then loaded by the guest script.
  const parts = join(stage, 'load-b');
  mkdirSync(parts, { recursive: true, mode: 0o700 });
  const raw = readFileSync(out);
  const PART = Math.max(1, Math.ceil(raw.length / 2));
  let n = 0;
  for (let i = 0; i < raw.length; i += PART) writeFileSync(join(parts, `part-${String(n++).padStart(5, '0')}`), raw.subarray(i, i + PART), { mode: 0o600 });
  const t0 = Date.now();
  const load = guest(ARCHIVE_GUEST_SCRIPT, 'archive-load', JSON.stringify({ dir: b.dir, stage: parts, parts: n, exclude: [...PRUNED], version: cap.chromium_version, maxEntries: limits.maxEntries }));
  expect(load).toEqual({ ok: true, chromium_version: version });
  const c = await restarted(b.dir, b.port, pid);
  const loadMs = Date.now() - t0;
  // Chromium restarted, so the open CDP client was closed.
  expect(mainPid(b.dir)).not.toBe(pid);
  await Promise.race([watcher.closed, Bun.sleep(5_000)]);
  expect(watcher.isOpen()).toBe(false);

  const one = await c.visit(`${ONE}/`, LOOK);
  const two = await c.visit(`${TWO}/`, LOOK);
  c.close();
  // Alice, IndexedDB included; nothing of bob's on either site.
  expect(one).toEqual({ user: 'alice', cookies: ['pt_alice_only', 'pt_session'], localStorage: { pt_user: 'alice', pt_alice_only: '1' }, indexedDB: 'alice' });
  expect(two).toEqual({ user: null, cookies: [], localStorage: {}, indexedDB: null });
  expect(existsSync(parts)).toBe(false);
  console.log(`[profile-load-e2e] ${JSON.stringify({ mode: 'full', archive_bytes: raw.length, load_ms: loadMs })}`);
}, 120_000);
