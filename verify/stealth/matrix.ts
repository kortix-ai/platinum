#!/usr/bin/env node
// Camouflage matrix: every public bot detector and anti-bot vendor page we can reach, for each
// {headless, headful} x {Linux, Windows fingerprint} cell, and per cell each camouflage phase, all
// through the managed residential proxy. One table and one JSON.
//
//   node verify/stealth/matrix.ts --api https://api-dev.platinum.dev --key-file ~/.config/pt-climb/dev.key
//   options: --cells L-HL,W-HL,L-HF,W-HF   (L/W = Linux/Windows fingerprint, HL/HF = headless/headful)
//            --phases asbuilt,w3,w4         (default asbuilt,w3,w4)
//            --checks <id,id>               (default: the scorecard's 11 (checks.ts) + extra.ts's)
//            --tries 1|2                    (default 1; a visit that showed no verdict is always retried once)
//            --repeat N                     (default 1; N independent visits per check: a pass rate, the
//                                           verdict is the majority's; Turnstile and vendor pages vary)
//            --country US|none  --out <dir>   (none: no proxy, the host's own egress; a control)
//            --client playwright|raw        (default playwright; raw: a CDP client that enables no domain)
//            --browser-id brw_...           (with one --cells cell: measure that existing browser, not deleted)
//            --cdp <ws-url> [--label x]     score one CDP endpoint instead (a local guest:
//                                           verify/fingerprint/guest-local.ts); no API, no phases
//
// Phases. One browser per cell, so every phase of a cell goes out through the same residential exit
// (sticky per sandbox): a verdict that moves between phases moved because of the browser.
//   asbuilt  the browser as the lane built it (camouflage waves off: today's main, byte for byte).
//   w3, w4   this checkout's guest put in place in the same browser: its stealth.cjs, cdp-proxy.js and
//            chromium-camo<N>.flags (guest-files.ts, from image.ts's own bundle), PT_BROWSER_CAMO=<N>
//            and the wave's fingerprint fields in the CDP proxy's env (a shim), then the proxy and
//            Chromium restarted. This is how an unmerged wave is measured on a lane that runs main;
//            once a wave is deployed, `asbuilt` with the org's camoWave<N> grant measures the same.
//
// Every browser is tagged metadata.camo_matrix_run=<run>, created with max_duration_minutes and
// on_expire "delete", deleted in a finally, and the tag is swept (and proven empty) at the end and
// on SIGINT/SIGTERM. Exit 0 when every cell ran and the sweep is empty, 1 otherwise, 2 on usage.

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Api, readKey, scrub } from './api.ts';
import { CHECKS, type Attempt, type Check } from './checks.ts';
import { EXTRA_CHECKS } from './extra.ts';
import { driverFor, type ClientKind, type Driver } from './drivers.ts';
import { lostConnection, visit } from './scorecard.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (e: unknown) => scrub(String((e as any)?.message ?? e)).split('\n')[0].slice(0, 300);
const log = (...a: unknown[]) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const b64 = (s: string) => Buffer.from(s).toString('base64');

export const CELLS = ['L-HL', 'W-HL', 'L-HF', 'W-HF'] as const;
export type Cell = (typeof CELLS)[number];
export const ALL_CHECKS: Check[] = [...CHECKS, ...EXTRA_CHECKS];
/** A phase: asbuilt, or a camouflage wave this checkout ships (w3, w4, ...). */
export const waveOf = (phase: string) => (phase === 'asbuilt' ? 0 : Number(/^w(\d+)$/.exec(phase)?.[1] ?? NaN));

export interface PhaseResult { phase: string; error?: string; restartMs?: number; flagsSeen?: string; reconnects?: number; checks: { id: string; label: string; attempts: Attempt[]; verdict: 'PASS' | 'FAIL'; samples?: { pass: number; n: number } }[] }
export interface CellResult { cell: Cell; browser?: string; exit?: { ip?: string | null; timezone?: string | null }; createMs?: number; error?: string; deleted?: boolean; fpOffEqual?: boolean; phases: PhaseResult[] }

/** Fields a wave changes in the draw: those whose value differs between the checkout's off and on draws. */
export function waveFields(off: Record<string, unknown>, on: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(off), ...Object.keys(on)])].filter((k) => JSON.stringify(off[k]) !== JSON.stringify(on[k]));
}

/** One table: a row per check, a column per cell and phase; each cell PASS/FAIL and its headline number. */
export function table(results: CellResult[], checks: Check[]): string {
  const cols = results.flatMap((r) => r.phases.map((p) => ({ r, p })));
  const head = `| check | ${cols.map(({ r, p }) => `${r.cell} ${p.phase}`).join(' | ')} |`;
  const sep = `|---|${cols.map(() => '---').join('|')}|`;
  const rows = checks.map((c) => `| ${c.label} | ${cols.map(({ p }) => cellText(p.checks.find((x) => x.id === c.id))).join(' | ')} |`);
  const passed = `| **passed** | ${cols.map(({ p }) => `**${p.checks.filter((x) => x.verdict === 'PASS').length}/${p.checks.length}**`).join(' | ')} |`;
  return [head, sep, ...rows, passed].join('\n');
}
function cellText(c: PhaseResult['checks'][number] | undefined): string {
  if (!c) return 'n/a';
  const a = c.attempts.find((x) => x.verdict === 'PASS') ?? c.attempts[c.attempts.length - 1];
  const m = a?.metrics ?? {};
  const n = m.bot_score !== undefined ? ` ${m.bot_score}` : m.score !== undefined ? ` ${m.score}` : '';
  const rate = c.samples && c.samples.n > 1 ? ` ${c.samples.pass}/${c.samples.n}` : '';
  return `${c.verdict === 'PASS' ? 'PASS' : a?.noVerdict && !rate ? 'FAIL (no verdict)' : 'FAIL'}${rate}${n}`;
}
/** Under the table: each failing check's signals, per cell and phase, in the detector's words. */
export function signalsText(results: CellResult[], checks: Check[]): string {
  const out: string[] = [];
  for (const c of checks) {
    const per: string[] = [];
    for (const r of results) for (const p of r.phases) {
      const x = p.checks.find((y) => y.id === c.id);
      const a = x?.attempts[x.attempts.length - 1];
      if (x && a && (x.verdict === 'FAIL' || a.signals.length)) per.push(`  - ${r.cell} ${p.phase}: ${a.signals.join('; ').slice(0, 600) || '(none)'}`);
    }
    if (per.length) out.push(`- **${c.label}**`, ...per);
  }
  return out.join('\n');
}

// ---------- the run ----------

/** --checks a,b,c: those checks in that order (a page's first visit in a browser is a cold one). */
export function pickChecks(ids: string | undefined): Check[] {
  if (!ids) return ALL_CHECKS;
  return ids.split(',').map((id) => {
    const c = ALL_CHECKS.find((x) => x.id === id.trim());
    if (!c) { console.error(`--checks: no check ${id} (${ALL_CHECKS.map((x) => x.id).join(',')})`); process.exit(2); }
    return c;
  });
}

function arg(argv: string[], k: string): string | undefined { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; }

/** --cdp: the checks against one CDP endpoint (a local guest), as one cell and phase. */
async function scoreEndpoint(url: string, label: string, checks: Check[], tries: number, out: string) {
  const pr: PhaseResult = { phase: label, checks: [] };
  const driver = await driverFor((arg(process.argv.slice(2), 'client') ?? 'playwright') as ClientKind, url);
  try {
    for (const c of checks) {
      const dir = join(out, label); mkdirSync(dir, { recursive: true });
      const attempts: Attempt[] = [];
      for (let t = 1; t <= 2; t++) {
        const a = await visit(driver, c, join(dir, `${c.id}-t${t}`));
        attempts.push(a);
        if (a.verdict === 'PASS' || (t >= tries && !a.noVerdict)) break;
      }
      pr.checks.push({ id: c.id, label: c.label, attempts, verdict: attempts.some((a) => a.verdict === 'PASS') ? 'PASS' : 'FAIL' });
      const last = attempts[attempts.length - 1];
      log(label, c.id, pr.checks[pr.checks.length - 1].verdict, JSON.stringify(last.metrics ?? {}), last.signals.join('; ').slice(0, 300));
    }
  } finally { await driver.disconnect(); }
  return pr;
}

async function main(argv: string[]) {
  const cdp = arg(argv, 'cdp');
  if (cdp) {
    const checks = pickChecks(arg(argv, 'checks'));
    const label = arg(argv, 'label') ?? 'local';
    const out = resolve(arg(argv, 'out') ?? join(HERE, 'out', `local-${Date.now()}`));
    const pr = await scoreEndpoint(cdp, label, checks, Number(arg(argv, 'tries') ?? 1), out);
    const r: CellResult[] = [{ cell: 'L-HL', phases: [pr] }];
    writeFileSync(join(out, `${label}.json`), JSON.stringify(pr, null, 1));
    console.log([table(r, checks), '', signalsText(r, checks)].join('\n'));
    process.exit(0);
  }
  const apiUrl = arg(argv, 'api');
  if (!apiUrl) { console.error('--api is required'); process.exit(2); }
  const api = new Api(apiUrl, readKey({ keyFile: arg(argv, 'key-file'), keyEnv: arg(argv, 'key-env') }));
  const cells = (arg(argv, 'cells') ?? CELLS.join(',')).split(',').map((s) => s.trim()) as Cell[];
  if (cells.some((c) => !CELLS.includes(c))) { console.error(`--cells: one of ${CELLS.join(',')}`); process.exit(2); }
  const phases = (arg(argv, 'phases') ?? 'asbuilt,w3,w4').split(',').map((s) => s.trim());
  if (phases.some((p) => Number.isNaN(waveOf(p)))) { console.error('--phases: asbuilt or w<N>'); process.exit(2); }
  const checks = pickChecks(arg(argv, 'checks'));
  const tries = Math.max(1, Math.min(2, Number(arg(argv, 'tries') ?? 1)));
  const repeat = Math.max(1, Math.min(20, Number(arg(argv, 'repeat') ?? 1)));
  const country = arg(argv, 'country') ?? 'US';
  const runId = `${new Date().toISOString().replace(/\D/g, '').slice(0, 12)}-${Math.random().toString(36).slice(2, 6)}`;
  const out = resolve(arg(argv, 'out') ?? join(HERE, 'out', `matrix-${runId}`));
  mkdirSync(out, { recursive: true });
  log(`run ${runId}: cells ${cells.join(',')}, phases ${phases.join(',')}, ${checks.length} checks -> ${out}`);

  // This checkout's guest files (under bun), once.
  let guest: any = null, draw: Draw = () => { throw new Error('no draw: asbuilt only'); };
  if (phases.some((p) => p !== 'asbuilt')) {
    try { ({ guest, draw } = checkoutGuest(out)); } catch (e) { console.error(msg(e)); process.exit(1); }
  }

  let swept = false;
  const sweep = async () => {
    if (swept) return true; swept = true;
    for (const b of await api.listTagged({ camo_matrix_run: runId }).catch(() => [])) await api.deleteBrowser(b.id);
    const left = await api.listTagged({ camo_matrix_run: runId }).catch(() => null);
    log(`sweep: ${left === null ? 'list failed' : `${left.length} browser(s) left with the run tag`}`);
    return left !== null && left.length === 0;
  };
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { log(`${s}: sweeping`); void sweep().then(() => process.exit(1)); });

  const client = (arg(argv, 'client') ?? 'playwright') as ClientKind;
  if (client !== 'playwright' && client !== 'raw') { console.error('--client: playwright or raw'); process.exit(2); }
  const existing = arg(argv, 'browser-id');
  if (existing && cells.length !== 1) { console.error('--browser-id takes exactly one --cells cell'); process.exit(2); }
  const results = await Promise.all(cells.map((cell) => runCell(api, cell, { repeat, runId, phases, checks, tries, country, out, guest, draw, client, existing })));
  const clean = await sweep();
  const at = new Date().toISOString();
  writeFileSync(join(out, 'matrix.json'), JSON.stringify({ runId, api: apiUrl, at, country, client, phases, checks: checks.map((c) => ({ id: c.id, label: c.label, url: c.url })), results }, null, 1));
  const md = [`# Camouflage matrix ${runId}`, '', `${apiUrl}, ${at}, managed residential exit ${country}, client ${client}. One browser per cell; its phases share its exit.`, '',
    ...results.map((r) => `- ${r.cell}: ${r.browser ?? '-'} exit ${r.exit?.ip ?? '?'} (${r.exit?.timezone ?? '?'}), create ${r.createMs ?? '?'} ms${r.error ? `, ERROR ${r.error}` : ''}${r.fpOffEqual === false ? ', off draw differs from the guest\'s' : ''}, deleted ${r.deleted}`),
    '', table(results, checks), '', '## Signals', '', signalsText(results, checks), ''].join('\n');
  writeFileSync(join(out, 'matrix.md'), md);
  console.log(md);
  process.exit(clean && results.every((r) => !r.error && r.phases.every((p) => !p.error)) ? 0 : 1);
}

interface RunOpts { repeat: number; runId: string; phases: string[]; checks: Check[]; tries: number; country: string; out: string; guest: any; client: ClientKind; existing?: string; draw: Draw }

async function runCell(api: Api, cell: Cell, o: RunOpts): Promise<CellResult> {
  const res: CellResult = { cell, phases: [] };
  const headful = cell.endsWith('HF'), platform = cell.startsWith('W') ? 'windows' : 'linux';
  const body = {
    name: `camo-matrix-${o.runId}-${cell}`, headful, idle_timeout_minutes: 30, max_duration_minutes: 150, on_expire: 'delete',
    metadata: { camo_matrix_run: o.runId }, ...(o.country === 'none' ? {} : { proxy: { type: 'managed', country: o.country } }),
    ...(platform === 'windows' ? { fingerprint: { platform: 'windows' } } : {}),
  };
  const t0 = Date.now();
  const r = o.existing ? { status: 200, body: await api.existingBrowser(o.existing).catch((e) => ({ error: msg(e) })) } : await api.createBrowser(body, `camo-matrix-${o.runId}-${cell}`);
  res.createMs = Date.now() - t0;
  const row: any = r.body;
  if (o.existing && row?.id) row.sandbox_id ??= (await api.req('GET', `/v1/browsers/${row.id}`)).body?.sandbox_id;
  if (!row?.id || !row.cdp_url) { res.error = `create ${r.status} ${scrub(JSON.stringify(r.body)).slice(0, 200)}`; log(cell, res.error); return res; }
  res.browser = row.id; res.exit = { ip: row.proxy?.exit_ip, timezone: row.proxy?.timezone };
  log(cell, row.id, `created in ${res.createMs} ms, exit ${row.proxy?.exit_ip ?? '?'}`);
  const exec = sandboxExec(api, row.sandbox_id);
  try {
    // The fingerprint the create drew, as the CDP proxy has it.
    const oldFp = await proxyFingerprint(exec);
    for (const phase of o.phases) {
      const pr: PhaseResult = { phase, checks: [] };
      res.phases.push(pr);
      const wave = waveOf(phase);
      try {
        if (wave > 0) {
          if (!oldFp) throw new Error('no PT_BROWSER_FP in the proxy env: cannot draw the wave');
          const w = await applyWave(exec, row.cdp_url, { guest: headful ? o.guest.headful : o.guest.headless, wave, oldFp, seed: row.id, platform, draw: o.draw });
          pr.restartMs = w.restartMs; pr.flagsSeen = w.flagsSeen;
          if (res.fpOffEqual === undefined) res.fpOffEqual = w.fpOffEqual;
          log(cell, phase, `swapped (fields ${w.fields.join(',')}), CDP back in ${pr.restartMs} ms, ${pr.flagsSeen}`);
        }
        let driver: Driver = await driverFor(o.client, row.cdp_url);
        let reconnects = 0;
        try {
          for (const c of o.checks) for (let rep = 1; rep <= o.repeat; rep++) {
            const dir = join(o.out, cell, phase); mkdirSync(dir, { recursive: true });
            const attempts: Attempt[] = [];
            for (let t = 1; t <= 2; t++) {
              const a = await visit(driver, c, join(dir, `${c.id}${o.repeat > 1 ? `-r${rep}` : ''}-t${t}`)).catch((e): Attempt => ({ verdict: 'FAIL', signals: [`error ${msg(e)}`], noVerdict: true, error: msg(e), ms: 0 }));
              attempts.push(a);
              // The CDP connection went away (a control-plane switch, a Chromium restart): connect
              // again and give the check its try back, at most 3 times a phase.
              if (lostConnection(a) && reconnects < 3) {
                reconnects++;
                log(cell, phase, c.id, `lost the CDP connection (${a.error}); reconnecting (${reconnects}/3)`);
                await driver.disconnect().catch(() => {});
                await sleep(3000);
                driver = await driverFor(o.client, row.cdp_url);
                pr.reconnects = reconnects;
                t--; attempts.pop();
                continue;
              }
              if (a.verdict === 'PASS' || (t >= o.tries && !a.noVerdict)) break;
            }
            const pass = attempts.some((a) => a.verdict === 'PASS');
            // --repeat: each visit is a sample of the check's pass rate; the verdict is the majority's.
            let entry = pr.checks.find((x) => x.id === c.id);
            if (!entry) { entry = { id: c.id, label: c.label, attempts: [], verdict: 'FAIL', samples: { pass: 0, n: 0 } }; pr.checks.push(entry); }
            entry.attempts.push(...attempts);
            entry.samples!.n++; if (pass) entry.samples!.pass++;
            entry.verdict = entry.samples!.pass * 2 > entry.samples!.n ? 'PASS' : 'FAIL';
            const last = attempts[attempts.length - 1];
            log(cell, phase, c.id, o.repeat > 1 ? `${pass ? 'PASS' : 'FAIL'} (sample ${rep}/${o.repeat})` : entry.verdict, JSON.stringify(last.metrics ?? {}), last.signals.join('; ').slice(0, 220));
          }
        } finally { await driver.disconnect(); }
      } catch (e) { pr.error = msg(e); log(cell, phase, 'ERROR', pr.error); }
    }
  } catch (e) { res.error = msg(e); log(cell, 'ERROR', res.error); }
  finally {
    if (o.existing) { res.deleted = false; log(cell, 'kept', row.id, '(--browser-id: not ours to delete)'); }
    else { res.deleted = await api.deleteBrowser(row.id); log(cell, 'deleted', row.id, res.deleted); }
  }
  return res;
}

/** A sandbox exec: the API's POST /v1/sandboxes/:id/exec. */
export const sandboxExec = (api: Api, sandboxId: string): Exec => async (sh, timeoutMs = 60_000) => {
  const x = await api.req('POST', `/v1/sandboxes/${sandboxId}/exec`, { cmd: ['sh', '-c', sh], timeout_ms: timeoutMs }, { timeoutMs: timeoutMs + 30_000 });
  const b: any = x.body ?? {}; const rr = b.result ?? {};
  return { status: x.status, exit: rr.exit_code, stdout: String(rr.stdout ?? ''), stderr: String(rr.stderr ?? '').slice(0, 1500) };
};
export type Exec = (sh: string, timeoutMs?: number) => Promise<{ status: number; exit?: number; stdout: string; stderr: string }>;
export type Draw = (seed: string, platform: string, tz: string, version: string, wave: number) => any;

/**
 * Put camouflage wave <wave> of this checkout in place in a running browser: its stealth.cjs,
 * cdp-proxy.js and chromium-camo<wave>.flags (guest-files.ts), PT_BROWSER_CAMO and the wave's
 * fields of the fingerprint draw in the proxy's env (a shim that sets them and loads the branch's
 * proxy), then the proxy and Chromium restarted by the supervisor. The create's draw keeps every
 * field the wave does not change (timezone, headful screen, ...). Returns once CDP answers again.
 */
export async function applyWave(exec: Exec, cdpUrl: string, o: { guest: Record<string, string>; wave: number; oldFp: any; seed: string; platform: string; draw: Draw }) {
  // The switch list the supervisor picks for the wave (image.ts: waves 3 and 4 start with wave 3's).
  const flags = o.guest[`chromium-camo${o.wave}.flags`] ?? (o.wave === 4 ? o.guest['chromium-camo3.flags'] : undefined);
  if (!flags) throw new Error(`this checkout ships no switch list for wave ${o.wave}`);
  const off = o.draw(o.seed, o.platform, o.oldFp.timezone, o.oldFp.uaMetadata.fullVersion, 0);
  const on = o.draw(o.seed, o.platform, o.oldFp.timezone, o.oldFp.uaMetadata.fullVersion, o.wave);
  const fields = waveFields(off, on);
  const fpOffEqual = JSON.stringify({ ...off, screen: 0, window: 0, workArea: 0 }) === JSON.stringify({ ...o.oldFp, screen: 0, window: 0, workArea: 0 });
  const fp = { ...o.oldFp, ...Object.fromEntries(fields.map((k) => [k, on[k]])) };
  const shim = `process.env.PT_BROWSER_CAMO=${JSON.stringify(String(o.wave))};process.env.PT_BROWSER_FP=${JSON.stringify(b64(JSON.stringify(fp)))};require('/run/pt-browser/cdp-proxy.branch.js');`;
  const sh = ['set -e', 'R=/run/pt-browser', '[ -f $R/chromium.flags.asbuilt ] || cp $R/chromium.flags $R/chromium.flags.asbuilt',
    `echo ${b64(o.guest['stealth.cjs'])} | base64 -d > $R/stealth.cjs`, `echo ${b64(o.guest['cdp-proxy.js'])} | base64 -d > $R/cdp-proxy.branch.js`,
    `echo ${b64(flags)} | base64 -d > $R/chromium.flags`, `echo ${b64(shim)} | base64 -d > $R/cdp-proxy.js`,
    'chmod 644 $R/stealth.cjs $R/chromium.flags $R/cdp-proxy.js $R/cdp-proxy.branch.js',
    "pkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js' || true",
    'for p in $(pgrep -x chromium); do grep -q -- "--type=" /proc/$p/cmdline 2>/dev/null || kill $p 2>/dev/null || true; done'].join('\n');
  const t1 = Date.now();
  const e = await exec(sh);
  if (e.status !== 200 && e.status !== 201) throw new Error(`swap exec ${e.status} ${e.stderr.slice(0, 200)}`);
  const restartMs = await waitCdp(cdpUrl, t1);
  const seen = await exec('sleep 2; for p in $(pgrep -x chromium); do grep -q -- "--type=" /proc/$p/cmdline 2>/dev/null || tr "\\0" " " < /proc/$p/cmdline | grep -c -E "disable-popup-blocking|no-user-gesture|WebMCPTesting" ; done; pgrep -u kernel -f "^node /run/pt-browser/cdp-proxy.js" >/dev/null && echo proxy-up');
  return { fields, fpOffEqual, restartMs, flagsSeen: seen.stdout.trim().replace(/\s+/g, ' ') };
}

/** The fingerprint a browser's CDP proxy runs with (its PT_BROWSER_FP), or null. */
export async function proxyFingerprint(exec: Exec): Promise<any> {
  const facts = await exec(`p=$(pgrep -u kernel -f '^node /run/pt-browser/cdp-proxy.js' | head -1); tr '\\0' '\\n' < /proc/$p/environ | grep '^PT_BROWSER_FP=' | cut -d= -f2-`);
  const fpB64 = facts.stdout.trim().split('\n')[0];
  return fpB64 ? JSON.parse(Buffer.from(fpB64, 'base64').toString('utf8')) : null;
}

/** This checkout's guest files and its fingerprint draw, from guest-files.ts (bun). */
export function checkoutGuest(out: string): { guest: any; draw: Draw } {
  const gf = join(out, 'guest-files.json');
  const r = spawnSync('bun', [join(HERE, 'guest-files.ts'), 'files', gf], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`guest-files.ts: ${r.stderr}`);
  const draw: Draw = (seed, platform, tz, version, wave) => {
    const d = spawnSync('bun', [join(HERE, 'guest-files.ts'), 'draw', seed, platform, tz, version, String(wave)], { encoding: 'utf8' });
    if (d.status !== 0) throw new Error(`draw: ${d.stderr.slice(0, 200)}`);
    return JSON.parse(d.stdout);
  };
  return { guest: JSON.parse(readFileSync(gf, 'utf8')), draw };
}

/** After a restart: until a CDP client connects again (the proxy and Chromium are back). */
async function waitCdp(url: string, t0: number): Promise<number> {
  const { chromium } = await import('playwright-core');
  for (let i = 0; i < 120; i++) {
    const b = await chromium.connectOverCDP(url, { timeout: 10_000 }).catch(() => null);
    if (b) { await b.close().catch(() => {}); return Date.now() - t0; }
    await sleep(500);
  }
  throw new Error('CDP did not come back after the swap');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
