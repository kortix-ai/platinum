#!/usr/bin/env node
// Camouflage overhead: what a wave costs, headless and headful, through the managed residential proxy.
//
//   node verify/stealth/overhead.ts --api https://api-dev.platinum.dev --key-file ~/.config/pt-climb/dev.key \
//        [--modes HL,HF] [--n 20] [--wave 4] [--out <dir>]
//
// Per mode:
//   create    n browsers made the way a customer's are (flag off: main's guest), each timed from the POST to
//             a first page loaded over CDP (create -> first page), then deleted.
//   per action, in ONE more browser (so both phases share one exit), phase `asbuilt` then phase `w<wave>`
//   (matrix.ts applyWave puts this checkout's guest in place; the restart is reported, not part of the rows):
//     cdp_rtt    Runtime.evaluate("1") round trip over the CDP session (ms)
//     native     200 native calls the init script wraps (navigator getters, Function.toString, WebGL
//                getParameter, toDataURL) timed inside the page (ms): the script's own cost per use
//     load:<site>  a fresh context + page to `load` on a real site (ms), n each
//     first_page a fresh context + page on about:blank to a first evaluate (ms)
// Each row is n samples: median, p90, mean. Browsers are tagged metadata.overhead_run=<run>, deleted in a
// finally and swept at the end. Logs never print a cdp_url.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { Api, readKey, scrub } from './api.ts';
import { applyWave, checkoutGuest, proxyFingerprint, sandboxExec } from './matrix.ts';

const log = (...a: unknown[]) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const SITES = { wikipedia: 'https://en.wikipedia.org/wiki/Main_Page', hackernews: 'https://news.ycombinator.com/' };

export const stats = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, median: q(0.5), p90: q(0.9), mean: Math.round(s.reduce((x, y) => x + y, 0) / (s.length || 1)) };
};

async function measure(cdp: string, n: number): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = { cdp_rtt: [], native: [], first_page: [] };
  for (const k of Object.keys(SITES)) out[`load:${k}`] = [];
  const browser = await chromium.connectOverCDP(cdp, { timeout: 60_000 });
  try {
    const ctx0 = await browser.newContext();
    const p0 = await ctx0.newPage();
    await p0.goto('about:blank');
    const cs = await ctx0.newCDPSession(p0);
    for (let i = 0; i < 2 * n; i++) { const t = performance.now(); await cs.send('Runtime.evaluate', { expression: '1' }); out.cdp_rtt.push(performance.now() - t); }
    for (let i = 0; i < n; i++) {
      out.native.push(await p0.evaluate(() => {
        const gl = document.createElement('canvas').getContext('webgl');
        const t = performance.now();
        for (let i = 0; i < 200; i++) {
          void navigator.userAgent; void navigator.platform; void navigator.hardwareConcurrency; void navigator.languages;
          void Function.prototype.toString.call(Navigator.prototype.constructor);
          if (gl) gl.getParameter(gl.VERSION);
          if (i % 50 === 0) document.createElement('canvas').toDataURL();
        }
        return performance.now() - t;
      }));
    }
    await ctx0.close();
    for (let i = 0; i < n; i++) {
      const t = performance.now(); const c = await browser.newContext(); const p = await c.newPage(); await p.evaluate(() => 1);
      out.first_page.push(performance.now() - t); await c.close();
    }
    for (const [k, url] of Object.entries(SITES)) for (let i = 0; i < n; i++) {
      const c = await browser.newContext(); const p = await c.newPage();
      try { const t = performance.now(); await p.goto(url, { waitUntil: 'load', timeout: 45_000 }); out[`load:${k}`].push(performance.now() - t); } catch (e) { log('load failed', k, scrub(String((e as Error).message)).split('\n')[0]); }
      await c.close().catch(() => {});
    }
  } finally { await browser.close().catch(() => {}); }
  return out;
}

async function mode(api: Api, runId: string, m: 'HL' | 'HF', n: number, wave: number, guest: any, draw: any) {
  const headful = m === 'HF';
  const body = (name: string) => ({ name, headful, idle_timeout_minutes: 30, max_duration_minutes: 120, on_expire: 'delete', metadata: { overhead_run: runId }, proxy: { type: 'managed', country: 'US' } });
  const res: any = { mode: m, create_to_first_page: [], create_only: [], phases: {} };
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    const r = await api.createBrowser(body(`overhead-${runId}-${m}-c${i}`), `overhead-${runId}-${m}-c${i}`);
    const created = performance.now() - t;
    if (!r.body?.id || !r.body.cdp_url) { log(m, 'create failed', r.status); continue; }
    try {
      const b = await chromium.connectOverCDP(r.body.cdp_url, { timeout: 60_000 });
      const c = await b.newContext(); const p = await c.newPage(); await p.goto('https://example.com/', { waitUntil: 'load' });
      res.create_to_first_page.push(performance.now() - t); res.create_only.push(created);
      await b.close().catch(() => {});
    } catch (e) { log(m, 'first page failed', scrub(String((e as Error).message)).split('\n')[0]); }
    await api.deleteBrowser(r.body.id);
  }
  log(m, 'create samples', res.create_to_first_page.length);
  const r = await api.createBrowser(body(`overhead-${runId}-${m}-act`), `overhead-${runId}-${m}-act`);
  if (!r.body?.id) { res.error = `create ${r.status}`; return res; }
  try {
    const exec = sandboxExec(api, r.body.sandbox_id!);
    const oldFp = await proxyFingerprint(exec);
    res.phases.asbuilt = await measure(r.body.cdp_url!, n);
    log(m, 'asbuilt measured');
    const w = await applyWave(exec, r.body.cdp_url!, { guest: headful ? guest.headful : guest.headless, wave, oldFp, seed: r.body.id, platform: 'linux', draw });
    res.restartMs = w.restartMs;
    res.phases[`w${wave}`] = await measure(r.body.cdp_url!, n);
    log(m, `w${wave} measured`);
  } catch (e) { res.error = scrub(String((e as Error).message)); log(m, 'ERROR', res.error); }
  finally { await api.deleteBrowser(r.body.id); }
  return res;
}

const apiUrl = arg('api'); if (!apiUrl) { console.error('--api is required'); process.exit(2); }
const api = new Api(apiUrl, readKey({ keyFile: arg('key-file'), keyEnv: arg('key-env') }));
const n = Number(arg('n') ?? 20), wave = Number(arg('wave') ?? 4);
const modes = (arg('modes') ?? 'HL,HF').split(',') as ('HL' | 'HF')[];
const runId = `${new Date().toISOString().replace(/\D/g, '').slice(0, 12)}-${Math.random().toString(36).slice(2, 6)}`;
const out = resolve(arg('out') ?? `verify/stealth/out/overhead-${runId}`);
mkdirSync(out, { recursive: true });
const { guest, draw } = checkoutGuest(out);
const sweep = async () => { for (const b of await api.listTagged({ overhead_run: runId }).catch(() => [])) await api.deleteBrowser(b.id); const left = await api.listTagged({ overhead_run: runId }).catch(() => null); log(`sweep: ${left?.length ?? '?'} left`); };
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { void sweep().then(() => process.exit(1)); });
const results = await Promise.all(modes.map((m) => mode(api, runId, m, n, wave, guest, draw)));
await sweep();
writeFileSync(join(out, 'overhead.json'), JSON.stringify({ runId, api: apiUrl, n, wave, results }, null, 1));
const f = (a?: number[]) => { if (!a?.length) return '-'; const s = stats(a); return `${Math.round(s.median)} / ${Math.round(s.p90)} / ${s.mean} (n=${s.n})`; };
const md = ['| mode | metric | flag off (as built = main) median / p90 / mean ms | wave on median / p90 / mean ms | delta median ms |', '|---|---|---|---|---|'];
for (const r of results) {
  md.push(`| ${r.mode} | create -> first page | ${f(r.create_to_first_page)} | (same create path: only an env var and a switch list differ) | - |`);
  const a = r.phases.asbuilt, w = r.phases[`w${wave}`];
  if (a && w) for (const k of Object.keys(a)) md.push(`| ${r.mode} | ${k} | ${f(a[k])} | ${f(w[k])} | ${a[k].length && w[k].length ? Math.round(stats(w[k]).median - stats(a[k]).median) : '-'} |`);
  md.push(`| ${r.mode} | restart to apply the wave (one-off) | - | ${r.restartMs ?? '-'} | - |`);
}
writeFileSync(join(out, 'overhead.md'), md.join('\n') + '\n');
console.log(md.join('\n'));
process.exit(results.every((r) => !r.error) ? 0 : 1);
