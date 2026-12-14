// Full profiles end to end against a real Chromium, with the guest's own scripts and switches: a
// browser signs in to a local site (an httpOnly cookie, a session cookie, localStorage, an
// IndexedDB token, a saved password), the in-guest capture copies its profile directory while its
// supervisor holds, the control plane's checks and seal run over the archive, and the in-guest
// load swaps it into a second, fresh browser. The fresh browser is still signed in. The same
// sign-in through a storage-state profile is measured beside it.
//
// Each browser runs under a shell loop like the template's supervisor (image.ts): Chromium is
// started again a second after it exits. Skipped where no Chromium is found: set PT_TEST_CHROME,
// or have Playwright's in PLAYWRIGHT_BROWSERS_PATH or its cache.

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

import { afterAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createCipheriv, pbkdf2Sync, createDecipheriv } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { createServer } from 'node:net';
import { CHROMIUM_FLAGS } from '../image';
import { ARCHIVE_GUEST_SCRIPT } from '../profileArchiveGuest';
import { PROFILE_GUEST_SCRIPT } from '../profileGuest';
import {
  ArchiveInspector, PRUNED, archiveAad, archiveLimits, decryptStream, encryptStream, newDataKey, openDataKey, prunePatterns, sealDataKey,
} from '../profileArchive';
import { tar, userDataDir, zst } from '../../test/profileArchiveFixture';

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
const root = mkdtempSync(join(tmpdir(), 'pt-full-profile-'));
const loops: ChildProcess[] = [];
const servers: { stop: (f?: boolean) => void }[] = [];
afterAll(() => {
  for (const l of loops) { try { process.kill(-l.pid!, 'SIGKILL'); } catch {} }
  // Chromium's processes on these profiles, whatever became of their loop.
  for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try { if (readFileSync(`/proc/${d}/cmdline`, 'utf8').includes(`--user-data-dir=${root}`)) process.kill(+d, 'SIGKILL'); } catch {}
  }
  for (const s of servers) s.stop(true);
  rmSync(root, { recursive: true, force: true });
});

// ── a browser under a supervisor loop, and a CDP client ─────────────────────

/** A port nothing listens on now (other browsers on the machine hold ports in every range). */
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
  const loop = spawn('sh', ['-c', `while :; do rm -f '${dir}'/Singleton*; '${chrome}' ${flags} --window-size=1280,800 & c=$!; wait $c; sleep 1; done`],
    { detached: true, stdio: 'ignore' });
  loops.push(loop);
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
  return { send, visit, close: () => w.close() };
}

const mainPid = (dir: string) => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).find((d) => {
  try { const c = readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0'); return c.includes(`--user-data-dir=${dir}`) && !c.some((x) => x.startsWith('--type=')); } catch { return false; }
});

function guest(script: string, mode: string, arg: string, port?: number) {
  // The profile guest reads its DevTools port from PT_PROFILE_CDP_PORT (default 9222): no literal to rewrite.
  const env = port ? { ...process.env, PT_PROFILE_CDP_PORT: String(port) } : process.env;
  const r = spawnSync('node', ['-e', script, mode, arg], { encoding: 'utf8', timeout: 120_000, env });
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try { return JSON.parse(line); } catch { return { ok: false, error: `no answer (exit ${r.status}): ${r.stderr?.slice(-400)}` }; }
}

// ── the site: /login signs in, /me says who is signed in ────────────────────

const TOKEN = 'tok-' + Math.random().toString(36).slice(2);
const site = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(req) {
    const u = new URL(req.url);
    const cookies = Object.fromEntries((req.headers.get('cookie') ?? '').split(/;\s*/).filter(Boolean).map((c) => c.split('=')));
    if (u.pathname === '/login') {
      const h = new Headers({ 'content-type': 'text/html' });
      h.append('set-cookie', `pt_session=${TOKEN}; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax`);
      h.append('set-cookie', 'pt_tab=1; Path=/; SameSite=Lax');
      return new Response(`<script>
        localStorage.setItem('pt_user', 'alice');
        window.done = new Promise((ok, no) => { const r = indexedDB.open('app', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('auth');
          r.onsuccess = () => { const tx = r.result.transaction('auth', 'readwrite'); tx.objectStore('auth').put('${TOKEN}', 'refresh_token');
            tx.oncomplete = () => { r.result.close(); ok('signed in'); }; tx.onerror = () => no(tx.error); }; r.onerror = () => no(r.error); });
      </script>`, { headers: h });
    }
    if (u.pathname === '/me') return Response.json({ user: cookies.pt_session === TOKEN ? 'alice' : null, tab: cookies.pt_tab === '1' });
    return new Response('<p>app</p>', { headers: { 'content-type': 'text/html' } });
  },
});
servers.push(site);
const ORIGIN = `http://127.0.0.1:${site.port}`;

/** What survives, read the way the site and its scripts read it. */
const LOOK = `(async () => {
  const me = await (await fetch('/me')).json();
  const idb = await new Promise((ok) => { const r = indexedDB.open('app'); r.onupgradeneeded = () => r.transaction.abort(); r.onerror = () => ok(null);
    r.onsuccess = () => { const db = r.result; if (!db.objectStoreNames.contains('auth')) { db.close(); return ok(null); }
      const g = db.transaction('auth').objectStore('auth').get('refresh_token'); g.onsuccess = () => { db.close(); ok(g.result ?? null); }; g.onerror = () => ok(null); }; });
  return { signedIn: me.user === 'alice', sessionCookie: me.tab, localStorage: localStorage.getItem('pt_user'), indexedDB: idb };
})()`;

// ── a saved password, as Chromium stores one under --password-store=basic (the v10 key) ──

const V10_KEY = pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
const v10 = (s: string) => { const c = createCipheriv('aes-128-cbc', V10_KEY, Buffer.alloc(16, ' ')); return Buffer.concat([Buffer.from('v10'), c.update(s, 'utf8'), c.final()]); };
const unV10 = (b: Uint8Array) => { const d = createDecipheriv('aes-128-cbc', V10_KEY, Buffer.alloc(16, ' ')); return Buffer.concat([d.update(Buffer.from(b).subarray(3)), d.final()]).toString('utf8'); };
function savePassword(dir: string) {
  const db = new Database(join(dir, 'Default', 'Login Data'));
  const cols = db.query("SELECT name, \"notnull\" AS nn, dflt_value AS d, type FROM pragma_table_info('logins')").all() as { name: string; nn: number; d: unknown; type: string }[];
  const row: Record<string, unknown> = { origin_url: `${ORIGIN}/login`, signon_realm: `${ORIGIN}/`, username_value: 'alice', password_value: v10('hunter2-' + TOKEN) };
  for (const c of cols) if (c.nn && c.d === null && !(c.name in row) && c.name !== 'id') row[c.name] = /INT/i.test(c.type) ? 0 : /BLOB/i.test(c.type) ? new Uint8Array() : '';
  const names = Object.keys(row);
  db.query(`INSERT INTO logins (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...(names.map((n) => row[n]) as any[]));
  db.close();
}
function readPassword(dir: string): string | null {
  const f = join(dir, 'Default', 'Login Data');
  if (!existsSync(f)) return null;
  const db = new Database(f, { readonly: true });
  try {
    const r = db.query('SELECT password_value AS p FROM logins WHERE username_value = ?').get('alice') as { p: Uint8Array } | null;
    return r ? unV10(r.p) : null;
  } catch { return null; } finally { db.close(); }
}

/** Waits until Chromium's main process on `dir` is a new one (the supervisor restarted it) and answers. */
async function restarted(dir: string, port: number, old: string | undefined) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const p = mainPid(dir); if (p && p !== old) break; await Bun.sleep(100); }
  return cdp(port);
}

test.skipIf(!chrome)('a full profile carries a sign-in a storage state cannot: cookies, localStorage, IndexedDB and saved passwords, into a fresh Chromium', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(spawnSync(chrome!, ['--version']).stdout.toString())![1];

  // 1. Sign in on browser A.
  const a = await browser('a');
  let ca = await cdp(a.port);
  expect(await ca.visit(`${ORIGIN}/login`, 'window.done')).toBe('signed in');
  const before = await ca.visit(`${ORIGIN}/`, LOOK);
  expect(before).toEqual({ signedIn: true, sessionCookie: true, localStorage: 'alice', indexedDB: TOKEN });
  // The storage-state capture (today's profiles) of the same signed-in browser.
  const stateCapture = guest(PROFILE_GUEST_SCRIPT, 'capture', a.dir, a.port);
  expect(stateCapture.ok).toBe(true);
  ca.close();

  // 2. A saved password. Headless Chromium never confirms its save prompt, so the row goes into
  //    Login Data the way the password manager writes it, while A's Chromium is down. A first
  //    capture closes it gracefully, which also flushes the cookie store to disk; once it is back,
  //    its loop and it are stopped, the row written, and both let go.
  const stage = join(root, 'stage');
  const out = join(stage, 'a.tar.zst');
  const limits = archiveLimits();
  const pidA = mainPid(a.dir);
  const first = guest(ARCHIVE_GUEST_SCRIPT, 'archive-capture', JSON.stringify({ dir: a.dir, out: join(stage, 'first.tar.zst'), port: a.port, exclude: prunePatterns(), maxBytes: limits.maxArchiveBytes, maxUnpacked: limits.maxUnpackedBytes }));
  expect(first.ok).toBe(true);
  ca = await restarted(a.dir, a.port, pidA);
  ca.close();
  const loop = loops[0];
  process.kill(-loop.pid!, 'SIGSTOP');
  for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try { const c = readFileSync(`/proc/${d}/cmdline`, 'utf8'); if (c.includes(`--user-data-dir=${a.dir}`) && /chrom/.test(readFileSync(`/proc/${d}/comm`, 'utf8'))) process.kill(+d, 'SIGKILL'); } catch {}
  }
  await Bun.sleep(500);
  savePassword(a.dir);
  process.kill(-loop.pid!, 'SIGCONT');
  ca = await cdp(a.port);
  expect(await ca.visit(`${ORIGIN}/`, LOOK)).toMatchObject({ signedIn: true, indexedDB: TOKEN });
  ca.close();

  // 3. The full capture: the guest script closes Chromium, tars the directory, lets it start again.
  const pidBefore = mainPid(a.dir);
  const t0 = Date.now();
  const cap = guest(ARCHIVE_GUEST_SCRIPT, 'archive-capture', JSON.stringify({
    dir: a.dir, out, port: a.port, exclude: prunePatterns(), maxBytes: limits.maxArchiveBytes, maxUnpacked: limits.maxUnpackedBytes,
  }));
  const captureMs = Date.now() - t0;
  expect(cap).toMatchObject({ ok: true, path: out, chromium_version: version });
  // A's Chromium came back by itself, on the same profile, still signed in.
  ca = await restarted(a.dir, a.port, pidBefore);
  expect(await ca.visit(`${ORIGIN}/`, LOOK)).toMatchObject({ signedIn: true, localStorage: 'alice', indexedDB: TOKEN });
  ca.close();

  // 4. The control plane's side: checked whole, sealed under the version's AAD, opened again.
  const raw = readFileSync(out);
  expect(raw.length).toBe(cap.bytes);
  const inspector = new ArchiveInspector(limits);
  for (let i = 0; i < raw.length; i += 65536) await inspector.write(raw.subarray(i, i + 65536));
  const facts = await inspector.end();
  expect(facts.chromiumVersion).toBe(version);
  expect(facts.pruned).toBe(0);
  const aad = archiveAad('org_e2e', 'bpf_e2e', 1);
  const sealedKey = sealDataKey(newDataKey(), aad);
  const key = openDataKey(sealedKey.dek, aad);
  const sealed = new Uint8Array(await new Response(new Response(raw).body!.pipeThrough(encryptStream(key, aad))).arrayBuffer());
  expect(Buffer.from(sealed).includes('refresh_token')).toBe(false);
  const opened = Buffer.from(await new Response(new Response(sealed).body!.pipeThrough(decryptStream(key, aad))).arrayBuffer());
  expect(opened.equals(raw)).toBe(true);

  // 5. A fresh browser B, signed out; the archive staged in parts and loaded by the guest script.
  const b = await browser('b');
  let cb = await cdp(b.port);
  expect(await cb.visit(`${ORIGIN}/`, LOOK)).toEqual({ signedIn: false, sessionCookie: false, localStorage: null, indexedDB: null });
  cb.close();
  const parts = join(stage, 'load-b');
  mkdirSync(parts, { recursive: true, mode: 0o700 });
  const PART = Math.max(1, Math.ceil(opened.length / 3));
  let n = 0;
  for (let i = 0; i < opened.length; i += PART) writeFileSync(join(parts, `part-${String(n++).padStart(5, '0')}`), opened.subarray(i, i + PART), { mode: 0o600 });
  // Older than the profile: refused, B untouched.
  const newer = guest(ARCHIVE_GUEST_SCRIPT, 'archive-load', JSON.stringify({ dir: b.dir, stage: parts, parts: n, exclude: [...PRUNED], version: '999.0.0.0', maxEntries: limits.maxEntries }));
  expect(newer).toMatchObject({ ok: false, code: 'profile_chromium_newer' });
  const pidB = mainPid(b.dir);
  const t1 = Date.now();
  const load = guest(ARCHIVE_GUEST_SCRIPT, 'archive-load', JSON.stringify({ dir: b.dir, stage: parts, parts: n, exclude: [...PRUNED], version: facts.chromiumVersion, maxEntries: limits.maxEntries }));
  const loadMs = Date.now() - t1;
  expect(load).toEqual({ ok: true, chromium_version: version });
  cb = await restarted(b.dir, b.port, pidB);
  const full = await cb.visit(`${ORIGIN}/`, LOOK);
  cb.close();
  const fullPassword = readPassword(b.dir);
  // The staging directory and B's old profile are gone; no lock file was carried over.
  expect(existsSync(parts)).toBe(false);
  expect(readdirSync(root).filter((d) => d.startsWith('.b.'))).toEqual([]);

  // 6. The same sign-in through a storage-state profile, into a fresh browser C.
  const c = await browser('c');
  let cc = await cdp(c.port);
  const statePath = join(root, 'state.json');
  writeFileSync(statePath, JSON.stringify(stateCapture.state), { mode: 0o600 });
  expect(guest(PROFILE_GUEST_SCRIPT, 'load', statePath, c.port).ok).toBe(true);
  const state = await cc.visit(`${ORIGIN}/`, LOOK);
  cc.close();
  const statePassword = readPassword(c.dir);

  const survived = (r: typeof full, pw: string | null) => ({
    httpOnlyCookie: r.signedIn, sessionCookie: r.sessionCookie, localStorage: r.localStorage === 'alice', indexedDB: r.indexedDB === TOKEN,
    savedPassword: pw === 'hunter2-' + TOKEN,
  });
  const result = { chromium: version, full: survived(full, fullPassword), state: survived(state, statePassword),
    archive_bytes: raw.length, unpacked_bytes: facts.unpackedBytes, files: facts.files, capture_ms: captureMs, load_ms: loadMs };
  console.log(`[full-profile-e2e] ${JSON.stringify(result)}`);

  // 7. Whatever the archive checker and GNU tar might read differently, the load never swaps in a
  //    link: an archive with one, staged past the checker, is refused after unpacking and B keeps its profile.
  const linked = join(stage, 'load-linked');
  mkdirSync(linked, { recursive: true, mode: 0o700 });
  writeFileSync(join(linked, 'part-00000'), zst(tar([...userDataDir(version), { name: './Default/evil', type: '2', link: '/etc' }])), { mode: 0o600 });
  const pidB2 = mainPid(b.dir);
  const refusedLink = guest(ARCHIVE_GUEST_SCRIPT, 'archive-load', JSON.stringify({ dir: b.dir, stage: linked, parts: 1, exclude: [...PRUNED], version, maxEntries: limits.maxEntries }));
  expect(refusedLink.ok).toBe(false);
  expect(refusedLink.error).toMatch(/"Default\/evil" is a symbolic link/);
  expect(mainPid(b.dir)).toBe(pidB2);
  cb = await cdp(b.port);
  expect(await cb.visit(`${ORIGIN}/`, LOOK)).toMatchObject({ signedIn: true, indexedDB: TOKEN });
  cb.close();
  expect(readdirSync(root).filter((d) => d.startsWith('.b.'))).toEqual([]);

  // The key proof: B is signed in, its IndexedDB intact, its saved password there.
  expect(result.full).toEqual({ httpOnlyCookie: true, sessionCookie: false, localStorage: true, indexedDB: true, savedPassword: true });
  // Today's profiles carry the cookies (session ones too, read live over CDP) and localStorage only.
  expect(result.state).toEqual({ httpOnlyCookie: true, sessionCookie: true, localStorage: true, indexedDB: false, savedPassword: false });
}, 120_000);
