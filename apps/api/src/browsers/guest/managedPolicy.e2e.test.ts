// Managed policies in a real Chromium:
//   - every browser's (image.ts basePolicy, BASE_POLICY_FILE): an extension the user-data-dir's
//     top-level `External Extensions/<id>.json` installs from a .crx runs without it, and never with
//     it; an extension a create attaches (--load-extension, with extensionsGuest.ts extensionPolicy in
//     the file that sorts after it) still runs beside it;
//   - a restricted browser's (image.ts restrictedPolicy): a saved password a full profile holds is
//     filled into its site's sign-in form after a client's click, where the page (so the client) reads
//     it, without PasswordManagerBlocklist, and never with it.
//
// Chromium reads managed policy only from a fixed system directory, so this file runs only where
// PT_TEST_POLICY_DIR names that directory, writable by the test (Chrome for Testing:
// /etc/opt/chrome_for_testing/policies/managed, inside a private mount namespace as tests.yml runs it).
// Elsewhere it is skipped.

import { afterAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createCipheriv, createHash, createPublicKey, generateKeyPairSync, pbkdf2Sync } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { BASE_POLICY_FILE, CHROMIUM_FLAGS, RESTRICTED_POLICY_FILE, basePolicy, restrictedPolicy } from '../image';
import { EXTENSION_POLICY_FILE, extensionPolicy } from '../extensionsGuest';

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
const POLICY_DIR = process.env.PT_TEST_POLICY_DIR;
const run = !!chrome && !!POLICY_DIR && existsSync(POLICY_DIR);
const root = mkdtempSync(join(tmpdir(), 'pt-base-policy-'));
const procs: ChildProcess[] = [];
const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('<p>app</p>', { headers: { 'content-type': 'text/html' } }) });
const policyFile = (f: string) => join(POLICY_DIR!, basename(f));
afterAll(() => {
  for (const p of procs) { try { p.kill('SIGKILL'); } catch {} }
  if (POLICY_DIR) for (const f of [BASE_POLICY_FILE, EXTENSION_POLICY_FILE, RESTRICTED_POLICY_FILE]) rmSync(policyFile(f), { force: true });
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
async function start(dir: string, extra: string[] = []): Promise<{ port: number; stop: () => void }> {
  const port = await freePort();
  const flags = [...CHROMIUM_FLAGS, ...extra].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${dir}` : f);
  const p = spawn(chrome!, [...flags, 'about:blank'], { stdio: 'ignore' });
  procs.push(p);
  for (let i = 0; i < 200; i++) { if (await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false)) break; await Bun.sleep(100); }
  return { port, stop: () => p.kill('SIGKILL') };
}
/** Whether extension `id` runs: its service worker is a target, or its content script marked a page. */
async function runs(port: number, id: string): Promise<boolean> {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const w = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let n = 0;
  const pend = new Map<number, (x: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x.result ?? x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => { const i = ++n; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, sessionId })); });
  try {
    for (let i = 0; i < 40; i++) {
      const { targetInfos } = await send('Target.getTargets');
      if ((targetInfos as { url: string }[]).some((t) => t.url.startsWith(`chrome-extension://${id}/`))) return true;
      await Bun.sleep(100);
    }
    const { targetId } = await send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await Bun.sleep(1500);
    const r = await send('Runtime.evaluate', { expression: 'document.documentElement.dataset.ptProbe || null', returnByValue: true }, sessionId);
    return r.result?.value === 'loaded';
  } finally { w.close(); }
}

const idOf = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, (h) => String.fromCharCode(97 + parseInt(h, 16)));
function probeDir(name: string): string {
  const ext = join(root, name);
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(ext, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name, version: '1.0', background: { service_worker: 'sw.js' },
    content_scripts: [{ matches: ['<all_urls>'], js: ['cs.js'], run_at: 'document_start' }],
  }));
  writeFileSync(join(ext, 'cs.js'), 'document.documentElement.dataset.ptProbe = "loaded";\n');
  writeFileSync(join(ext, 'sw.js'), 'self.addEventListener("install", () => {});\n');
  return ext;
}
/** A user-data-dir whose External Extensions installs a probe from a .crx beside it (packed by Chromium). */
function externalPlant(name: string): { dir: string; id: string } {
  const ext = probeDir(`${name}-ext`);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(join(root, `${name}.pem`), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  spawnSync(chrome!, ['--headless=new', '--no-sandbox', `--pack-extension=${ext}`, `--pack-extension-key=${join(root, `${name}.pem`)}`], { timeout: 60_000 });
  const id = idOf(publicKey.export({ type: 'spki', format: 'der' }));
  const dir = join(root, name);
  mkdirSync(join(dir, 'External Extensions'), { recursive: true });
  writeFileSync(join(dir, 'External Extensions', 'probe.crx'), readFileSync(`${ext}.crx`));
  writeFileSync(join(dir, 'External Extensions', `${id}.json`), JSON.stringify({ external_crx: join(dir, 'External Extensions', 'probe.crx'), external_version: '1.0' }));
  return { dir, id };
}

test.skipIf(!run)('without the base policy an External Extensions plant installs and runs; with it, never', async () => {
  rmSync(policyFile(BASE_POLICY_FILE), { force: true });
  const control = externalPlant('external-control');
  const c = await start(control.dir);
  expect(await runs(c.port, control.id)).toBe(true);
  c.stop();

  writeFileSync(policyFile(BASE_POLICY_FILE), JSON.stringify(basePolicy()));
  const planted = externalPlant('external-blocked');
  const b = await start(planted.dir);
  expect(await runs(b.port, planted.id)).toBe(false);
  b.stop();
}, 120_000);

test.skipIf(!run)('an extension a create attaches still runs beside the base policy (its own policy file sorts after it)', async () => {
  writeFileSync(policyFile(BASE_POLICY_FILE), JSON.stringify(basePolicy()));
  const ext = probeDir('attached');
  const id = idOf(ext);
  writeFileSync(policyFile(EXTENSION_POLICY_FILE), JSON.stringify(extensionPolicy([id])));
  try {
    const dir = join(root, 'attached-profile');
    mkdirSync(dir);
    const b = await start(dir, [`--load-extension=${ext}`]);
    expect(await runs(b.port, id)).toBe(true);
    b.stop();
  } finally { rmSync(policyFile(EXTENSION_POLICY_FILE), { force: true }); }
}, 120_000);

// ── a restricted browser fills no saved password ────────────────────────────

const openssl = spawnSync('openssl', ['version']).status === 0;
const V10_KEY = pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
const v10 = (t: string) => { const c = createCipheriv('aes-128-cbc', V10_KEY, Buffer.alloc(16, ' ')); return Buffer.concat([Buffer.from('v10'), c.update(t, 'utf8'), c.final()]); };
const LOGIN_HOST = 'pt-login.test';

test.skipIf(!run || !openssl)('a full profile\'s saved password: filled and read after a click under the restricted policy without its PasswordManagerBlocklist, never with it', async () => {
  rmSync(policyFile(BASE_POLICY_FILE), { force: true });
  // An HTTPS sign-in page Chromium trusts (its key's SPKI allowed), on a name of its own.
  const tls = mkdtempSync(join(root, 'tls-'));
  expect(spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(tls, 'key.pem'), '-out', join(tls, 'cert.pem'), '-days', '1',
    '-subj', `/CN=${LOGIN_HOST}`, '-addext', `subjectAltName=DNS:${LOGIN_HOST}`]).status).toBe(0);
  const spki = createHash('sha256').update(createPublicKey(readFileSync(join(tls, 'key.pem'))).export({ type: 'spki', format: 'der' })).digest('base64');
  const login = Bun.serve({
    hostname: '127.0.0.1', port: 0, tls: { cert: Bun.file(join(tls, 'cert.pem')), key: Bun.file(join(tls, 'key.pem')) },
    fetch: () => new Response('<form action="/s" method="post"><input name="username" id="u" autocomplete="username">'
      + '<input name="password" type="password" id="p" autocomplete="current-password"><button>go</button></form>', { headers: { 'content-type': 'text/html' } }),
  });
  const ORIGIN = `https://${LOGIN_HOST}:${login.port}`;
  const extra = [`--host-resolver-rules=MAP ${LOGIN_HOST} 127.0.0.1`, `--ignore-certificate-errors-spki-list=${spki}`];
  const SECRET = 'hunter2-' + Math.random().toString(36).slice(2);
  /** A profile directory whose Login Data holds one saved password for the page (basic store, v10). */
  const profileWithPassword = async (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    const first = await start(dir, extra);
    for (let i = 0; i < 100 && !existsSync(join(dir, 'Default', 'Login Data')); i++) await Bun.sleep(100);
    await Bun.sleep(1000);
    first.stop();
    await Bun.sleep(500);
    for (const f of readdirSync(dir)) if (f.startsWith('Singleton')) rmSync(join(dir, f), { force: true });
    const db = new Database(join(dir, 'Default', 'Login Data'));
    const cols = db.query("SELECT name, \"notnull\" AS nn, dflt_value AS d, type FROM pragma_table_info('logins')").all() as { name: string; nn: number; d: unknown; type: string }[];
    const row: Record<string, unknown> = { origin_url: `${ORIGIN}/`, action_url: `${ORIGIN}/s`, signon_realm: `${ORIGIN}/`, username_element: 'username',
      password_element: 'password', username_value: 'alice', password_value: v10(SECRET), scheme: 0 };
    for (const col of cols) if (col.nn && col.d === null && !(col.name in row) && col.name !== 'id') row[col.name] = /INT/i.test(col.type) ? 0 : /BLOB/i.test(col.type) ? new Uint8Array() : '';
    const names = Object.keys(row).filter((n) => cols.some((x) => x.name === n));
    db.query(`INSERT INTO logins (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...(names.map((n) => row[n]) as any[]));
    db.close();
    return dir;
  };
  /** The page's fields after a CDP click on the username field (a user gesture). */
  const filled = async (dir: string) => {
    const b = await start(dir, extra);
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${b.port}/json/version`)).json() as { webSocketDebuggerUrl: string };
    const w = new WebSocket(webSocketDebuggerUrl);
    await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
    let n = 0;
    const pend = new Map<number, (x: any) => void>();
    w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x.result ?? x); };
    const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => { const i = ++n; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, sessionId })); });
    try {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.navigate', { url: `${ORIGIN}/` }, sessionId);
      await Bun.sleep(2000);
      const box = JSON.parse((await send('Runtime.evaluate', { expression: 'JSON.stringify(document.getElementById("u").getBoundingClientRect())', returnByValue: true }, sessionId)).result.value);
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: box.x + 5, y: box.y + 5, button: 'left', clickCount: 1 }, sessionId);
      await Bun.sleep(1500);
      const fields = JSON.parse((await send('Runtime.evaluate', { expression: 'JSON.stringify([document.getElementById("u").value, document.getElementById("p").value])', returnByValue: true }, sessionId)).result.value);
      // The Credential Management API without a person (mediation "silent"), after the click's gesture.
      const silent = (await send('Runtime.evaluate', { expression: 'navigator.credentials.get({ password: true, mediation: "silent" }).then((c) => c ? c.id + ":" + (c.password ?? "") : null, (e) => "error " + e.name)', awaitPromise: true, returnByValue: true }, sessionId)).result.value;
      return { fields, silent };
    } finally { w.close(); b.stop(); }
  };
  try {
    const { PasswordManagerBlocklist: _left, ...without } = restrictedPolicy(9222) as Record<string, unknown>;
    writeFileSync(policyFile(RESTRICTED_POLICY_FILE), JSON.stringify(without));
    expect((await filled(await profileWithPassword('pw-control'))).fields).toEqual(['alice', SECRET]);
    writeFileSync(policyFile(RESTRICTED_POLICY_FILE), JSON.stringify(restrictedPolicy(9222)));
    // Nothing filled, and the API hands out nothing silently either. (Chrome for Testing 159 headless
    // answered null to a silent get with no password policy at all too, so that half pins the outcome,
    // not the policy; the load also turns automatic sign-in off: profileArchiveGuest.ts SCRUB_PROFILE_JS.)
    expect(await filled(await profileWithPassword('pw-restricted'))).toEqual({ fields: ['', ''], silent: null });
  } finally { login.stop(true); rmSync(policyFile(RESTRICTED_POLICY_FILE), { force: true }); }
}, 120_000);
