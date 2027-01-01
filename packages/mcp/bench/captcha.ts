// Solve rate through the MCP tools: browser_navigate, browser_captcha_detect, then browser_captcha_solve,
// on a fresh Chromium per trial (no cf_clearance carried over) started with the flags of a Platinum
// browser (CHROMIUM_FLAGS, read from apps/api/src/browsers/image.ts at run time). headful runs it on its
// own Xvfb 1920x1080 display, as the headful template does. The /v1/browsers API is faked; the tools
// connect straight to Chromium's DevTools socket.
//   bun bench/captcha.ts --mode headful|headless --target scrapingcourse-challenge,local-interactive --trials 5 [--out f.jsonl]
// Needs Chromium (CHROME, or the playwright cache), and Xvfb for headful.
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from '../test/helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';
import { BrowserPool } from '../src/browserPool.js';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const mode = opt('mode', 'headful') as 'headful' | 'headless';
const targets = opt('target', 'local-interactive').split(',');
const trials = Number(opt('trials', '1'));
const out = opt('out', '');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SITEKEYS: Record<string, string> = { pass: '1x00000000000000000000AA', block: '2x00000000000000000000AB', interactive: '3x00000000000000000000FF' };
const site = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch: (req) => new Response(`<!doctype html><html><head><title>turnstile test</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script></head>
<body style="margin:0;padding:40px;font-family:sans-serif"><h1>Turnstile test</h1>
<form><div class="cf-turnstile" data-sitekey="${SITEKEYS[new URL(req.url).searchParams.get('k') ?? ''] ?? SITEKEYS.interactive}"></div></form></body></html>`,
  { headers: { 'content-type': 'text/html' } }),
});
const URLS: Record<string, string> = {
  'local-interactive': `http://localhost:${site.port}/?k=interactive`,
  'local-pass': `http://localhost:${site.port}/?k=pass`,
  'nopecha-turnstile': 'https://nopecha.com/demo/turnstile',
  'nopecha-cloudflare': 'https://nopecha.com/demo/cloudflare',
  '2captcha-turnstile': 'https://2captcha.com/demo/cloudflare-turnstile',
  'scrapingcourse-challenge': 'https://www.scrapingcourse.com/cloudflare-challenge',
  'scrapingcourse-turnstile': 'https://www.scrapingcourse.com/antibot-challenge',
};

function chromeBin(): string {
  if (process.env.CHROME) return process.env.CHROME;
  for (const root of [join(process.env.HOME ?? '', '.cache/ms-playwright')]) {
    try { for (const d of readdirSync(root).filter((x) => x.startsWith('chromium-')).sort().reverse()) { const b = join(root, d, 'chrome-linux64/chrome'); if (existsSync(b)) return b; } } catch { /* none */ }
  }
  throw new Error('no Chromium: set CHROME');
}

/** CHROMIUM_FLAGS from image.ts, so the bench never drifts from what a Platinum browser runs. */
function platinumFlags(): string[] {
  const src = readFileSync(join(import.meta.dir, '../../../apps/api/src/browsers/image.ts'), 'utf8');
  const m = /const CHROMIUM_FLAGS = (\[[\s\S]*?\]);/.exec(src);
  if (!m) throw new Error('CHROMIUM_FLAGS not found in image.ts');
  return new Function('CHROMIUM_CDP_PORT', 'PROFILE_DIR', `return ${m[1]}`)(9222, '/x') as string[];
}

async function launch(): Promise<{ ws: string; close(): Promise<void> }> {
  let xvfb: ChildProcess | undefined;
  let display: string | undefined;
  if (mode === 'headful') {
    let n = 150;
    while (existsSync(`/tmp/.X${n}-lock`) || existsSync(`/tmp/.X11-unix/X${n}`)) n++;
    display = `:${n}`;
    xvfb = spawn('Xvfb', [display, '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    for (let i = 0; i < 50 && !existsSync(`/tmp/.X11-unix/X${n}`); i++) await sleep(100);
  }
  const profile = mkdtempSync(join(tmpdir(), 'pt-mcp-captcha-'));
  let flags = platinumFlags().map((f) => f.startsWith('--remote-debugging-port=') ? '--remote-debugging-port=0'
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f);
  if (mode === 'headful') {
    flags = flags.filter((f) => f !== '--headless=new' && f !== '--ozone-platform=headless')
      .concat(['--window-position=0,0', '--window-size=1920,1080', '--ozone-platform=x11']);
  }
  const proc = spawn(chromeBin(), [...flags, 'about:blank'], { stdio: 'ignore', env: { ...process.env, ...(display ? { DISPLAY: display } : {}) } });
  const portFile = join(profile, 'DevToolsActivePort');
  let ws = '';
  for (let i = 0; i < 150 && !ws; i++) {
    await sleep(100);
    if (existsSync(portFile)) { const [port, path] = readFileSync(portFile, 'utf8').split('\n'); if (port && path) ws = `ws://127.0.0.1:${port.trim()}${path.trim()}`; }
  }
  const close = async () => { proc.kill('SIGKILL'); xvfb?.kill('SIGTERM'); await sleep(300); rmSync(profile, { recursive: true, force: true }); };
  if (!ws) { await close(); throw new Error('Chromium did not open its DevTools port'); }
  return { ws, close };
}

for (const target of targets) {
  for (let t = 0; t < trials; t++) {
    const row: Record<string, unknown> = { target, mode, trial: t };
    let b: Awaited<ReturnType<typeof launch>> | undefined;
    let c: Awaited<ReturnType<typeof connectServer>> | undefined;
    try {
      b = await launch();
      const ws = b.ws;
      const m = routeMock([
        { method: 'GET', path: '/v1/browsers/brw_bench', respond: () => ({ json: { id: 'brw_bench', name: null, status: 'running', sandbox_id: 'sbx_bench', region: 'local',
          idle_timeout_minutes: 0, last_error: null, created_at: '', updated_at: '', headful: mode === 'headful', web_bot_auth: false } }) },
        { method: 'POST', path: '/v1/browsers/brw_bench/cdp-url', respond: () => ({ json: { cdp_url: ws, expires_at: new Date(Date.now() + 600_000).toISOString() } }) },
      ]);
      c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: ALL_PERMISSIONS, browserPool: new BrowserPool() });
      const nav = await callTool(c.client, 'browser_navigate', { browser_id: 'brw_bench', url: URLS[target] ?? target, wait_until: 'domcontentloaded', timeout_ms: 45_000 }) as any;
      row.http_status = nav.structuredContent?.http_status ?? null;
      // the widget renders after load; detect until it shows (up to 10 s)
      let kinds: string[] = [];
      for (let i = 0; i < 20 && !kinds.length; i++) {
        const d = await callTool(c.client, 'browser_captcha_detect', { browser_id: 'brw_bench' }) as any;
        kinds = (d.structuredContent?.challenges ?? []).map((x: any) => `${x.kind}:${x.state}`);
        if (!kinds.length) await sleep(500);
      }
      row.detected = kinds;
      const t0 = Date.now();
      const s = await callTool(c.client, 'browser_captcha_solve', { browser_id: 'brw_bench', timeout_s: 40 }) as any;
      row.call_ms = Date.now() - t0;
      if (s.isError) row.error = String(s.text).slice(0, 200);
      else Object.assign(row, { ok: s.structuredContent.ok, kind: s.structuredContent.kind, ms: s.structuredContent.ms, clicks: s.structuredContent.clicks, widget_text: s.structuredContent.widget_text, title: s.structuredContent.title });
      if (/XXXX\.DUMMY|cf-turnstile-response/.test(JSON.stringify(s))) row.leak = true;
    } catch (e) { row.error = (e as Error).message.slice(0, 200); }
    finally { await c?.close().catch(() => {}); await b?.close(); }
    console.log(JSON.stringify(row));
    if (out) appendFileSync(out, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
    await sleep(2000);
  }
}
site.stop(true);
process.exit(0);
