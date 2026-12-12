#!/usr/bin/env node
// Camouflage scorecard: one number (0-100) for how well a Platinum browser passes bot detectors.
//
//   bun verify/stealth/scorecard.ts --api https://api-dev.platinum.dev --key-file ~/.config/pt-climb/dev.key
//   options: --configs all|headline|<id,id>   (default all; ids below)
//            --checks <id,id>                 (default: every check in checks.ts)
//            --tries 1|2                      (default 2: a check passes when either try passes)
//            --parallel 1..3                  (browsers at once, default 3)
//            --country US                     (managed residential exit country)
//            --key-env NAME                   (read the key from an environment variable instead)
//            --browser-id brw_... [--client playwright|raw]
//                                             score one existing browser (never created or deleted here)
//            --cdp ws://127.0.0.1:<port>/ [--client playwright|raw] [--mode headless|headful] [--label <word>]
//                                             score a guest at a CDP URL with no API at all (a local guest)
//            --out <dir>  --summary <file>    (default $GITHUB_STEP_SUMMARY when set)
//
// For each config it creates a browser through the public API, visits every check's page (one
// new page per visit), parses the verdict (checks.ts), and deletes the browser in a finally. A run
// tags its browsers with metadata camo_score_run=<run id> and sweeps that tag at the end and on
// SIGINT/SIGTERM; each browser is also created with max_duration_minutes + on_expire=delete, so
// a killed runner still leaves nothing behind for long. Writes <out>/score.json and score.md,
// plus each visit's page text, parse and screenshot under <out>/<config>/.
//
// Score = passed checks / checks x 100 per config. The headline is Playwright + managed
// residential + headless (pw-resi-headless). See verify/stealth/README.md.

import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Api, readKey, scrub, type BrowserRow } from './api.ts';
import { CHECKS, checkVerdict, score, type Attempt, type Check, type CheckResult } from './checks.ts';
import { driverFor, type ClientKind, type Driver } from './drivers.ts';

export interface Config { id: string; client: ClientKind; residential: boolean; headful: boolean }

export const CONFIGS: Config[] = (['playwright', 'raw'] as const).flatMap((client) =>
  [false, true].flatMap((headful) => [true, false].map((residential) => ({
    id: `${client === 'playwright' ? 'pw' : 'raw'}-${residential ? 'resi' : 'direct'}-${headful ? 'headful' : 'headless'}`,
    client, residential, headful,
  }))));
export const HEADLINE = 'pw-resi-headless';

/** The config an existing browser is: its proxy and mode as the API reports them, the client as asked.
 *  A local guest (--cdp) is `local`, whatever its exit, with its label (a persona) last. */
export function configFor(client: ClientKind, b: Pick<BrowserRow, 'proxy' | 'headful'> & { id?: string }, label?: string): Config {
  const net = b.id === LOCAL_ID ? 'local' : b.proxy?.type === 'managed' ? 'resi' : b.proxy ? 'custom' : 'direct';
  const id = `${client === 'playwright' ? 'pw' : 'raw'}-${net}-${b.headful ? 'headful' : 'headless'}${label ? `-${label}` : ''}`;
  return { id, client, residential: net === 'resi', headful: !!b.headful };
}

/** --cdp: a guest at a CDP URL of its own (the image under docker, as verify/stealth/run-image.sh
 *  runs it), scored with no API: nothing is created, minted, listed or deleted, and a reconnect
 *  goes to the same URL. */
export const LOCAL_ID = 'local';
export type ScoreApi = Pick<Api, 'base' | 'createBrowser' | 'existingBrowser' | 'listTagged' | 'deleteBrowser'>;
export function localApi(cdpUrl: string, headful: boolean): { api: ScoreApi; row: BrowserRow } {
  if (!/^wss?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(cdpUrl)) throw new Error('--cdp is a ws:// URL on this machine (127.0.0.1 or localhost)');
  const row: BrowserRow = { id: LOCAL_ID, status: 'running', cdp_url: cdpUrl, headful, proxy: null };
  const api: ScoreApi = {
    base: 'local',
    createBrowser: async () => { throw new Error('a local guest is never created here'); },
    existingBrowser: async () => row,
    listTagged: async () => [],
    deleteBrowser: async () => true,
  };
  return { api, row };
}

export function selectConfigs(spec: string): Config[] {
  if (spec === 'all') return CONFIGS;
  if (spec === 'headline') return CONFIGS.filter((c) => c.id === HEADLINE);
  const ids = spec.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = ids.filter((i) => !CONFIGS.some((c) => c.id === i));
  if (bad.length) throw new Error(`unknown config(s) ${bad.join(', ')}; known: ${CONFIGS.map((c) => c.id).join(', ')}`);
  return CONFIGS.filter((c) => ids.includes(c.id));
}

export interface ConfigResult {
  config: Config;
  browser?: { id: string; proxy?: { country?: string | null; timezone?: string | null } | null };
  /** Set when the config could not run (create/connect failed): its score is null, not 0. */
  error?: string;
  /** Each create that failed before the one that worked (or before giving up). */
  createErrors?: string[];
  /** Reliability notes that are not camouflage verdicts (the blank-tab connect workaround). */
  notes?: string[];
  checks: CheckResult[];
  score: number | null;
  passed: number;
  pageLoads: number;
  ms: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (e: unknown) => scrub(String((e as any)?.message ?? e)).split('\n')[0].slice(0, 300);
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, fail) => setTimeout(() => fail(new Error(`${what} timed out after ${ms} ms`)), ms))]);
}
const log = (...a: unknown[]) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

// ---------- one visit ----------

/** Opens the page, polls the parser from minMs to maxMs (checks.ts), saves the evidence, closes the page. */
export async function visit(driver: Driver, check: Check, base: string): Promise<Attempt> {
  const t0 = Date.now();
  let v;
  try { v = await withTimeout(driver.open(check.url), 90_000, 'open'); }
  catch (e) { return { verdict: 'FAIL', signals: [`could not open: ${msg(e)}`], noVerdict: true, error: msg(e), ms: Date.now() - t0 }; }
  let cap: any = null; let parsed: ReturnType<Check['parse']> | null = null; let readErr: string | undefined;
  let clicked: boolean | undefined;
  try {
    await sleep(check.minMs);
    for (;;) {
      try {
        cap = await withTimeout(v.capture(check.extract), 20_000, 'read');
        parsed = check.parse({ ...cap, error: v.nav.error });
        readErr = undefined;
        if (parsed.verdict === 'PASS' || (parsed.verdict === 'FAIL' && check.failIsFinal)) break;
      } catch (e) { readErr = msg(e); }
      if (Date.now() - t0 >= check.maxMs) break;
      if (check.clickAfterMs !== undefined && clicked === undefined && Date.now() - t0 >= check.clickAfterMs) {
        clicked = await withTimeout(v.clickTurnstile(), 20_000, 'click').catch(() => false);
        continue;
      }
      await sleep(check.clickAfterMs !== undefined ? 1000 : 2000);
    }
    await v.screenshot(`${base}.png`);
  } finally {
    writeFileSync(`${base}.txt`, cap?.text ?? '');
    writeFileSync(`${base}.json`, JSON.stringify({ check: check.id, url: check.url, nav: v.nav, title: cap?.title, finalUrl: cap?.finalUrl, extra: cap?.extra, parsed, readErr, clicked, ms: Date.now() - t0 }, null, 1));
    await withTimeout(v.close(), 15_000, 'close').catch(() => {});
  }
  const ms = Date.now() - t0;
  if (!parsed || parsed.verdict === null) {
    const why = readErr ?? v.nav.error ?? `no verdict in ${Math.round(check.maxMs / 1000)} s`;
    return { verdict: 'FAIL', signals: [`no verdict: ${why}`], noVerdict: true, ...(readErr || v.nav.error ? { error: readErr ?? v.nav.error } : {}), ms, status: v.nav.status };
  }
  const signals = check.clickAfterMs === undefined ? parsed.signals
    : [...parsed.signals, ...(clicked === false ? ['no widget to click'] : clicked ? [] : ['passed before the click'])];
  return { verdict: parsed.verdict, signals, ...(parsed.metrics ? { metrics: parsed.metrics } : {}), ms, status: v.nav.status, ...(clicked !== undefined ? { clicked } : {}) };
}

// ---------- one config ----------

/** The visit failed because the CDP connection or the page target went away, not on a verdict. */
export const lostConnection = (a: Attempt) =>
  !!a.noVerdict && /has been closed|Target closed|WebSocket is not open|socket hang up|disconnected|raw CDP: .*timed out/i.test(a.error ?? '');

export async function runConfig(api: ScoreApi, cfg: Config, o: { runId: string; checks: Check[]; tries: number; country: string; out: string; existing?: BrowserRow }): Promise<ConfigResult> {
  const t0 = Date.now();
  const res: ConfigResult = { config: cfg, checks: [], score: null, passed: 0, pageLoads: 0, ms: 0 };
  const dir = join(o.out, cfg.id); mkdirSync(dir, { recursive: true });
  const body: Record<string, unknown> = {
    name: `camo-score-${o.runId}-${cfg.id}`.slice(0, 64),
    headful: cfg.headful,
    idle_timeout_minutes: 30,
    max_duration_minutes: 60,
    on_expire: 'delete',
    metadata: { camo_score_run: o.runId, camo_score_config: cfg.id },
    ...(cfg.residential ? { proxy: { type: 'managed', country: o.country } } : {}),
  };
  let row: BrowserRow | undefined;
  let driver: Driver | undefined;
  const tag = { camo_score_run: o.runId, camo_score_config: cfg.id };
  // A failed create can leave a `failed` browser behind with no id in the answer: find it by tag.
  const dropLeftovers = async () => {
    for (const b of await api.listTagged(tag).catch(() => [] as BrowserRow[])) {
      const ok = await api.deleteBrowser(b.id);
      log(`${cfg.id}: delete leftover ${b.id} (${b.status ?? '?'}) ${ok ? 'ok' : 'FAILED'}`);
    }
  };
  try {
    // Two creates at most, each with its own Idempotency-Key: a create that failed on the server
    // ("Chromium did not answer", proxy_exit_unreachable) is answered "create it again". A
    // refusal (4xx: no credits, no flag, bad key) is not retried.
    if (o.existing) { row = o.existing; log(`${cfg.id}: scoring existing ${row.id} (not created, not deleted); connecting (${cfg.client})`); }
    for (let n = 1; n <= 2 && !row; n++) {
      log(`${cfg.id}: creating${n > 1 ? ` (again, ${n})` : ''}`);
      const c = await api.createBrowser(body, `camo-score-${o.runId}-${cfg.id}-${n}`);
      if (c.status < 300 && c.body?.id) { row = c.body; log(`${cfg.id}: ${row.id} running in ${Math.round(c.ms / 1000)} s; connecting (${cfg.client})`); break; }
      const b: any = c.body;
      const why = `create -> ${c.status} ${typeof b === 'object' && b ? scrub(`${b.code ?? ''} ${b.error ?? ''}`.trim() || JSON.stringify(b).slice(0, 160)) : scrub(String(b ?? '')).replace(/\s+/g, ' ').slice(0, 120)}`;
      (res.createErrors ??= []).push(why);
      log(`${cfg.id}: ${why}`);
      await dropLeftovers();
      if (c.status >= 400 && c.status < 500) break;
    }
    if (!row) throw new Error(res.createErrors!.join('; '));
    res.browser = { id: row.id, proxy: row.proxy ? { country: row.proxy.country ?? null, timezone: row.proxy.timezone ?? null } : null };
    driver = await withTimeout(driverFor(cfg.client, row.cdp_url!), 150_000, 'connect');
    if (driver.notes.length) { res.notes = [...driver.notes]; log(`${cfg.id}: ${driver.notes.join('; ')}`); }
    let reconnects = 0;
    for (const check of o.checks) {
      const attempts: Attempt[] = [];
      for (let t = 1; t <= o.tries; t++) {
        let a = await visit(driver, check, join(dir, `${check.id}-t${t}`));
        // A dropped CDP connection is not a detector's verdict: reconnect (at most twice per config)
        // and redo this visit. If the browser cannot be reached again, the config reads n/a.
        while (lostConnection(a)) {
          if (reconnects >= 2) throw new Error(`CDP connection lost again at ${check.id} after ${reconnects} reconnects: ${a.error}`);
          reconnects++;
          (res.notes ??= []).push(`CDP connection lost at ${check.id} (${(a.error ?? '').slice(0, 90)}); reconnected`);
          log(`${cfg.id}: connection lost at ${check.id}; reconnecting (${reconnects})`);
          await withTimeout(driver.disconnect(), 15_000, 'disconnect').catch(() => {});
          const fresh = await api.existingBrowser(row.id).catch((e) => { throw new Error(`CDP connection lost at ${check.id}, browser unreachable: ${msg(e)}`); });
          driver = await withTimeout(driverFor(cfg.client, fresh.cdp_url!), 150_000, 'reconnect');
          a = await visit(driver, check, join(dir, `${check.id}-t${t}`));
        }
        attempts.push(a); res.pageLoads++;
        log(`${cfg.id}: ${check.id} try ${t}: ${a.verdict}${a.signals.length ? ` (${a.signals.slice(0, 3).join('; ')})` : ''} ${Math.round(a.ms / 1000)} s`);
        if (a.verdict === 'PASS') break;
        if (t < o.tries) await sleep(3000);
      }
      res.checks.push({ id: check.id, label: check.label, attempts, verdict: checkVerdict(attempts) });
    }
    res.score = score(res.checks);
    res.passed = res.checks.filter((c) => c.verdict === 'PASS').length;
    const unmasked = res.checks.find((c) => c.id === 'sannysoft')?.attempts.flatMap((a) => a.signals.filter((x) => x.startsWith('unmasked: ')));
    if (unmasked?.length) {
      (res.notes ??= []).push(`stealth layer missing on this browser (${[...new Set(unmasked.map((x) => x.slice(10)))].join(', ')}): scored as measured, but a product failure, not a detector change`);
      log(`${cfg.id}: ${res.notes!.at(-1)}`);
    }
  } catch (e) {
    res.error = msg(e);
    log(`${cfg.id}: ERROR ${res.error}`);
  } finally {
    if (driver) await withTimeout(driver.disconnect(), 15_000, 'disconnect').catch(() => {});
    if (row && !o.existing) {
      const ok = await api.deleteBrowser(row.id);
      log(`${cfg.id}: delete ${row.id} ${ok ? 'ok' : 'FAILED (the run sweep retries)'}`);
    }
    res.ms = Date.now() - t0;
  }
  return res;
}

// ---------- report ----------

const short = (id: string) => id.replace('pw-', 'pw·').replace('raw-', 'raw·').replace('-headless', '·headless').replace('-headful', '·headful');

export function cell(c: CheckResult | undefined): string {
  if (!c) return '–';
  const [a1] = c.attempts;
  if (c.verdict === 'PASS') return a1.verdict === 'PASS' ? 'PASS' : 'PASS (2nd)';
  return c.attempts.every((a) => a.noVerdict) ? 'FAIL (no verdict)' : 'FAIL';
}

export function markdown(run: { runId: string; api: string; at: string; results: ConfigResult[]; checks: Check[]; tries: number; existing?: string }): string {
  const rs = run.results;
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const head = rs.find((r) => r.config.id === HEADLINE);
  const out: string[] = [];
  out.push(`## Camouflage scorecard: ${head ? `headline ${head.score ?? 'n/a'} / 100 (${head.passed}/${run.checks.length}, ${HEADLINE})` : 'no headline config in this run'}`, '');
  out.push(`Run \`${run.runId}\` against ${run.api} at ${run.at}. ${run.checks.length} checks, ${run.tries} tr${run.tries === 1 ? 'y' : 'ies'} each; PASS (2nd) passed on the second try.`, '');
  if (run.existing === LOCAL_ID) out.push('Scored a local guest at a CDP URL (--cdp): no API, nothing created or deleted. Its exit is the machine\'s own.', '');
  else if (run.existing) out.push(`Scored the existing browser \`${run.existing}\` (made elsewhere, for example with hand-swapped guest files); this run neither created nor deleted it.`, '');
  out.push(`| Check | ${rs.map((r) => (r.config.id === HEADLINE ? `**${short(r.config.id)}** ★` : short(r.config.id))).join(' | ')} |`);
  out.push(`|---|${rs.map(() => '---').join('|')}|`);
  for (const ch of run.checks) out.push(`| ${ch.label} | ${rs.map((r) => (r.error ? 'ERR' : cell(r.checks.find((c) => c.id === ch.id)))).join(' | ')} |`);
  out.push(`| **Score** | ${rs.map((r) => (r.error ? '**n/a**' : `**${r.score}** (${r.passed}/${r.checks.length})`)).join(' | ')} |`);
  out.push(`| page loads | ${rs.map((r) => String(r.pageLoads)).join(' | ')} |`, '');
  const errs = rs.filter((r) => r.error);
  if (errs.length) { out.push('Configs that could not run:', ''); for (const r of errs) out.push(`- \`${r.config.id}\`: ${esc(r.error!)}`); out.push(''); }
  const noted = rs.filter((r) => r.notes?.length);
  if (noted.length) { out.push('Notes (connection fixes are not scored; a missing stealth layer is):', ''); for (const r of noted) out.push(`- \`${r.config.id}\`: ${esc(r.notes!.join('; '))}`); out.push(''); }
  const retried = rs.filter((r) => !r.error && r.createErrors?.length);
  if (retried.length) { out.push('Creates that failed once, then worked:', ''); for (const r of retried) out.push(`- \`${r.config.id}\`: ${esc(r.createErrors!.join('; '))}`); out.push(''); }
  for (const r of rs.filter((x) => !x.error)) {
    const fails = r.checks.filter((c) => c.attempts.some((a) => a.verdict !== 'PASS' || a.signals.length || a.metrics));
    out.push(`<details><summary>${r.config.id}: signals${r.browser?.proxy ? ` (exit ${r.browser.proxy.country ?? '?'}, ${r.browser.proxy.timezone ?? '?'})` : ''}</summary>`, '');
    out.push('| Check | Try 1 | Try 2 | Signals | Metrics |', '|---|---|---|---|---|');
    for (const c of fails) {
      const a = c.attempts;
      const sig = a.map((x, i) => (x.signals.length ? `${a.length > 1 ? `t${i + 1}: ` : ''}${x.signals.join('; ')}` : '')).filter(Boolean).join(' / ');
      const met = a.at(-1)?.metrics ? Object.entries(a.at(-1)!.metrics!).map(([k, v]) => `${k}=${v}`).join(' ') : '';
      out.push(`| ${c.label} | ${a[0]?.verdict ?? '–'} | ${a[1]?.verdict ?? '–'} | ${esc(sig).slice(0, 400)} | ${met} |`);
    }
    out.push('', '</details>', '');
  }
  return out.join('\n');
}

// ---------- main ----------

function args(argv: string[]) {
  const o: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
    const [k, inline] = a.slice(2).split('=', 2);
    o[k] = inline ?? argv[++i] ?? '';
  }
  return o;
}

async function main() {
  const a = args(process.argv.slice(2));
  if (!a.api && !a.cdp) throw new Error('usage: bun verify/stealth/scorecard.ts (--api <https://api...> (--key-file <path> | --key-env <NAME>) [--configs all|headline|ids | --browser-id brw_... --client playwright|raw] | --cdp <ws://127.0.0.1:port/> [--client playwright|raw] [--mode headless|headful] [--label word]) [--checks ids] [--tries 2] [--parallel 3] [--country US] [--out dir] [--summary file]');
  const clientOf = () => {
    const client = (a.client ?? 'playwright') as ClientKind;
    if (client !== 'playwright' && client !== 'raw') throw new Error('--client is playwright or raw');
    return client;
  };
  // --browser-id: score one existing browser (a fix agent's, guest files swapped by hand) with the
  // same checks. Its config is read from the browser itself; the client comes from --client.
  // --cdp: score a local guest, with no API (localApi).
  let existing: BrowserRow | undefined;
  let configs: Config[];
  let api: ScoreApi;
  if (a.cdp) {
    if (a.api || a.configs || a['browser-id']) throw new Error('--cdp goes without --api, --configs and --browser-id');
    if (a.mode && a.mode !== 'headless' && a.mode !== 'headful') throw new Error('--mode is headless or headful');
    if (a.label && !/^[\w-]{1,24}$/.test(a.label)) throw new Error('--label is one word (letters, digits, - and _)');
    ({ api, row: existing } = localApi(a.cdp, a.mode === 'headful'));
    configs = [configFor(clientOf(), existing, a.label)];
  } else if (a['browser-id']) {
    api = new Api(a.api, readKey({ keyFile: a['key-file'], keyEnv: a['key-env'] }));
    if (a.configs) throw new Error('--browser-id and --configs do not go together');
    const client = clientOf();
    existing = await api.existingBrowser(a['browser-id']);
    configs = [configFor(client, existing)];
  } else {
    api = new Api(a.api, readKey({ keyFile: a['key-file'], keyEnv: a['key-env'] }));
    configs = selectConfigs(a.configs ?? 'all');
  }
  const checkIds = a.checks?.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = (checkIds ?? []).filter((i) => !CHECKS.some((c) => c.id === i));
  if (unknown.length) throw new Error(`unknown check(s) ${unknown.join(', ')}; known: ${CHECKS.map((c) => c.id).join(', ')}`);
  const checks = checkIds ? CHECKS.filter((c) => checkIds.includes(c.id)) : CHECKS;
  const tries = Math.min(2, Math.max(1, Number(a.tries ?? 2) || 2));
  const parallel = Math.min(3, Math.max(1, Number(a.parallel ?? 3) || 3));
  const country = (a.country ?? 'US').toUpperCase();
  const now = new Date();
  const runId = `${now.toISOString().slice(0, 16).replace(/[-:T]/g, '')}-${Math.random().toString(36).slice(2, 6)}`;
  const out = resolve(a.out ?? join(fileURLToPath(new URL('.', import.meta.url)), 'out', `score-${runId}`));
  mkdirSync(out, { recursive: true });
  log(`run ${runId}: ${configs.length} config(s) x ${checks.length} checks, ${parallel} at once, out ${out}`);

  let swept = false;
  const sweep = async () => {
    if (swept) return true; swept = true;
    try {
      const left = await api.listTagged({ camo_score_run: runId });
      let ok = true;
      for (const b of left) { const d = await api.deleteBrowser(b.id); ok &&= d; log(`sweep: delete ${b.id} ${d ? 'ok' : 'FAILED'}`); }
      const still = await api.listTagged({ camo_score_run: runId });
      if (still.length) { log(`sweep: ${still.length} browser(s) still listed: ${still.map((b) => b.id).join(', ')}`); return false; }
      return ok;
    } catch (e) { log(`sweep failed: ${msg(e)}`); return false; }
  };
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, async () => { log(`${sig}: sweeping run ${runId}`); await sweep(); process.exit(130); });

  const results: ConfigResult[] = new Array(configs.length);
  let cleanOk = false;
  try {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(parallel, configs.length) }, async () => {
      while (next < configs.length) {
        const i = next++;
        results[i] = await runConfig(api, configs[i], { runId, checks, tries, country, out, existing });
      }
    }));
  } finally {
    cleanOk = await sweep();
  }

  const at = now.toISOString();
  const md = markdown({ runId, api: api.base, at, results, checks, tries, existing: existing?.id });
  const json = {
    run_id: runId, api: api.base, at, tries, headline: HEADLINE, existing_browser: existing?.id ?? null,
    headline_score: results.find((r) => r.config.id === HEADLINE)?.score ?? null,
    checks: checks.map((c) => ({ id: c.id, label: c.label, url: c.url })),
    configs: results.map((r) => ({ ...r.config, browser_id: r.browser?.id, proxy: r.browser?.proxy ?? null, error: r.error, create_errors: r.createErrors ?? [], notes: r.notes ?? [], score: r.score, passed: r.passed, page_loads: r.pageLoads, ms: r.ms, checks: r.checks })),
    cleanup_ok: cleanOk,
  };
  writeFileSync(join(out, 'score.json'), JSON.stringify(json, null, 1));
  writeFileSync(join(out, 'score.md'), md);
  const summary = a.summary ?? process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${md}\n`);
  console.log(md);
  console.log(`wrote ${join(out, 'score.json')}`);
  if (!cleanOk) { log('cleanup did not prove every browser gone'); process.exit(1); }
  if (results.some((r) => r.error)) process.exit(1);
}

// Run as a script (node or bun), not when the tests import it.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`scorecard: ${msg(e)}`); process.exit(2); });
}
