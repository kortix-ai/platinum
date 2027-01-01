#!/usr/bin/env node
// Detector bench: visits public bot-detection pages with one browser and scores each.
//
//   node verify/stealth/bench.ts --cdp '<wss cdp_url>'            # a Platinum browser (or any CDP endpoint)
//   node verify/stealth/bench.ts --launch [--chrome <path>]        # local Chrome with apps/api/src/browsers/image.ts flags
//   options: --label <name>  --out <dir>  --only sannysoft,creepjs  --extra-flag=--foo (repeatable)
//
// One visit per page, in sequence, with a pause between them. Writes <out>/result.json and
// <out>/report.md, plus a screenshot and the page text per page.

import { chromium, type Browser, type Page } from 'playwright-core';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Verdict = 'pass' | 'fail' | 'warn' | 'error' | 'unknown';
interface Result {
  id: string; url: string; verdict: Verdict; score?: string; tells: string[];
  details?: Record<string, unknown>; ms: number; error?: string;
}

// ---------- args ----------
const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const has = (k: string) => argv.includes(`--${k}`);
const extraFlags = argv.filter((a) => a.startsWith('--extra-flag=')).map((a) => a.slice('--extra-flag='.length));
const cdpUrl = opt('cdp');
const label = opt('label') ?? (cdpUrl ? 'cdp' : 'local');
const outDir = resolve(opt('out') ?? join(HERE, 'out', `${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`));
const only = opt('only')?.split(',');
const PAUSE_MS = 3000;
if (!cdpUrl && !has('launch')) {
  console.error('usage: node verify/stealth/bench.ts (--cdp <url> | --launch [--chrome <path>]) [--label x] [--out dir] [--only a,b]');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

// ---------- the flags Platinum starts Chromium with, read from image.ts so they never drift ----------
export function platinumFlags(): string[] {
  const src = readFileSync(join(HERE, '../../apps/api/src/browsers/image.ts'), 'utf8');
  const m = /const CHROMIUM_FLAGS = (\[[\s\S]*?\]);/.exec(src);
  if (!m) throw new Error('CHROMIUM_FLAGS not found in image.ts');
  // eslint-disable-next-line no-new-func
  return new Function('CHROMIUM_CDP_PORT', 'PROFILE_DIR', `return ${m[1]}`)(9222, '/var/lib/platinum-browser/profile');
}

async function launchLocal(): Promise<{ browser: Browser; proc: ChildProcess; profile: string; flags: string[] }> {
  const exe = opt('chrome') ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium');
  const profile = mkdtempSync(join(tmpdir(), 'pt-stealth-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const linuxOnly = new Set(['--ozone-platform=headless']);
  const flags = platinumFlags()
    .filter((f) => !(process.platform !== 'linux' && linuxOnly.has(f)))
    .map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
      : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f)
    .concat(extraFlags, ['about:blank']);
  const proc = spawn(exe, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
  let ws = '';
  for (let i = 0; i < 100 && !ws; i++) {
    await sleep(200);
    try { ws = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl; } catch {}
  }
  if (!ws) throw new Error('local Chromium did not open its DevTools port');
  return { browser: await chromium.connectOverCDP(ws), proc, profile, flags };
}

// ---------- helpers ----------
const text = (p: Page) => p.evaluate(() => document.body?.innerText ?? '').catch(() => '');
const num = (re: RegExp, s: string) => { const m = re.exec(s); return m ? Number(m[1]) : undefined; };
async function settle(p: Page, url: string, waitMs: number) {
  await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await p.waitForLoadState('networkidle', { timeout: waitMs }).catch(() => {});
  await p.waitForTimeout(waitMs);
}

// ---------- in-page probe: what any site's script sees ----------
const PROBE = async () => {
  const r: Record<string, any> = {};
  const n: any = navigator;
  r.ua = n.userAgent; r.webdriver = n.webdriver; r.platform = n.platform;
  r.uaBrands = n.userAgentData?.brands?.map((b: any) => `${b.brand} ${b.version}`) ?? null;
  try { r.uaHigh = await n.userAgentData.getHighEntropyValues(['platform', 'platformVersion', 'architecture', 'model', 'fullVersionList']); } catch {}
  r.languages = n.languages; r.language = n.language;
  r.plugins = n.plugins?.length; r.mimeTypes = n.mimeTypes?.length; r.pdfViewerEnabled = n.pdfViewerEnabled;
  r.hardwareConcurrency = n.hardwareConcurrency; r.deviceMemory = n.deviceMemory;
  r.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone; r.tzOffsetMin = new Date().getTimezoneOffset();
  r.screen = { w: screen.width, h: screen.height, availW: screen.availWidth, availH: screen.availHeight, depth: screen.colorDepth };
  r.window = { innerW: innerWidth, innerH: innerHeight, outerW: outerWidth, outerH: outerHeight, dpr: devicePixelRatio };
  r.windowChrome = typeof (window as any).chrome; r.chromeRuntime = !!(window as any).chrome?.runtime;
  r.chromeApp = !!(window as any).chrome?.app; r.chromeCsi = typeof (window as any).chrome?.csi;
  try {
    const c = document.createElement('canvas'); const gl: any = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (!gl) r.webgl = null; else {
      const e = gl.getExtension('WEBGL_debug_renderer_info');
      r.webgl = { vendor: e ? gl.getParameter(e.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        renderer: e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
    }
    r.webgl2 = !!document.createElement('canvas').getContext('webgl2');
  } catch (e) { r.webgl = `error: ${e}`; }
  try { r.webgpu = !!n.gpu && !!(await n.gpu.requestAdapter()); } catch { r.webgpu = false; }
  try { r.notification = Notification.permission; r.notificationQuery = (await n.permissions.query({ name: 'notifications' })).state; } catch {}
  r.speechVoices = (window.speechSynthesis?.getVoices() ?? []).length;
  try { r.mediaDevices = (await n.mediaDevices.enumerateDevices()).length; } catch { r.mediaDevices = null; }
  r.connectionRtt = n.connection?.rtt;
  // CDP Runtime-domain leak: a console arg is serialized (reading .stack) only when a client has Runtime enabled.
  let hit = false; const err = new Error('probe');
  Object.defineProperty(err, 'stack', { get() { hit = true; return ''; } });
  console.debug(err);
  r.cdpRuntimeLeak = hit;
  r.playwrightGlobals = ['__playwright__binding__', '__pwInitScripts', '_playwrightBinding'].filter((k) => k in window);
  r.cdcGlobals = Object.keys(window).filter((k) => /^cdc_|^\$cdc_/.test(k));
  return r;
};

/** A zone's current UTC offset in minutes (east positive). */
function tzOffsetMin(tz: string): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(new Date());
    const m = /GMT(?:([+-])(\d\d):(\d\d))?/.exec(parts.find((x) => x.type === 'timeZoneName')?.value ?? '');
    return !m ? undefined : !m[1] ? 0 : (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  } catch { return undefined; }
}
const fmtOff = (m?: number) => m === undefined ? '?' : `${m < 0 ? '-' : '+'}${String(Math.floor(Math.abs(m) / 60)).padStart(2, '0')}:${String(Math.abs(m) % 60).padStart(2, '0')}`;

function probeTells(p: Record<string, any>, ipTz?: string): string[] {
  const t: string[] = [];
  if (/HeadlessChrome/.test(p.ua)) t.push('UA contains HeadlessChrome');
  if ((p.uaBrands ?? []).some((b: string) => /Headless/.test(b))) t.push('UA-CH brands contain HeadlessChrome');
  if (p.webdriver) t.push('navigator.webdriver=true');
  if (p.cdpRuntimeLeak) t.push('CDP Runtime.enable leak (console serializes Error.stack)');
  if (!p.webgl) t.push('no WebGL context');
  else if (/swiftshader|llvmpipe|software/i.test(`${p.webgl.renderer}`)) t.push(`software WebGL: ${p.webgl.renderer}`);
  if (!p.plugins) t.push('navigator.plugins empty');
  if (!p.languages?.length) t.push('navigator.languages empty');
  if (p.window.outerW === 0 || p.window.outerH === 0) t.push('outerWidth/outerHeight = 0');
  if (p.windowChrome === 'undefined') t.push('window.chrome missing');
  if (p.notification === 'denied' && p.notificationQuery === 'prompt') t.push('Notification denied vs permissions prompt');
  if (p.speechVoices === 0) t.push('0 speechSynthesis voices');
  if (p.mediaDevices === 0) t.push('0 media devices');
  if (p.playwrightGlobals?.length) t.push(`automation globals: ${p.playwrightGlobals}`);
  if (p.cdcGlobals?.length) t.push(`cdc_ globals: ${p.cdcGlobals}`);
  if (p.uaHigh?.platform && /Linux/.test(p.ua) !== /Linux/.test(p.uaHigh.platform)) t.push('UA vs UA-CH platform mismatch');
  if (p.screen.w === 800 && p.screen.h === 600) t.push('screen 800x600 (headless default)');
  if (p.screen.w < p.window.outerW || p.screen.h < p.window.outerH) t.push(`window ${p.window.outerW}x${p.window.outerH} larger than screen ${p.screen.w}x${p.screen.h}`);
  // Compare offsets, not names: Asia/Calcutta and Asia/Kolkata are one zone.
  if (ipTz && tzOffsetMin(ipTz) !== -p.tzOffsetMin) t.push(`timezone ${p.timezone} (UTC${fmtOff(-p.tzOffsetMin)}) vs IP ${ipTz} (UTC${fmtOff(tzOffsetMin(ipTz))})`);
  return t;
}

// ---------- the checks ----------
interface Check { id: string; url: string; run: (p: Page, ctx: Ctx) => Promise<Omit<Result, 'id' | 'url' | 'ms'>> }
interface Ctx { ip?: Record<string, any>; probe?: Record<string, any> }

const CHECKS: Check[] = [
  {
    id: 'ip-geo', url: 'https://ipapi.co/json/',
    async run(p, ctx) {
      await p.goto(this.url, { timeout: 30_000 });
      let j: any; try { j = JSON.parse(await p.evaluate(() => document.body.innerText)); } catch {}
      if (!j?.ip) { // fallback provider
        await p.goto('https://ipinfo.io/json', { timeout: 30_000 });
        try { j = JSON.parse(await p.evaluate(() => document.body.innerText)); } catch {}
      }
      if (!j?.ip) return { verdict: 'error', tells: ['no IP lookup answered'] };
      ctx.ip = { ip: j.ip, timezone: j.timezone, country: j.country_code ?? j.country, city: j.city, org: j.org ?? j.asn };
      return { verdict: 'unknown', score: `${ctx.ip.ip} ${ctx.ip.country} ${ctx.ip.timezone}`, tells: [], details: ctx.ip };
    },
  },
  {
    id: 'probe', url: 'https://example.com/',
    async run(p, ctx) {
      await p.goto(this.url, { timeout: 30_000 });
      const pr = await p.evaluate(PROBE);
      ctx.probe = pr;
      const tells = probeTells(pr, ctx.ip?.timezone);
      return { verdict: tells.length ? 'fail' : 'pass', score: `${tells.length} tells`, tells, details: pr };
    },
  },
  {
    id: 'botd', url: 'https://example.com/',
    async run(p) {
      await p.goto(this.url, { timeout: 30_000 });
      const r = await p.evaluate(async () => {
        const m: any = await import('https://openfpcdn.io/botd/v1' as any);
        const b = await m.load(); return b.detect();
      });
      return { verdict: r.bot ? 'fail' : 'pass', score: r.bot ? `bot: ${r.botKind}` : 'not bot', tells: r.bot ? [`BotD botKind=${r.botKind}`] : [], details: r };
    },
  },
  {
    id: 'sannysoft', url: 'https://bot.sannysoft.com/',
    async run(p) {
      await settle(p, this.url, 4000);
      const r = await p.evaluate(() => {
        const bad: string[] = []; let passed = 0;
        for (const td of Array.from(document.querySelectorAll('td'))) {
          const name = (td.previousElementSibling as HTMLElement | null)?.innerText?.trim() ?? '?';
          if (td.classList.contains('failed')) bad.push(`FAIL ${name}: ${td.innerText.trim().slice(0, 80)}`);
          else if (td.classList.contains('warn')) bad.push(`WARN ${name}: ${td.innerText.trim().slice(0, 80)}`);
          else if (td.classList.contains('passed')) passed++;
        }
        return { bad, passed };
      });
      const fails = r.bad.filter((b) => b.startsWith('FAIL')).length;
      return { verdict: fails ? 'fail' : r.bad.length ? 'warn' : 'pass', score: `${r.passed} passed, ${fails} failed, ${r.bad.length - fails} warn`, tells: r.bad, details: r };
    },
  },
  {
    id: 'creepjs', url: 'https://abrahamjuliot.github.io/creepjs/',
    async run(p) {
      await settle(p, this.url, 15000);
      const s = await text(p);
      const likeHeadless = num(/(\d+)%\s*like headless/i, s);
      const headless = num(/(?<!like )\b(\d+)%\s*headless/i, s);
      const stealth = num(/(\d+)%\s*stealth/i, s);
      const lies = num(/lies\s*\((\d+)\)/i, s);
      const tells: string[] = [];
      if (headless) tells.push(`${headless}% headless`);
      if (likeHeadless) tells.push(`${likeHeadless}% like headless`);
      if (stealth) tells.push(`${stealth}% stealth`);
      if (lies) tells.push(`${lies} lies`);
      const verdict: Verdict = headless === undefined ? 'unknown' : (headless > 0 || (stealth ?? 0) > 0) ? 'fail' : (likeHeadless ?? 0) >= 30 ? 'warn' : 'pass';
      return { verdict, score: `headless ${headless ?? '?'}% / like-headless ${likeHeadless ?? '?'}% / stealth ${stealth ?? '?'}%`, tells, details: { headless, likeHeadless, stealth, lies } };
    },
  },
  {
    id: 'browserscan', url: 'https://www.browserscan.net/bot-detection',
    async run(p) {
      await settle(p, this.url, 8000);
      const s = await text(p);
      const res = /Test Results?\s*:?\s*\n?\s*(Normal|Robot|Bot|Abnormal)/i.exec(s)?.[1];
      // The four category tiles turn red when one fired; the sub-tests below are text.
      const red = await p.evaluate(() => Array.from(document.querySelectorAll('body *'))
        .filter((e) => e.children.length === 0 && ['Webdriver', 'User-Agent', 'CDP', 'Navigator'].includes((e as HTMLElement).innerText?.trim()))
        .filter((e) => { const m = /rgba?\((\d+), (\d+), (\d+)/.exec(getComputedStyle(e).color); return !!m && +m[1] > 180 && +m[2] < 140; })
        .map((e) => (e as HTMLElement).innerText.trim()));
      const lines = s.split('\n').map((l) => l.trim()).filter(Boolean);
      const bad = Array.from(new Set(red)).map((r) => `${r} flagged`);
      lines.forEach((l, i) => { if (/^(Abnormal|Robot|Detected|Yes)$/i.test(l) && i > 0 && !/Test Results/i.test(lines[i - 1])) bad.push(`${lines[i - 1]}: ${l}`); });
      const verdict: Verdict = !res ? 'unknown' : /^normal$/i.test(res) ? (bad.length ? 'warn' : 'pass') : 'fail';
      return { verdict, score: res ?? '?', tells: bad };
    },
  },
  {
    id: 'pixelscan', url: 'https://pixelscan.net/bot-check',
    async run(p) {
      await settle(p, this.url, 12000);
      // Both headlines are in the DOM; only the one that applies is visible.
      const bot = await p.getByText('Bot Behavior Detected').first().isVisible().catch(() => false);
      const human = await p.getByText(/Definitely a Human/).first().isVisible().catch(() => false);
      const lines = (await text(p)).split('\n').map((l) => l.trim()).filter(Boolean);
      const tells: string[] = [];
      lines.forEach((l, i) => { if (/^Detected$/.test(l) && i > 0) tells.push(`${lines[i - 1]} detected`); });
      return { verdict: bot ? 'fail' : human ? 'pass' : 'unknown', score: bot ? 'Bot Behavior Detected' : human ? 'Definitely a Human' : '?', tells };
    },
  },
  {
    id: 'deviceandbrowserinfo', url: 'https://deviceandbrowserinfo.com/are_you_a_bot',
    async run(p) {
      await settle(p, this.url, 6000);
      const s = await text(p);
      // The page prints its verdict as JSON: {"isBot": ..., "details": {<signal>: bool}}.
      let j: any; try { j = JSON.parse(/\{\s*"isBot"[\s\S]*?\n\}/.exec(s)?.[0] ?? ''); } catch {}
      const bot = j ? !!j.isBot : /you are a bot/i.test(s);
      const human = j ? !j.isBot : /you are (a )?human/i.test(s);
      const tells = j ? Object.entries(j.details ?? {}).filter(([, v]) => v === true).map(([k]) => k) : [];
      return { verdict: bot ? 'fail' : human ? 'pass' : 'unknown', score: bot ? 'bot' : human ? 'human' : '?', tells, details: j };
    },
  },
  {
    id: 'incolumitas', url: 'https://bot.incolumitas.com/',
    async run(p) {
      await settle(p, this.url, 12000);
      const s = await text(p);
      const fails = Array.from(new Set(s.match(/"[\w-]+"\s*:\s*"FAIL"/g) ?? []));
      const oks = (s.match(/"[\w-]+"\s*:\s*"OK"/g) ?? []).length;
      const score = num(/behavioralClassificationScore[^\d]*([\d.]+)/i, s);
      return { verdict: !oks && !fails.length ? 'unknown' : fails.length ? 'fail' : 'pass', score: `${oks} OK, ${fails.length} FAIL`, tells: fails, details: { behavioralScore: score } };
    },
  },
  {
    id: 'cf-challenge', url: 'https://www.scrapingcourse.com/cloudflare-challenge',
    async run(p) {
      await p.goto(this.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      let passed = false; let title = '';
      for (let i = 0; i < 30 && !passed; i++) {
        await p.waitForTimeout(1000);
        title = await p.title().catch(() => '');
        passed = /bypassed|challenge passed|you have passed/i.test(await text(p));
      }
      return { verdict: passed ? 'pass' : 'fail', score: passed ? 'passed' : `stuck: "${title}"`, tells: passed ? [] : [`Cloudflare challenge not cleared in 30 s (title "${title}")`] };
    },
  },
  {
    id: 'cf-turnstile', url: 'https://demo.turnstile.workers.dev/',
    async run(p) {
      await p.goto(this.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      let token = '';
      for (let i = 0; i < 25 && !token; i++) {
        await p.waitForTimeout(1000);
        token = await p.evaluate(() => (document.querySelector('[name="cf-turnstile-response"]') as HTMLInputElement | null)?.value ?? '').catch(() => '');
      }
      return { verdict: token ? 'pass' : 'fail', score: token ? 'token issued without a click' : 'no token in 25 s', tells: token ? [] : ['Turnstile did not issue a token unattended'] };
    },
  },
];

// ---------- run ----------
const started = Date.now();
let local: Awaited<ReturnType<typeof launchLocal>> | undefined;
let browser: Browser;
if (cdpUrl) browser = await chromium.connectOverCDP(cdpUrl, { timeout: 60_000 });
else { local = await launchLocal(); browser = local.browser; }
const context = browser.contexts()[0] ?? await browser.newContext();
const ctx: Ctx = {};
const results: Result[] = [];
const version = browser.version();

for (const c of CHECKS) {
  if (only && !only.includes(c.id) && !['ip-geo', 'probe'].includes(c.id)) continue;
  const page = await context.newPage();
  const t0 = Date.now();
  let r: Result;
  try {
    r = { id: c.id, url: c.url, ms: 0, ...(await c.run(page, ctx)) };
  } catch (e: any) {
    r = { id: c.id, url: c.url, ms: 0, verdict: 'error', tells: [], error: String(e?.message ?? e).split('\n')[0] };
  }
  r.ms = Date.now() - t0;
  await page.screenshot({ path: join(outDir, `${c.id}.png`) }).catch(() => {});
  writeFileSync(join(outDir, `${c.id}.txt`), await text(page));
  await page.close().catch(() => {});
  results.push(r);
  console.log(`${r.verdict.padEnd(7)} ${c.id.padEnd(22)} ${r.score ?? r.error ?? ''}`);
  await sleep(PAUSE_MS);
}

const out = {
  label, at: new Date().toISOString(), target: cdpUrl ? 'cdp' : 'local-launch', browserVersion: version,
  flags: local?.flags, ip: ctx.ip, results, totalMs: Date.now() - started,
};
writeFileSync(join(outDir, 'result.json'), JSON.stringify(out, null, 2));

const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const pr = ctx.probe ?? {};
const md = [
  `# Stealth bench: ${label}`, '',
  `${out.at} · ${out.target} · Chromium ${version} · IP ${ctx.ip?.ip ?? '?'} (${ctx.ip?.country ?? '?'}, ${ctx.ip?.timezone ?? '?'})`, '',
  '| page | verdict | score | key tells |', '|---|---|---|---|',
  ...results.map((r) => `| ${r.id} | ${r.verdict} | ${esc(r.score ?? r.error ?? '')} | ${esc(r.tells.slice(0, 6).join('; '))} |`), '',
  '| signal | value |', '|---|---|',
  ...[['UA', pr.ua], ['UA-CH brands', pr.uaBrands?.join(', ')], ['webdriver', pr.webdriver], ['WebGL', pr.webgl ? `${pr.webgl.vendor} / ${pr.webgl.renderer}` : 'none'],
    ['CDP Runtime leak', pr.cdpRuntimeLeak], ['timezone (page / IP)', `${pr.timezone} / ${ctx.ip?.timezone}`], ['languages', pr.languages?.join(',')],
    ['plugins', pr.plugins], ['screen', JSON.stringify(pr.screen)], ['window', JSON.stringify(pr.window)], ['hardwareConcurrency / deviceMemory', `${pr.hardwareConcurrency} / ${pr.deviceMemory}`],
    ['speech voices / media devices', `${pr.speechVoices} / ${pr.mediaDevices}`]].map(([k, v]) => `| ${k} | ${esc(String(v))} |`), '',
].join('\n');
writeFileSync(join(outDir, 'report.md'), md);
console.log(`\n${md}\nwrote ${outDir}`);

await browser.close().catch(() => {});
if (local) {
  local.proc.kill('SIGKILL');
  await sleep(1000);
  try { rmSync(local.profile, { recursive: true, force: true, maxRetries: 5 }); } catch {}
}
process.exit(0);
