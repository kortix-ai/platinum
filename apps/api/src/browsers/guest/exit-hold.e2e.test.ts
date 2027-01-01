// The CDP proxy's exit hold (browsers.answer_at_restore) against a real Chromium and Playwright: a
// create that answers before its exit check puts the hold in place first, and a client that
// connects at once (Playwright's connectOverCDP right after the create) waits, then works, once the
// check releases it; it never gets through before. A failed check refuses every held client with
// its code; a hold nobody releases is refused when its wait ends. Without a hold, nothing changes.
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache;
// Playwright from PT_TEST_PLAYWRIGHT (its package directory) or playwright-core.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT_HOLD_FILE, EXIT_REFUSED_FILE } from '../image';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const playwright = await import(process.env.PT_TEST_PLAYWRIGHT ?? 'playwright-core').catch(() => null) as any;
const PORT = 21000 + Math.floor(Math.random() * 8000);
const dir = mkdtempSync(join(tmpdir(), 'pt-exit-hold-'));
const HOLD = join(dir, 'exit-hold');
const REFUSED = join(dir, 'exit-refused');
const procs: { kill: (s?: number) => void }[] = [];
let site: ReturnType<typeof Bun.serve> | null = null;

beforeAll(async () => {
  if (!chrome || !playwright) return;
  procs.push(Bun.spawn([chrome, '--headless=new', '--no-sandbox', `--remote-debugging-port=${PORT + 1}`, `--user-data-dir=${join(dir, 'profile')}`, '--no-first-run', 'about:blank'],
    { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: {
      ...process.env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(PORT + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_EXIT_HOLD_FILE: HOLD, PT_EXIT_REFUSED_FILE: REFUSED, PT_EXIT_HOLD_WAIT_MS: '3000',
    },
    stdout: 'ignore', stderr: 'inherit',
  }));
  site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('<title>ok</title><p id=p>loaded</p>', { headers: { 'content-type': 'text/html' } }) });
  // Up: a plain connect goes through (no hold yet).
  for (let i = 0; i < 100; i++) {
    const b = await playwright.chromium.connectOverCDP(`ws://127.0.0.1:${PORT}/`, { timeout: 2000 }).catch(() => null);
    if (b) { await b.close(); break; }
    await Bun.sleep(100);
  }
});
afterAll(() => { for (const p of procs) p.kill(9); site?.stop(true); rmSync(dir, { recursive: true, force: true }); });

test('the proxy\'s defaults are the paths the control plane writes', () => {
  const src = readFileSync(join(import.meta.dir, 'cdp-proxy.cjs'), 'utf8');
  expect(src).toContain(`process.env.PT_EXIT_HOLD_FILE || '${EXIT_HOLD_FILE}'`);
  expect(src).toContain(`process.env.PT_EXIT_REFUSED_FILE || '${EXIT_REFUSED_FILE}'`);
});

const hold = () => writeFileSync(HOLD, '');
const release = () => rmSync(HOLD, { force: true });

test.skipIf(!chrome || !playwright)('50 of 50 Playwright connects made right after the answer wait for the release, then work; none gets through before it', async () => {
  let worked = 0, early = 0;
  const waits: number[] = [];
  for (let i = 0; i < 50; i++) {
    hold();
    let connected = false;
    const t0 = Date.now();
    const pending = playwright.chromium.connectOverCDP(`ws://127.0.0.1:${PORT}/`, { timeout: 10_000 })
      .then((b: any) => { connected = true; return b; });
    // The exit check takes its time (here 100-400 ms); the client must not be through before it ends.
    await Bun.sleep(100 + Math.floor(Math.random() * 300));
    if (connected) early++;
    release();
    const browser = await pending;
    waits.push(Date.now() - t0);
    const page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].newPage();
    await page.goto(`http://127.0.0.1:${site!.port}/r${i}`, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    if (await page.textContent('#p') === 'loaded') worked++;
    await browser.close();
  }
  console.log(`[exit-hold.e2e] 50 holds: worked ${worked}, through before the release ${early}; connect waits ms p50 ${waits.sort((a, b) => a - b)[25]}`);
  expect({ worked, early }).toEqual({ worked: 50, early: 0 });
}, 120_000);

test.skipIf(!chrome || !playwright)('a failed exit check refuses the held client and every later one, naming its code', async () => {
  hold();
  const t0 = Date.now();
  const pending = playwright.chromium.connectOverCDP(`ws://127.0.0.1:${PORT}/`, { timeout: 10_000 }).then(() => 'connected', (e: Error) => e.message);
  await Bun.sleep(200);
  writeFileSync(REFUSED, 'proxy_exit_unreachable');
  const held = await pending;
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(held).toContain('502');
  // A raw upgrade reads the code itself.
  const raw = await fetch(`http://127.0.0.1:${PORT}/`, { headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } })
    .catch(() => null);
  if (raw) {
    expect(raw.status).toBe(502);
    expect(raw.headers.get('x-pt-browser-error')).toBe('proxy_exit_unreachable');
  }
  rmSync(REFUSED, { force: true }); release();
}, 20_000);

test.skipIf(!chrome || !playwright)('a hold nobody releases is refused when its wait ends (504), not held for ever', async () => {
  hold();
  const t0 = Date.now();
  const out = await playwright.chromium.connectOverCDP(`ws://127.0.0.1:${PORT}/`, { timeout: 10_000 }).then(() => 'connected', (e: Error) => e.message);
  const took = Date.now() - t0;
  release();
  expect(out).toContain('504');
  expect(took).toBeGreaterThanOrEqual(2900);
  expect(took).toBeLessThan(6000);
  // Released: the next client goes straight through.
  const b = await playwright.chromium.connectOverCDP(`ws://127.0.0.1:${PORT}/`, { timeout: 5000 });
  await b.close();
}, 20_000);
