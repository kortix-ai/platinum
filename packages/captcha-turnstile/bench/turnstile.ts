// Turnstile / CF challenge bench: one browser per trial, so no cookie carries over between trials.
//   node bench/turnstile.ts --mode headful|headless --input os|cdp|none --target local-interactive[,..] --trials 3
// Targets: local-* use Cloudflare's test sitekeys on a page served here; the others are public demo pages.
import { launch, type Mode, type Launched } from './env.ts';
import { chromium } from 'playwright-core';
import { serve } from './testpage.ts';
import { solveTurnstile, findTurnstile, readWidget, hasClearance } from '../src/turnstile.ts';
import { CdpInput, OsInput, type Pointer } from '../src/input.ts';
import { mkdirSync, appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const mode = opt('mode', 'headful') as Mode;
const input = opt('input', 'os') as 'os' | 'cdp' | 'none';
const targets = opt('target', 'local-interactive').split(',');
const trials = Number(opt('trials', '1'));
const out = opt('out', `${process.env.S ?? '/tmp'}/turnstile-bench`);
const cdp = argv.includes('--cdp') ? (opt('cdp', '') === 'env' ? process.env.PT_CDP_URL ?? '' : opt('cdp', '')) : '';
const extra = argv.filter((a) => a.startsWith('--extra-flag=')).map((a) => a.slice(13));
mkdirSync(out, { recursive: true });

const { server, base } = await serve();
const URLS: Record<string, string> = {
  'local-pass': `${base}/?k=pass`,
  'local-interactive': `${base}/?k=interactive`,
  'cf-demo': 'https://demo.turnstile.workers.dev/',
  'nopecha-turnstile': 'https://nopecha.com/demo/turnstile',
  'nopecha-cloudflare': 'https://nopecha.com/demo/cloudflare',
  '2captcha-turnstile': 'https://2captcha.com/demo/cloudflare-turnstile',
  'scrapingcourse-challenge': 'https://www.scrapingcourse.com/cloudflare-challenge',
  'scrapingcourse-turnstile': 'https://www.scrapingcourse.com/antibot-challenge',
};

for (const target of targets) {
  for (let t = 0; t < trials; t++) {
    // --cdp: a remote browser (e.g. a Platinum browser); each trial gets a fresh browser context (no cookies carried)
    const L: Launched = cdp
      ? await (async () => { const b = await chromium.connectOverCDP(cdp); const ctx = await b.newContext(); await ctx.newPage(); return { browser: b, flags: [], close: async () => { await ctx.close().catch(() => {}); }, ctx } as Launched & { ctx: typeof ctx }; })()
      : await launch(mode, { extraFlags: extra });
    const row: Record<string, unknown> = { target, mode: cdp ? 'remote' : mode, input, trial: t, extra: extra.join(' ') };
    try {
      const page = cdp ? (L as Launched & { ctx: import('playwright-core').BrowserContext }).ctx.pages()[0] : L.browser.contexts()[0].pages()[0];
      await page.goto(URLS[target] ?? target, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      let pointer: Pointer | undefined;
      if (input === 'os') {
        if (!L.display) throw new Error('os input needs headful');
        pointer = await OsInput.forPage(page, L.display);
        await (pointer as OsInput).warp();
      } else if (input === 'cdp') pointer = new CdpInput(page);
      const logs: string[] = [];
      const res = pointer
        ? await solveTurnstile(page, { pointer, timeoutMs: 40_000, log: (m) => logs.push(m) })
        : await solveTurnstile(page, { pointer: new CdpInput(page), maxClicks: 0, timeoutMs: 30_000 });
      if (!res.ok && argv.includes('--reload-after') && await hasClearance(page)) {
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await new Promise((r) => setTimeout(r, 6000));
        const still = await page.evaluate(() => /^just a moment/i.test(document.title) || !!document.querySelector('#challenge-form, script[src*="/cdn-cgi/challenge-platform/"]')).catch(() => true);
        row.afterReload = still ? 'challenge' : 'site';
      }
      const ws = await findTurnstile(page).catch(() => []);
      const text = ws.length ? (await readWidget(page, ws[0]).catch(() => ({ text: '?' }))).text : '';
      Object.assign(row, { ok: res.ok, kind: res.kind, clicks: res.clicks, ms: res.ms, token: res.token ? res.token.slice(0, 16) : undefined, widgetText: text || res.lastText, title: await page.title().catch(() => '?'), cfClearance: await hasClearance(page), body: (await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')).replace(/\s+/g, ' ').slice(0, 120), logs });
      await page.screenshot({ path: `${out}/${target}-${mode}-${input}-${t}.png` }).catch(() => {});
    } catch (e) { row.error = (e as Error).message; }
    finally { await L.close(); }
    console.log(JSON.stringify(row));
    appendFileSync(`${out}/results.jsonl`, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
    await new Promise((r) => setTimeout(r, 2000));
  }
}
server.close();
process.exit(0); // remote CDP connections are left open on purpose: Browser.close() could close the remote browser
