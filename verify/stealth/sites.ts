#!/usr/bin/env node
// Site-category matrix: does an agent's browser get the real page on the kinds of sites agents
// visit, and at what cost, for each way a browser can be made? One table and one JSON.
//
//   node verify/stealth/sites.ts --api https://api-dev.platinum.dev --key-file ~/.config/pt-climb/dev.key
//   options: --configs HL-none-fresh,HF-US-saved,...   (default: every config below)
//            --phases asbuilt,w3                        (camouflage: as built, or wave N of this checkout)
//            --runs 3  --sites google,amazon,...  --out <dir>
//
// A config is <mode>-<proxy>-<profile>:
//   mode     HL headless, HF headful
//   proxy    none (the host's own egress), US or DE (managed residential, that country)
//   profile  fresh (every visit in a new, empty browser context) or saved (the browser starts from a
//            saved profile that a warm-up browser filled by visiting every site once; visits share
//            the browser's own context, as an agent's do)
// One browser per config; its camouflage phases (matrix.ts applyWave) run in that same browser, so
// they share its exit. Each site is visited --runs times per phase.
//
// Per visit: the site's content marker (real content, not a block page), the time from navigation
// start to that marker (time to usable page), the bytes the page received (CDP Network
// encodedDataLength: what went through the proxy, less TLS framing), and any challenge or block
// the page showed. Browsers are tagged metadata.sites_matrix_run=<run>, deleted in a finally and
// swept at the end; the warm-up profile is deleted too. Logs never print a cdp_url.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { Api, readKey, scrub } from './api.ts';
import { applyWave, checkoutGuest, proxyFingerprint, sandboxExec, waveOf, type Draw } from './matrix.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (e: unknown) => scrub(String((e as any)?.message ?? e)).split('\n')[0].slice(0, 240);
const log = (...a: unknown[]) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

// ---------- the sites ----------

/** What a page shows, read in the page (DOM only; serialized, so self-contained). */
export interface Probe { title: string; url: string; text: string; count: number; frames: string[]; extra?: unknown }
export interface Site {
  id: string;
  category: string;
  url: string;
  /** CSS selector whose matches count as content (Probe.count). */
  selector?: string;
  /** Real content: the site's own page, not a block, a challenge or a wall. */
  content(p: Probe): boolean;
  /** Up to this long for content (challenges that clear themselves get the longer window). */
  maxMs: number;
  /** Something to do once the page is up (a click, typing), before content is judged. */
  act?: (page: Page) => Promise<unknown>;
}

/** The challenge or block a page shows, by vendor, from its text, title, url and frames. */
export function challengeOf(p: Probe): string | null {
  const t = `${p.title}\n${p.text}`;
  const f = p.frames.join(' ');
  if (/\/sorry\/index|unusual traffic from your computer/i.test(`${p.url}\n${t}`)) return 'google-sorry';
  if (/consent\.google\.com|Before you continue to Google/i.test(`${p.url}\n${t}`)) return 'google-consent';
  if (/Just a moment\.\.\.|Performing security verification|Verify you are human by completing/i.test(t)) return 'cloudflare-challenge';
  if (/captcha-delivery\.com/.test(f)) return 'datadome';
  if (/px-captcha|Press & Hold|Press and hold/i.test(`${t}\n${f}`)) return 'perimeterx';
  if (/Enter the characters you see below|To discuss automated access to Amazon data/i.test(t)) return 'amazon-captcha';
  if (/blocked by network security|You've been blocked by network security/i.test(t)) return 'reddit-block';
  if (/Prove your humanity/i.test(t)) return 'reddit-recaptcha';
  if (/Access Denied[\s\S]{0,400}Reference #/i.test(t)) return 'akamai-block';
  if (/awswaf|AWS WAF|Human Verification/i.test(`${t}\n${f}`) && !p.count) return 'aws-waf';
  if (/Let's do a quick security check|security verification/i.test(t)) return 'security-check';
  if (/recaptcha\/api2\/bframe|recaptcha\/enterprise\/bframe/.test(f) && /Select all images|verify/i.test(t)) return 'recaptcha-image';
  return null;
}

export const SITES: Site[] = [
  { id: 'google', category: 'search', url: 'https://www.google.com/search?q=best+hiking+boots&hl=en', selector: '#search a h3', maxMs: 20_000,
    content: (p) => p.count >= 3 },
  { id: 'amazon', category: 'e-commerce', url: 'https://www.amazon.com/s?k=usb+c+cable', selector: '[data-component-type="s-search-result"]', maxMs: 20_000,
    content: (p) => p.count >= 3 },
  { id: 'reddit', category: 'social public profile', url: 'https://www.reddit.com/user/spez/', selector: 'shreddit-post, shreddit-profile-comment, faceplate-tracker[noun="user_profile"], [data-testid="profile-name"]', maxMs: 20_000,
    content: (p) => /spez/i.test(p.title) && p.text.length > 600 && !/blocked by network security/i.test(p.text) },
  { id: 'nytimes', category: 'news (consent, paywall)', url: 'https://www.nytimes.com/section/technology', selector: 'a[href*="nytimes.com/20"], a[href^="/20"]', maxMs: 20_000,
    content: (p) => p.count >= 5 },
  { id: 'booking', category: 'travel search', url: 'https://www.booking.com/searchresults.html?ss=Paris&checkin=2026-12-20&checkout=2026-12-22&group_adults=2&no_rooms=1&lang=en-us', selector: '[data-testid="property-card"]', maxMs: 25_000,
    content: (p) => p.count >= 3 },
  { id: 'usps', category: 'government form', url: 'https://tools.usps.com/zip-code-lookup.htm?byaddress', selector: '#tAddress, input[name="tAddress"]', maxMs: 20_000,
    content: (p) => p.count >= 1 },
  { id: 'cf_challenge', category: 'Cloudflare-challenged site', url: 'https://www.scrapingcourse.com/cloudflare-challenge', maxMs: 30_000,
    content: (p) => /You bypassed the Cloudflare challenge/i.test(p.text) },
  { id: 'recaptcha_v2', category: 'reCAPTCHA v2 form', url: 'https://www.google.com/recaptcha/api2/demo', maxMs: 25_000,
    // One click on the checkbox: content is a checked box with no image challenge.
    act: clickRecaptcha, content: (p) => (p.extra as any)?.checked === true },
  { id: 'turnstile', category: 'Turnstile form', url: 'https://peet.ws/turnstile-test/managed.html', maxMs: 35_000,
    act: clickTurnstile, content: (p) => ((p.extra as any)?.token ?? 0) > 0 },
  { id: 'linkedin_login', category: 'login page (load only)', url: 'https://www.linkedin.com/login', selector: '#username, input[name="session_key"]', maxMs: 20_000,
    content: (p) => p.count >= 1 },
  { id: 'spa', category: 'SPA demo', url: 'https://demo.playwright.dev/todomvc/#/', selector: '.todo-list li', maxMs: 15_000,
    act: async (page) => { await page.locator('.new-todo').fill('buy milk', { timeout: 10_000 }); await page.locator('.new-todo').press('Enter'); }, content: (p) => p.count >= 1 },
  { id: 'pdf', category: 'PDF download', url: 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf', maxMs: 20_000,
    content: (p) => (p.extra as any)?.pdf === true },
];

async function clickRecaptcha(page: Page) {
  const anchor = page.frameLocator('iframe[src*="recaptcha/api2/anchor"]').locator('#recaptcha-anchor');
  await anchor.click({ timeout: 15_000, delay: 80 });
}
async function clickTurnstile(page: Page) {
  await sleep(6000);
  const f = page.frames().find((x) => /challenges\.cloudflare\.com/.test(x.url()));
  const el = f && await f.frameElement().catch(() => null);
  const box = el && await el.boundingBox().catch(() => null);
  if (!box) return;
  await page.mouse.move(box.x + 120, box.y + 120, { steps: 12 });
  await page.mouse.move(box.x + 28, box.y + box.height / 2, { steps: 18 });
  await sleep(150);
  await page.mouse.down(); await sleep(90); await page.mouse.up();
}

/** In the page: the probe. `sel` counts matches; site-specific extras ride along. */
function probe(sel: string | null): Probe {
  const frames = [...document.querySelectorAll('iframe')].map((f) => (f as HTMLIFrameElement).src).filter(Boolean).slice(0, 12);
  const token = [...document.querySelectorAll('[name="cf-turnstile-response"]')].map((i) => ((i as HTMLInputElement).value || '').length);
  return {
    title: document.title, url: location.href, text: (document.body?.innerText ?? '').slice(0, 20000),
    count: sel ? document.querySelectorAll(sel).length : 0, frames,
    extra: { token: token.length ? Math.max(...token) : 0, pdf: document.contentType === 'application/pdf' || !!document.querySelector('embed[type="application/pdf"]') },
  };
}

// ---------- one visit ----------

export interface VisitResult { site: string; run: number; ok: boolean; usableMs: number | null; bytes: number; requests: number; challenge: string | null; status: number | null; error?: string; title?: string; download?: boolean }

async function visitSite(ctx: BrowserContext, site: Site, run: number, shot: string): Promise<VisitResult> {
  const page = await ctx.newPage();
  const r: VisitResult = { site: site.id, run, ok: false, usableMs: null, bytes: 0, requests: 0, challenge: null, status: null };
  // Bytes received, as Chromium counts them on the wire (headers and the encoded body), per request.
  let cdp: any = null;
  try {
    cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.enable');
    cdp.on('Network.loadingFinished', (e: any) => { r.bytes += Number(e.encodedDataLength) || 0; r.requests++; });
  } catch { /* bytes stay 0: reported as such */ }
  const dl = page.waitForEvent('download', { timeout: site.maxMs }).then(() => { r.download = true; }).catch(() => {});
  const t0 = Date.now();
  try {
    const resp = await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    r.status = resp ? resp.status() : null;
    if (site.id === 'pdf' && resp && /application\/pdf/.test(resp.headers()['content-type'] ?? '')) r.download = true;
  } catch (e) {
    r.error = msg(e);
    // A PDF the browser downloads instead of showing ends the navigation with an abort.
    if (site.id === 'pdf' && /Download is starting|ERR_ABORTED/.test(r.error)) r.download = true;
  }
  let acted = false, last: Probe | null = null;
  while (Date.now() - t0 < site.maxMs) {
    if (site.act && !acted && r.status !== null) { acted = true; await site.act(page).catch((e) => { r.error ??= `act: ${msg(e)}`; }); }
    last = await page.evaluate(probe, site.selector ?? null).catch(() => last);
    if (last) {
      if (site.id === 'recaptcha_v2') (last.extra as any).checked = await page.frameLocator('iframe[src*="recaptcha/api2/anchor"]').locator('#recaptcha-anchor[aria-checked="true"]').count().catch(() => 0) > 0;
      if (site.id === 'pdf' && r.download) (last.extra as any).pdf = true;
      r.challenge = challengeOf(last) ?? r.challenge;
      if (site.content(last)) { r.ok = true; r.usableMs = Date.now() - t0; break; }
    } else if (site.id === 'pdf' && r.download) { r.ok = true; r.usableMs = Date.now() - t0; break; }
    await sleep(400);
  }
  if (site.id === 'recaptcha_v2' && !r.ok && last) {
    // A click that opened the image challenge: the bframe is visible.
    const img = await page.locator('iframe[src*="recaptcha/api2/bframe"]').isVisible().catch(() => false);
    if (img) r.challenge = 'recaptcha-image';
  }
  r.title = last?.title?.slice(0, 80);
  // A navigation the network refused (the exit, or the site at the TCP/TLS level): no page to judge.
  if (!r.ok && !r.challenge && r.status === null && /net::ERR_/.test(r.error ?? '')) r.challenge = `net:${/net::(ERR_[A-Z_]+)/.exec(r.error!)![1]}`;
  await sleep(1000); // late bytes of the usable page
  await page.screenshot({ path: shot, timeout: 15_000 }).catch(() => {});
  await dl;
  await cdp?.detach().catch(() => {});
  await page.close().catch(() => {});
  return r;
}

// ---------- the run ----------

export interface Config { id: string; headful: boolean; proxy: 'none' | 'US' | 'DE'; profile: 'fresh' | 'saved' }
export const CONFIGS: Config[] = (['HL', 'HF'] as const).flatMap((m) => (['none', 'US', 'DE'] as const).flatMap((px) => (['fresh', 'saved'] as const)
  .filter((pf) => px !== 'DE' || pf === 'fresh').map((pf) => ({ id: `${m}-${px}-${pf}`, headful: m === 'HF', proxy: px, profile: pf }))));

function arg(argv: string[], k: string): string | undefined { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; }

async function connect(cdpUrl: string): Promise<Browser> {
  for (let i = 0; ; i++) {
    try { return await chromium.connectOverCDP(cdpUrl, { timeout: 45_000 }); }
    catch (e) { if (i >= 2) throw e; await sleep(3000); }
  }
}

export interface ConfigRun { config: Config; browser?: string; exit?: string | null; createMs?: number; error?: string; phases: { phase: string; restartMs?: number; error?: string; visits: VisitResult[] }[]; residentialBytes?: number; deleted?: boolean }

async function runConfig(api: Api, cfg: Config, o: { runId: string; phases: string[]; sites: Site[]; runs: number; out: string; profileId?: string; guest: any; draw: Draw }): Promise<ConfigRun> {
  const res: ConfigRun = { config: cfg, phases: [] };
  const body: Record<string, unknown> = {
    name: `sites-${o.runId}-${cfg.id}`, headful: cfg.headful, idle_timeout_minutes: 30, max_duration_minutes: 120, on_expire: 'delete',
    metadata: { sites_matrix_run: o.runId },
    ...(cfg.proxy !== 'none' ? { proxy: { type: 'managed', country: cfg.proxy } } : {}),
    ...(cfg.profile === 'saved' && o.profileId ? { profile_id: o.profileId } : {}),
  };
  const t0 = Date.now();
  const r = await api.createBrowser(body, `sites-${o.runId}-${cfg.id}`);
  res.createMs = Date.now() - t0;
  const row: any = r.body;
  if (!row?.id || !row.cdp_url) { res.error = `create ${r.status} ${scrub(JSON.stringify(r.body)).slice(0, 200)}`; log(cfg.id, res.error); return res; }
  res.browser = row.id; res.exit = row.proxy?.exit_ip ?? null;
  log(cfg.id, row.id, `created in ${res.createMs} ms, exit ${res.exit ?? 'host'}`);
  const exec = sandboxExec(api, row.sandbox_id);
  try {
    const oldFp = await proxyFingerprint(exec);
    for (const phase of o.phases) {
      const ph: ConfigRun['phases'][number] = { phase, visits: [] };
      res.phases.push(ph);
      try {
        const wave = waveOf(phase);
        if (wave > 0) {
          if (!oldFp) throw new Error('no PT_BROWSER_FP in the proxy env');
          const w = await applyWave(exec, row.cdp_url, { guest: cfg.headful ? o.guest.headful : o.guest.headless, wave, oldFp, seed: o.profileId && cfg.profile === 'saved' ? o.profileId : row.id, platform: oldFp.platform ?? 'linux', draw: o.draw });
          ph.restartMs = w.restartMs;
          log(cfg.id, phase, `wave in place, CDP back in ${w.restartMs} ms`);
        }
        let browser = await connect(row.cdp_url);
        const dir = join(o.out, cfg.id, phase); mkdirSync(dir, { recursive: true });
        try {
          for (let run = 1; run <= o.runs; run++) {
            for (const site of o.sites) {
              let v: VisitResult | null = null;
              for (let attempt = 0; attempt < 2 && !v; attempt++) {
                // fresh: a new, empty context per visit; saved: the browser's own context, which the profile filled.
                const ctx = cfg.profile === 'fresh' ? await browser.newContext() : browser.contexts()[0];
                try { v = await visitSite(ctx, site, run, join(dir, `${site.id}-r${run}.png`)); }
                catch (e) {
                  // The connection went away (a Chromium restart, a control-plane switch): connect again, once.
                  log(cfg.id, phase, site.id, `visit failed (${msg(e)}); reconnecting`);
                  await browser.close().catch(() => {}); await sleep(3000); browser = await connect(row.cdp_url);
                } finally { if (cfg.profile === 'fresh') await ctx.close().catch(() => {}); }
              }
              v ??= { site: site.id, run, ok: false, usableMs: null, bytes: 0, requests: 0, challenge: null, status: null, error: 'lost the browser twice' };
              ph.visits.push(v);
              log(cfg.id, phase, `r${run}`, site.id, v.ok ? `OK ${v.usableMs} ms` : 'NO CONTENT', `${Math.round(v.bytes / 1024)} KiB`, v.challenge ?? '', v.error ? `(${v.error.slice(0, 100)})` : '');
            }
          }
        } finally { await browser.close().catch(() => {}); }
      } catch (e) { ph.error = msg(e); log(cfg.id, phase, 'ERROR', ph.error); }
    }
    // The metered residential bytes (settled every ~10 min, so a lower bound for a short run).
    const g = await api.req('GET', `/v1/browsers/${row.id}`).catch(() => null);
    res.residentialBytes = (g?.body as any)?.usage?.residential_bytes;
  } catch (e) { res.error = msg(e); log(cfg.id, 'ERROR', res.error); }
  finally {
    res.deleted = await api.deleteBrowser(row.id);
    log(cfg.id, 'deleted', row.id, res.deleted);
  }
  return res;
}

/** The warm-up: one managed-US headless browser visits every site once (and clicks a cookie
 *  banner's accept where one shows), then its state is saved into a new profile. */
async function warmProfile(api: Api, runId: string, sites: Site[]): Promise<string> {
  const p = await api.req('POST', '/v1/browsers/profiles', { name: `sites-${runId}-warm`, metadata: { sites_matrix_run: runId } });
  const profileId = (p.body as any)?.id;
  if (!profileId) throw new Error(`profile create ${p.status} ${scrub(JSON.stringify(p.body)).slice(0, 160)}`);
  const r = await api.createBrowser({ name: `sites-${runId}-warm`, idle_timeout_minutes: 20, max_duration_minutes: 60, on_expire: 'delete', metadata: { sites_matrix_run: runId }, proxy: { type: 'managed', country: 'US' }, profile_id: profileId }, `sites-${runId}-warm`);
  const row: any = r.body;
  if (!row?.id || !row.cdp_url) throw new Error(`warm-up create ${r.status}`);
  try {
    const b = await connect(row.cdp_url);
    const ctx = b.contexts()[0];
    for (const s of sites) {
      const page = await ctx.newPage();
      await page.goto(s.url, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await sleep(5000);
      for (const name of [/^Accept all$/i, /^Accept$/i, /^I agree$/i, /^Accept cookies$/i, /^Allow all$/i]) {
        const btn = page.getByRole('button', { name }).first();
        if (await btn.isVisible().catch(() => false)) { await btn.click({ timeout: 3000 }).catch(() => {}); break; }
      }
      await sleep(1500);
      await page.close().catch(() => {});
      log('warm-up', s.id, 'visited');
    }
    await b.close().catch(() => {});
    // A save of many sites' state can outlast the edge (Dev, 2026-12-05: 17 s for 5 origins, and a
    // 502 from Cloudflare at 61 s): read the profile back, and save again until it holds cookies.
    let cookies = 0;
    for (let i = 0; i < 3 && !cookies; i++) {
      const t0 = Date.now();
      const sv = await api.req('POST', `/v1/browsers/${row.id}/save-profile`, { profile_id: profileId }, { timeoutMs: 180_000 }).catch((e) => ({ status: 0, body: { error: msg(e) } as any, ms: 0 }));
      const back = await api.req('GET', `/v1/browsers/profiles/${profileId}`).catch(() => null);
      cookies = Number((sv.body as any)?.cookie_count ?? (back?.body as any)?.cookie_count ?? 0) || 0;
      log('warm-up', `save ${i + 1}: ${sv.status} in ${Date.now() - t0} ms, ${cookies} cookies, ${((sv.body as any)?.origins ?? (back?.body as any)?.origins ?? []).length} origins`);
    }
    if (!cookies) throw new Error('the warm-up profile holds no cookies after 3 saves');
  } finally { await api.deleteBrowser(row.id); }
  return profileId;
}

/** One table: a row per site, a column per config and phase; each cell ok/runs and the median time to usable page. */
export function table(results: ConfigRun[], sites: Site[]): string {
  const cols = results.flatMap((r) => r.phases.map((p) => ({ r, p })));
  const head = `| site (category) | ${cols.map(({ r, p }) => `${r.config.id} ${p.phase}`).join(' | ')} |`;
  const sep = `|---|${cols.map(() => '---').join('|')}|`;
  const med = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor((s.length - 1) / 2)]; };
  const rows = sites.map((s) => `| ${s.id} (${s.category}) | ${cols.map(({ p }) => {
    const v = p.visits.filter((x) => x.site === s.id);
    if (!v.length) return 'n/a';
    const ok = v.filter((x) => x.ok);
    const m = med(ok.map((x) => x.usableMs!));
    const ch = [...new Set(v.map((x) => x.challenge).filter(Boolean))].join(',');
    return `${ok.length}/${v.length}${m !== null ? ` ${(m / 1000).toFixed(1)}s` : ''} ${Math.round(med(v.map((x) => x.bytes)) ?? 0) >> 10}K${ch ? ` [${ch}]` : ''}`;
  }).join(' | ')} |`);
  const total = `| **content loaded** | ${cols.map(({ p }) => `**${p.visits.filter((x) => x.ok).length}/${p.visits.length}**`).join(' | ')} |`;
  return [head, sep, ...rows, total].join('\n');
}

async function main(argv: string[]) {
  const apiUrl = arg(argv, 'api');
  if (!apiUrl) { console.error('--api is required'); process.exit(2); }
  const api = new Api(apiUrl, readKey({ keyFile: arg(argv, 'key-file'), keyEnv: arg(argv, 'key-env') }));
  const want = arg(argv, 'configs')?.split(',').map((s) => s.trim());
  const configs = want ? CONFIGS.filter((c) => want.includes(c.id)) : CONFIGS;
  if (want && configs.length !== want.length) { console.error(`--configs: of ${CONFIGS.map((c) => c.id).join(',')}`); process.exit(2); }
  const siteIds = arg(argv, 'sites')?.split(',');
  const sites = siteIds ? SITES.filter((s) => siteIds.includes(s.id)) : SITES;
  const phases = (arg(argv, 'phases') ?? 'asbuilt,w3').split(',');
  const runs = Math.max(1, Number(arg(argv, 'runs') ?? 3));
  const runId = `${new Date().toISOString().replace(/\D/g, '').slice(0, 12)}-${Math.random().toString(36).slice(2, 6)}`;
  const out = resolve(arg(argv, 'out') ?? join(HERE, 'out', `sites-${runId}`));
  mkdirSync(out, { recursive: true });
  log(`run ${runId}: ${configs.length} configs, phases ${phases.join(',')}, ${sites.length} sites x ${runs} runs -> ${out}`);
  let guest: any = null, draw: Draw = () => { throw new Error('asbuilt only'); };
  if (phases.some((p) => p !== 'asbuilt')) ({ guest, draw } = checkoutGuest(out));

  let profileId: string | undefined;
  const sweep = async () => {
    for (const b of await api.listTagged({ sites_matrix_run: runId }).catch(() => [])) await api.deleteBrowser(b.id);
    if (profileId) await api.req('DELETE', `/v1/browsers/profiles/${profileId}`).catch(() => {});
    const left = await api.listTagged({ sites_matrix_run: runId }).catch(() => null);
    log(`sweep: ${left === null ? 'list failed' : `${left.length} browser(s) left`}${profileId ? ', warm-up profile deleted' : ''}`);
    return left !== null && left.length === 0;
  };
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { log(`${s}: sweeping`); void sweep().then(() => process.exit(1)); });

  if (configs.some((c) => c.profile === 'saved')) {
    try { profileId = await warmProfile(api, runId, sites); log(`warm-up profile ${profileId}`); }
    catch (e) { log('warm-up failed:', msg(e)); }
  }
  const results = await Promise.all(configs.map((c) => runConfig(api, c, { runId, phases, sites, runs, out, profileId, guest, draw })));
  const clean = await sweep();
  const at = new Date().toISOString();
  writeFileSync(join(out, 'sites.json'), JSON.stringify({ runId, api: apiUrl, at, phases, runs, sites: sites.map(({ id, category, url }) => ({ id, category, url })), results }, null, 1));
  const md = [`# Site-category matrix ${runId}`, '', `${apiUrl}, ${at}. Cell: content loaded / visits, median time to usable page, median KiB received, [challenges seen].`, '',
    ...results.map((r) => `- ${r.config.id}: ${r.browser ?? '-'} exit ${r.exit ?? 'host'}, create ${r.createMs ?? '?'} ms, metered residential ${r.residentialBytes ?? '?'} B${r.error ? `, ERROR ${r.error}` : ''}, deleted ${r.deleted}`),
    '', table(results, sites), ''].join('\n');
  writeFileSync(join(out, 'sites.md'), md);
  console.log(md);
  process.exit(clean && results.every((r) => !r.error) ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
