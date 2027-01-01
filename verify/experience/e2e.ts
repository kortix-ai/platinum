#!/usr/bin/env bun
// The PTXP live end-to-end suite (docs/internal/ptxp.md R1–R19).
//
// Drives the ptxp BINARY as a black box with HOME set to a generated fixture
// computer (fixtures/home.ts: fake credentials for every kind, stub CLIs, a
// repository with every kind of local state), against the live platform, and
// asserts through the Platinum API with the operator's own login.
//
//   bun verify/experience/e2e.ts [--only R2,R9] [--keep] [--dry-run] [--skip-bench]
//   (R30, /mac: --only R30 onboards, links, then checks the computer's files on the box)
//                                [--id <id>] [--repo-url <git url>] [--out reports/experience]
//   PTXP_BIN=ptxp/target/release/ptxp (default)   PTXP_LINUX_BIN_DIR=ptxp/dist (default when present)
//
// Resources: volume home-e2e-<id> (+ home-e2e-<id>-machine), boxes e2e-<id>*,
// API keys e2e-<id>*; all deleted at the end unless --keep. Every check is a
// row {req, check, ok, detail, ms}; reports/experience/e2e-<stamp>.{json,md};
// the last line is "E2E passed=X failed=Y".
//
// Secrets: the operator's token is read in-process from ~/.config/platinum and
// only used here; the binary gets a short-lived key minted for this run as
// PLATINUM_API_KEY in its environment (R17 logs in with another one on stdin,
// since logout revokes the key it holds). Nothing secret is printed, and every
// line written to the report is scrubbed.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type HomeFixture, buildHeavyHome, buildHome, buildLoginHome, claudeKey, fixtureRoot } from './fixtures/home';

const REPO = resolve(import.meta.dir, '../..');
const { values: a } = parseArgs({
  options: {
    only: { type: 'string' }, keep: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, 'skip-bench': { type: 'boolean' },
    id: { type: 'string' }, 'repo-url': { type: 'string' }, out: { type: 'string', default: 'reports/experience' },
    profile: { type: 'string' },
  },
});
const ID = (a.id ?? `${Date.now().toString(36).slice(-4)}${randomBytes(2).toString('hex')}`).toLowerCase().replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '');
const HOMEVOL = `home-e2e-${ID}`;
const MACHINEVOL = `home-e2e-${ID}-machine`;
const METRICSVOL = `home-e2e-${ID}-metrics`;
const BOX = `e2e-${ID}`;
const BIN = resolve(REPO, process.env.PTXP_BIN ?? 'ptxp/target/release/ptxp');
const LINUX_DIR = process.env.PTXP_LINUX_BIN_DIR ?? (existsSync(join(REPO, 'ptxp/dist')) ? join(REPO, 'ptxp/dist') : undefined);
const ONLY = a.only ? new Set(a.only.split(',').map((s) => s.trim().toUpperCase())) : null;
const want = (req: string) => req === 'R0' || !ONLY || ONLY.has(req);
const DRY = !!a['dry-run'];
const T0 = Date.now();
const mac = process.platform === 'darwin';

// ── rows ─────────────────────────────────────────────────────────────────────

interface Row { req: string; check: string; ok: boolean; detail: string; ms: number; skipped?: boolean }
const rows: Row[] = [];
const SECRETS: string[] = [];
/** Share-link tokens: scrubbed from reports, but printing them is `ptxp share`'s job (the link is its answer), so the leak scan skips them. */
const PRINTED: string[] = [];
let FIX: HomeFixture | null = null;
const realHome = homedir();

/** Tokens, fake markers and local paths out of anything that reaches a report or the terminal. */
function scrub(s: string): string {
  let o = String(s);
  for (const t of SECRETS) if (t) o = o.split(t).join('[secret]');
  if (FIX) o = o.split(FIX.root).join('<fixture>').split(FIX.marker).join('<marker>');
  return o.split(realHome).join('~');
}
const log = (s: string) => process.stderr.write(`\x1b[2m${new Date().toISOString().slice(11, 19)}\x1b[0m ${scrub(s)}\n`);

function emit(req: string, check: string, ok: boolean, detail: unknown = '', ms = 0, skipped = false): boolean {
  if (!want(req)) return ok;
  const d = scrub(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600);
  rows.push({ req, check, ok, detail: d, ms: Math.round(ms), ...(skipped ? { skipped } : {}) });
  process.stderr.write(`${skipped ? '\x1b[2m–' : ok ? '\x1b[32m✓' : '\x1b[31m✗'}\x1b[0m ${req} ${check}${ms ? ` \x1b[2m${fmtMs(ms)}\x1b[0m` : ''}${d ? ` \x1b[2m${d.slice(0, 160)}\x1b[0m` : ''}\n`);
  return ok;
}
const skip = (req: string, check: string, why: string) => emit(req, check, true, `skipped: ${why}`, 0, true);
/** Runs one check; a throw is a failed row, never an aborted suite. */
async function check(req: string, name: string, fn: () => Promise<{ ok: boolean; detail?: unknown; ms?: number } | boolean>): Promise<boolean> {
  if (!want(req)) return true;
  const s = performance.now();
  try {
    const r = await fn();
    const v = typeof r === 'boolean' ? { ok: r } : r;
    return emit(req, name, v.ok, v.detail ?? '', v.ms ?? performance.now() - s);
  } catch (e: any) {
    return emit(req, name, false, `threw: ${e?.message ?? e}`, performance.now() - s);
  }
}
const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
const pct = (xs: number[], p: number) => { const s = [...xs].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

/** Budget rows (R15), filled as the phases run. */
const budgets: Array<{ step: string; value: number | null; limit: string; ok: boolean | null; detail: string }> = [];
function budget(step: string, value: number | null, limit: string, ok: boolean | null, detail = '') {
  budgets.push({ step, value, limit, ok, detail });
}

// ── the operator's login (in-process only) ───────────────────────────────────

function operatorLogin(): { token: string; apiUrl: string } | null {
  const dir = process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, 'platinum') : join(realHome, '.config', 'platinum');
  let cfg = '';
  try { cfg = readFileSync(join(dir, 'config.toml'), 'utf8'); } catch { /* defaults */ }
  const profile = a.profile ?? process.env.PLATINUM_PROFILE ?? /^default_profile\s*=\s*"([^"]+)"/m.exec(cfg)?.[1] ?? 'default';
  const section = cfg.split(/^\[/m).find((s) => s.startsWith(`profile.${profile}]`)) ?? '';
  const apiUrl = (process.env.PLATINUM_API_URL ?? /^api_url\s*=\s*"([^"]+)"/m.exec(section)?.[1] ?? 'https://api.platinum.dev').replace(/\/+$/, '');
  let token = process.env.PLATINUM_API_KEY ?? '';
  if (!token) {
    try {
      for (const line of readFileSync(join(dir, 'credentials'), 'utf8').split('\n')) {
        const m = /^([\w.-]+)\s*=\s*(.+)$/.exec(line.trim());
        if (m && m[1] === profile) token = m[2].trim();
      }
    } catch { /* not signed in */ }
  }
  return token ? { token, apiUrl } : null;
}
const OP = DRY ? null : operatorLogin();
if (OP) SECRETS.push(OP.token);
let API = OP?.apiUrl ?? 'https://api.platinum.dev';
/** The key the binary runs with (minted for this run; the operator's only as a fallback). */
let BIN_TOKEN = '';
const mintedKeys: string[] = [];

// ── the Platinum API ─────────────────────────────────────────────────────────

class ApiErr extends Error { constructor(public status: number, msg: string, public code?: string) { super(msg); } }

async function api(method: string, path: string, o: { body?: unknown; query?: Record<string, unknown>; token?: string; raw?: boolean; tries?: number } = {}): Promise<any> {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const tries = o.tries ?? (method === 'GET' || method === 'DELETE' ? 4 : 1);
  for (let i = 0; ; i++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${o.token ?? OP!.token}`, accept: 'application/json', 'user-agent': 'ptxp-e2e', ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
      });
    } catch (e: any) {
      if (i + 1 < tries) { await sleep(1000 * (i + 1)); continue; }
      throw new ApiErr(0, `network: ${e?.message ?? e}`);
    }
    if ((res.status === 429 || res.status >= 502) && i + 1 < tries) { await sleep(Number(res.headers.get('retry-after') ?? 0) * 1000 || 1500 * (i + 1)); continue; }
    if (o.raw) return res;
    const text = await res.text();
    let body: any = text;
    try { body = text ? JSON.parse(text) : null; } catch { /* text */ }
    if (!res.ok) throw new ApiErr(res.status, `${method} ${path} → ${res.status} ${body?.code ?? ''} ${String(body?.error ?? body?.message ?? text).slice(0, 200)}`, body?.code);
    return body;
  }
}
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.data ?? r?.sandboxes ?? r?.volumes ?? r?.mounts ?? r?.items ?? []);

interface Sbx { id: string; name: string; state: string; cpu: number; ram_mb: number; metadata: Record<string, string>; api_url?: string; created_at?: string }
async function sandboxes(): Promise<Sbx[]> {
  const out: Sbx[] = [];
  let cursor: string | undefined;
  for (let p = 0; p < 20; p++) {
    const r = await api('GET', '/v1/sandboxes', { query: { limit: 200, cursor } });
    out.push(...rowsOf(r));
    cursor = Array.isArray(r) ? undefined : r?.next_cursor ?? r?.nextCursor;
    if (!cursor) break;
  }
  // The API answers camelCase (ramMb, apiUrl); the checks read snake_case.
  return out.filter((s) => s.state !== 'deleted').map((s: any) => ({ ...s, ram_mb: s.ram_mb ?? s.ramMb, api_url: s.api_url ?? s.apiUrl }));
}
/** Ours: on this run's home volume, or named after this run. Never anything else. */
const ours = (s: Sbx) => s.metadata?.['pt.home'] === HOMEVOL || String(s.name ?? '').startsWith(`box-${BOX}`) || String(s.name ?? '').startsWith(BOX);
async function box(name: string): Promise<Sbx | null> {
  const all = (await sandboxes()).filter(ours);
  return all.find((s) => s.metadata?.['pt.box'] === name) ?? all.find((s) => s.name === `box-${name}`) ?? null;
}
async function mustBox(name: string): Promise<Sbx> {
  const b = await box(name);
  if (!b) throw new Error(`no box ${name} on ${HOMEVOL}`);
  return b;
}
async function waitState(id: string, state: string, ms = 240_000): Promise<Sbx> {
  const t = Date.now();
  for (;;) {
    const s: Sbx = await api('GET', `/v1/sandboxes/${id}`);
    if (s.state === state) return s;
    if (Date.now() - t > ms) throw new Error(`sandbox still ${s.state} after ${ms / 1000}s`);
    await sleep(1000);
  }
}

interface Exec { code: number; stdout: string; stderr: string }
/** A short script as root on a box (≤ 80 s). */
async function sh(id: string, script: string, timeoutMs = 60_000): Promise<Exec> {
  const raw = await api('POST', `/v1/sandboxes/${id}/exec`, { body: { cmd: ['sh', '-c', script], timeout_ms: timeoutMs }, tries: 2 });
  const r = raw?.result ?? raw ?? {};
  return { code: typeof r.exit_code === 'number' ? r.exit_code : r.ok === false ? 1 : 0, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
}
/** As dev, in a login shell (PATH from /etc/profile.d, like a terminal). */
const dev = (script: string) => `su - dev -s /bin/bash -c ${q(script)}`;
/** A long script as root: detached on the box, polled until it exits. */
async function shLong(id: string, script: string, timeoutMs = 15 * 60_000): Promise<Exec> {
  const n = `/tmp/e2e-${ID}-${randomBytes(3).toString('hex')}`;
  const b64 = Buffer.from(script).toString('base64');
  // A managed process: a job backgrounded inside an exec dies when the exec
  // returns (its cgroup is reaped), so the .rc never appears.
  await sh(id, `echo ${b64} | base64 -d > ${n}.sh`);
  await api('POST', `/v1/sandboxes/${id}/processes`, { body: { cmd: ['sh', '-c', `bash ${n}.sh < /dev/null > ${n}.log 2>&1; echo $? > ${n}.rc`], timeout_ms: timeoutMs + 60_000 }, tries: 2 });
  const t = Date.now();
  for (;;) {
    await sleep(2000);
    const r = await sh(id, `cat ${n}.rc 2>/dev/null || echo running; echo ---; tail -c 4000 ${n}.log 2>/dev/null`).catch(() => null);
    if (r) {
      const [rc, ...rest] = r.stdout.split('\n---\n');
      if (rc.trim() !== 'running') return { code: Number(rc.trim()), stdout: rest.join('\n---\n'), stderr: '' };
    }
    if (Date.now() - t > timeoutMs) return { code: 124, stdout: 'timed out', stderr: '' };
  }
}

/** A command as root that keeps running (a managed process: an exec's children are reaped). */
async function spawnOn(id: string, script: string): Promise<void> {
  await api('POST', `/v1/sandboxes/${id}/processes`, { body: { cmd: ['sh', '-c', `${script} < /dev/null > /dev/null 2>&1; sleep 1`], timeout_ms: 60_000 }, tries: 2 });
  await sleep(1500);
}

// ── the binary ───────────────────────────────────────────────────────────────

interface Run { code: number; stdout: string; stderr: string; ms: number; firstMs: number | null; json: any }
const transcript: string[] = [];   // every byte the binary printed, for the leak scan
const ran = new Set<string>();      // commands run (for R16's event expectations)
const live = new Set<ChildProcess>(); // killed on SIGINT, so an onboard in flight cannot outlive cleanup

function childEnv(home: string, o: { token?: string | null; extra?: Record<string, string> } = {}): Record<string, string> {
  // A minimal environment: nothing of the operator's (GH_TOKEN, AWS_*, ZDOTDIR,
  // XDG_*, CLAUDE_CONFIG_DIR, CODEX_HOME …) may steer the binary to the real home.
  const env: Record<string, string> = {
    PATH: `${FIX?.bin ?? join(dirname(home), 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: home, USER: process.env.USER ?? 'e2e', LOGNAME: process.env.USER ?? 'e2e', SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8', TMPDIR: join(dirname(home), 'tmp'), TERM: 'dumb', NO_COLOR: '1', PTXP_NO_ANIM: '1',
    XDG_CONFIG_HOME: join(home, '.config'), XDG_STATE_HOME: join(home, '.local/state'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'),
    PT_HOME_VOLUME: HOMEVOL, PTXP_MACHINE_VOLUME: MACHINEVOL, PTXP_METRICS_VOLUME: METRICSVOL, PT_BOX: BOX, PTXP_NO_KEYCHAIN: '1',
  };
  mkdirSync(env.TMPDIR, { recursive: true });
  if (LINUX_DIR) env.PTXP_LINUX_BIN_DIR = LINUX_DIR;
  if (process.env.PTXP_LINUX_BIN) env.PTXP_LINUX_BIN = process.env.PTXP_LINUX_BIN;
  if (process.env.PTXP_RELEASE_BASE) env.PTXP_RELEASE_BASE = process.env.PTXP_RELEASE_BASE;
  if (FIX) Object.assign(env, { PT_LINK_OPEN_CMD: join(FIX.bin, 'record-open'), PT_LINK_CLIPBOARD_CMD: join(FIX.bin, 'record-clipboard'), PT_LINK_NOTIFY_CMD: join(FIX.bin, 'record-notify'), PTXP_AUTOPILOT_ASK_CMD: join(FIX.bin, 'record-ask') });
  const token = o.token === undefined ? BIN_TOKEN : o.token;
  if (token) { env.PLATINUM_API_KEY = token; env.PLATINUM_API_URL = API; }
  return { ...env, ...(o.extra ?? {}) };
}

async function ptxp(args: string[], o: { home?: string; cwd?: string; stdin?: string; timeoutMs?: number; token?: string | null; extra?: Record<string, string>; unset?: string[] } = {}): Promise<Run> {
  const home = o.home ?? FIX!.home;
  const t = performance.now();
  let firstMs: number | null = null;
  return await new Promise<Run>((done) => {
    const env = childEnv(home, o);
    for (const k of o.unset ?? []) delete env[k];
    const p = spawn(BIN, args, { cwd: o.cwd ?? dirname(home), env, stdio: ['pipe', 'pipe', 'pipe'] });
    live.add(p);
    let out = '', err = '';
    const first = () => { if (firstMs === null) firstMs = performance.now() - t; };
    p.stdout.on('data', (d) => { first(); out += d; });
    p.stderr.on('data', (d) => { first(); err += d; });
    const timer = setTimeout(() => { err += `\n[e2e] timed out after ${o.timeoutMs ?? 120_000} ms`; p.kill('SIGKILL'); }, o.timeoutMs ?? 120_000);
    p.on('error', (e) => { err += String(e); });
    p.on('close', (code) => {
      live.delete(p);
      clearTimeout(timer);
      transcript.push(out, err);
      let json: any = null;
      try { json = JSON.parse(out); } catch { /* not json */ }
      if (code === 0) ran.add(args.filter((x) => !x.startsWith('-'))[0] ?? '');
      done({ code: code ?? -1, stdout: out, stderr: err, ms: performance.now() - t, firstMs, json });
    });
    p.stdin.end(o.stdin ?? '');
  });
}
const tail = (r: Run) => (r.stderr.trim() || r.stdout.trim()).split('\n').slice(-3).join(' | ');

// The CLI shapes of the newer commands (save, restore, bench, metrics) are read
// from --help, so the suite always names the box explicitly instead of letting
// a default pick the operator's own `main`.
const helpCache = new Map<string, string>();
async function help(cmd: string[]): Promise<string> {
  const k = cmd.join(' ');
  if (!helpCache.has(k)) { const r = await ptxp([...cmd, '--help'], { token: null }); helpCache.set(k, r.stdout + r.stderr); }
  return helpCache.get(k)!;
}
async function argsFor(cmd: string[], v: { box?: string; version?: string; n?: number } = {}): Promise<string[]> {
  const h = await help(cmd);
  const usage = /Usage:\s*(.+)/.exec(h)?.[1] ?? '';
  const out: string[] = [];
  for (const m of usage.matchAll(/[<[]([A-Za-z_-]+)(\.\.\.)?[>\]]/g)) {
    const n = m[1].toUpperCase();
    if (n === 'OPTIONS' || n === 'COMMAND') continue;
    if (/NAME|BOX|FROM/.test(n) && v.box) out.push(v.box);
    else if (/VERSION|REF|TAG/.test(n) && v.version) out.push(v.version);
    else if (/^N$|COUNT/.test(n) && v.n !== undefined) out.push(String(v.n));
  }
  if (v.box && !out.includes(v.box)) {
    if (/--box\b/.test(h)) out.push('--box', v.box);
    else if (/--from\b/.test(h)) out.push('--from', v.box);
  }
  if (/--yes\b/.test(h)) out.push('--yes');
  return out;
}

// ── a terminal window (R8) ───────────────────────────────────────────────────

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHMNOc]|\r/g;
class Term {
  p: ChildProcess;
  raw = '';
  t0 = performance.now();
  firstMs: number | null = null;
  exit: Promise<number>;
  constructor(args: string[], rows = 24, cols = 80) {
    const env: Record<string, string> = { ...childEnv(FIX!.home), TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    delete env.NO_COLOR;
    this.p = spawn('python3', ['-I', join(import.meta.dir, 'fixtures/pty.py'), String(rows), String(cols), '--', BIN, ...args], { cwd: FIX!.home, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    this.p.stdout!.on('data', (d) => { if (this.firstMs === null) this.firstMs = performance.now() - this.t0; this.raw += d.toString('latin1'); });
    this.p.stderr!.on('data', (d) => { this.raw += d.toString('latin1'); });
    this.exit = new Promise((r) => this.p.on('close', (c) => { transcript.push(this.raw); r(c ?? -1); }));
  }
  send(s: string) { this.p.stdin!.write(s); }
  ctl(s: string) { (this.p.stdio[3] as any).write(s + '\n'); }
  text(from = 0) { return this.raw.slice(from).replace(ANSI, ''); }
  async waitFor(needle: string | RegExp, ms: number, from = 0): Promise<number | null> {
    const t = performance.now();
    while (performance.now() - t < ms) {
      const s = this.text(from);
      if (typeof needle === 'string' ? s.includes(needle) : needle.test(s)) return performance.now() - t;
      await sleep(2);
    }
    return null;
  }
}

// ── local helpers ────────────────────────────────────────────────────────────

function portFree(port: number): Promise<boolean> {
  // A bind on 127.0.0.1 succeeds beside a wildcard listener on macOS (AirPlay on *:5000): connect too.
  const answers = (host: string) => new Promise<boolean>((r) => { const c = connect(port, host, () => { c.destroy(); r(true); }); c.on('error', () => r(false)); c.setTimeout(300, () => { c.destroy(); r(false); }); });
  return new Promise((r) => { const s = createServer(); s.once('error', () => r(false)); s.listen(port, '127.0.0.1', () => s.close(async () => r(!(await answers('127.0.0.1')) && !(await answers('::1'))))); });
}
async function freePorts(n: number): Promise<number[]> {
  const out: number[] = [];
  // Well-known dev ports (3000–9999) forward at once; others wait out a 1 s debounce.
  while (out.length < n) { const p = 4000 + Math.floor(Math.random() * 5900); if (!out.includes(p) && await portFree(p)) out.push(p); }
  return out;
}
async function httpGet(url: string, ms = 2000): Promise<string | null> {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(ms) }); return r.ok ? await r.text() : null; } catch { return null; }
}
/** Polls until fn is truthy; the time it took, or null. */
async function until(fn: () => Promise<unknown>, ms: number, every = 50): Promise<number | null> {
  const t = performance.now();
  while (performance.now() - t < ms) { if (await fn().catch(() => false)) return performance.now() - t; await sleep(every); }
  return null;
}
/** The box's preview hostname (resolves to its host), for the lanes whose sandbox domain is known. */
function boxHost(b: { id: string }): string | null {
  const sbx: Record<string, string> = { 'api.platinum.dev': 'sbx.platinum.dev', 'api-staging.platinum.dev': 'sbx-staging.platinum.dev' };
  const d = sbx[new URL(API).hostname];
  return d ? `47000-${b.id.toLowerCase()}.${d}` : null;
}
function tcpRtt(host: string): Promise<number> {
  return new Promise((r) => { const t = performance.now(); const s = connect(443, host, () => { r(performance.now() - t); s.destroy(); }); s.on('error', () => r(NaN)); });
}
function localGit(cwd: string, args: string[]): string {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: FIX!.home, GIT_CONFIG_NOSYSTEM: '1', LANG: 'C' } }).stdout.trimEnd();   // not trim(): porcelain's leading space is data
}
const lines = (s: string) => s.split('\n').map((l) => l.trimEnd()).filter(Boolean).sort();

// ── the box-side servers (R9, R18) ───────────────────────────────────────────

// Answers with the Host it received, so a forward that rewrote Host is caught.
const HTTP_PY = `import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(s):
        b = ('host=' + str(s.headers.get('Host'))).encode()
        s.send_response(200); s.send_header('content-length', str(len(b))); s.end_headers(); s.wfile.write(b)
    def log_message(s, *a): pass
http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
`;
// A WebSocket echo (HMR's transport) that also reports the upgrade's Host.
const WS_JS = `const port = Number(process.argv[2]);
Bun.serve({ hostname: '127.0.0.1', port,
  fetch(r, s) { if (s.upgrade(r, { data: { host: r.headers.get('host') } })) return; return new Response('host=' + r.headers.get('host')); },
  websocket: { open(ws) { ws.send('host=' + ws.data.host); }, message(ws, m) { ws.send(m); } } });
`;
async function serve(id: string, kind: 'http' | 'ws', port: number): Promise<number> {
  const file = kind === 'http' ? `/tmp/e2e-http.py` : `/tmp/e2e-ws.js`;
  const body = Buffer.from(kind === 'http' ? HTTP_PY : WS_JS).toString('base64');
  const run = kind === 'http' ? `python3 ${file} ${port}` : `"$(command -v bun || echo ~/.bun/bin/bun)" ${file} ${port}`;
  const r = await sh(id, dev(`echo ${body} | base64 -d > ${file}; nohup ${run} < /dev/null > /tmp/e2e-${kind}-${port}.log 2>&1 & for i in $(seq 1 100); do (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null && exit 0; sleep 0.05; done; tail -3 /tmp/e2e-${kind}-${port}.log; exit 1`));
  if (r.code !== 0) throw new Error(`${kind} server on :${port} did not start: ${(r.stdout + r.stderr).trim().slice(-200)}`);
  return performance.now();
}
function wsEcho(url: string, msg: string, ms = 5000): Promise<{ host: string; echo: string } | null> {
  return new Promise((r) => {
    let host = '';
    const ws = new WebSocket(url);
    const t = setTimeout(() => { try { ws.close(); } catch { /* closed */ } r(null); }, ms);
    ws.onmessage = (e) => {
      const d = String(e.data);
      if (d.startsWith('host=')) { host = d.slice(5); ws.send(msg); return; }
      clearTimeout(t); ws.close(); r({ host, echo: d });
    };
    ws.onerror = () => { clearTimeout(t); r(null); };
  });
}

// ── state shared across phases ───────────────────────────────────────────────

let onboarded = false;
let daemon: ChildProcess | null = null;
let ports: number[] = [];
let saved: string[] = [];          // versions from ptxp save, oldest first
let machineGuard = '';             // why R19 saves are refused, if they are
let preexisting = new Set<string>();
const boxKeyPrefixes: string[] = [];

// ── phases ───────────────────────────────────────────────────────────────────

async function preflight(): Promise<boolean> {
  const v = existsSync(BIN) ? spawnSync(BIN, ['--version'], { encoding: 'utf8', timeout: 5000 }) : null;
  const ready = !!v && v.status === 0 && /\d+\.\d+/.test(v.stdout);
  emit('R0', 'binary runs', ready, ready ? `${v!.stdout.trim()} ${BIN.replace(REPO + '/', '')}` : `${BIN.replace(REPO + '/', '')}: ${existsSync(BIN) ? (v?.stderr ?? '').trim().split('\n')[0] || 'no version' : 'missing'}`);
  if (!ready) return false;
  // Safety, before anything live: the binary must honour the fixture switches,
  // or a run would write fake credentials into the operator's real home volume.
  const bytes = readFileSync(BIN).toString('latin1');
  const has = (s: string) => bytes.includes(s);
  const safeHome = has('PT_HOME_VOLUME');
  emit('R0', 'binary honours PT_HOME_VOLUME (fixture home volume)', safeHome, safeHome ? '' : 'refusing every live check: the run would use the real home volume');
  if (!has('PTXP_MACHINE_VOLUME')) machineGuard = 'the binary does not read PTXP_MACHINE_VOLUME: ptxp save would touch the org\'s real ptxp-machine';
  if (has('/usr/bin/security') && !has('PTXP_NO_KEYCHAIN')) {
    emit('R0', 'keychain isolation', false, 'the binary calls /usr/bin/security directly and has no PTXP_NO_KEYCHAIN: claude is left out of --only so the real Claude login cannot move');
  }
  for (const k of ['PT_LINK_OPEN_CMD', 'PT_LINK_CLIPBOARD_CMD', 'PT_LINK_NOTIFY_CMD']) if (!has(k)) log(`note: the binary has no ${k}; R10 records through PATH stubs only and fails that check`);
  return safeHome;
}

async function setupLive(): Promise<boolean> {
  if (!OP) { emit('R0', 'operator login', false, 'no Platinum login in ~/.config/platinum (pt login) or PLATINUM_API_KEY'); return false; }
  const me = await api('GET', '/v1/auth/me').catch((e) => e);
  if (me instanceof Error) { emit('R0', 'operator login', false, me.message); return false; }
  // A key for the binary only, short-lived, revoked at the end.
  try {
    const k = await api('POST', '/v1/auth/api-keys', { body: { name: `e2e-${ID}`, scopes: ['*'], expires_at: new Date(Date.now() + 4 * 3600_000).toISOString() } });
    BIN_TOKEN = k.token; SECRETS.push(k.token); mintedKeys.push(k.id);
  } catch (e: any) {
    BIN_TOKEN = OP.token;
    log(`could not mint a run key (${e.message}); the binary uses the operator's login`);
  }
  const vols = rowsOf(await api('GET', '/v1/volumes', { query: { limit: 200 } }).catch(() => [])).map((v: any) => v.name);
  preexisting = new Set(vols);
  if (preexisting.has(HOMEVOL)) { emit('R0', 'fresh run id', false, `${HOMEVOL} already exists: pass another --id`); return false; }
  emit('R0', 'operator login', true, `${API} · ${me?.user?.email ? 'user ok' : 'key'} · run ${ID}`);
  return true;
}

async function r1Onboard(): Promise<void> {
  const fx = FIX!;
  const bytes = readFileSync(BIN).toString('latin1');
  const kinds = fx.kinds.filter((k) => !(k === 'claude' && bytes.includes('/usr/bin/security') && !bytes.includes('PTXP_NO_KEYCHAIN')));
  const args = ['onboard', '--yes', '--no-input', '--only', kinds.join(','), '--repos', '~/Projects', '--worktrees', '--history', '30',
    '--box', BOX, '--hook', '--link-files', '~', '--link-write', '--cpu', '2', '--ram', '4g', '-o', 'json'];
  log(`R1 ptxp onboard (box ${BOX}, home ${HOMEVOL})`);
  // Started inside the repo (R26): it moves first and new windows open in its /work path.
  const r = await ptxp(args, { timeoutMs: 30 * 60_000, cwd: fx.repo!.path });
  // 0: moved and verified; 4: moved, verify left items for the user (R29 below says which).
  onboarded = r.code === 0 || r.code === 4;
  // A failed onboarding's whole output (scrubbed) next to the report: the row keeps only its tail.
  if (!onboarded) { try { mkdirSync(resolve(REPO, a.out!), { recursive: true }); writeFileSync(resolve(REPO, a.out!, `onboard-${ID}.log`), scrub(`${r.stdout}\n--- stderr ---\n${r.stderr}`)); } catch { /* best effort */ } }
  emit('R1', 'ptxp onboard --yes (non-interactive, end to end)', onboarded, onboarded ? { exit: r.code, phases: r.json?.phases?.map((p: any) => `${p.name} ${fmtMs(p.ms)}`), node_share: r.json?.node_share } : `exit ${r.code}: ${tail(r)}`, r.ms);
  budget('onboarding total (no questions)', r.ms, 'reported', onboarded, `first output ${fmtMs(r.firstMs ?? NaN)}`);
  if (!onboarded) return;
  ran.add('onboard');
  const res = r.json ?? {};
  const up = (res.phases ?? []).find((p: any) => /home|upload/i.test(p.name));
  if (up) budget('home upload', up.ms, 'link speed', null, JSON.stringify(up.detail ?? {}).slice(0, 160));
  await check('R1', 'onboard JSON names the box, the home and every phase', async () => ({
    ok: res.box_name === BOX && res.home === HOMEVOL && Array.isArray(res.phases) && res.phases.length > 0 && typeof res.total_ms === 'number',
    detail: { box_name: res.box_name, home: res.home, phases: res.phases?.length, total_ms: res.total_ms },
  }));
  emit('R26', 'onboarding started in a repo: new windows open in its /work path', res.first_dir === fx.repo!.dest, { first_dir: res.first_dir ?? null });
  await check('R26', 'the start repo moved first', async () => {
    const moves = (res.phases ?? []).filter((p: any) => /^move repo /.test(p.name)).map((p: any) => p.name.slice(10));
    return { ok: moves[0] === 'hello-world', detail: moves };
  });
  await check('R1', 'the box runs on the fixture home volume (pt.experience=box)', async () => {
    const b = await mustBox(BOX);
    const mounts = rowsOf(await api('GET', `/v1/sandboxes/${b.id}/volumes`));
    const home = mounts.find((m: any) => m.mount_path === '/home/dev');
    return { ok: b.state === 'running' && b.metadata?.['pt.experience'] === 'box' && b.metadata?.['pt.home'] === HOMEVOL && !!home, detail: { state: b.state, cpu: b.cpu, ram_mb: b.ram_mb, home_mount: home ? (home.volume_name ?? home.volume ?? 'yes') : 'missing' } };
  });
  await check('R1', 'shell hook installed in the fixture ~/.zshrc', async () => {
    const rc = readFileSync(join(fx.home, '.zshrc'), 'utf8');
    const st = await ptxp(['hook', 'status'], { token: null });
    // At the top: a window going to the box skips the local init below it.
    return { ok: rc.startsWith('# >>> platinum experience >>>') && rc.includes('# <<< platinum experience <<<') && rc.includes('--cwd "$PWD"'), detail: `hook status: ${tail(st)}` };
  });
  await check('R1', 'link policy recorded (the defaults: files ~, write, exec, copy and paste)', async () => {
    const p = JSON.parse(readFileSync(join(fx.home, '.config/platinum/link.json'), 'utf8'));
    return { ok: JSON.stringify(p.files) === '["~"]' && p.write === true && p.exec === true && p.open !== false && p.clipboard !== false && p.paste === true, detail: p };
  });
  // R29: onboarding converges: its JSON carries the verify report, and the exit says whether it is green.
  await check('R29', 'onboard runs verify --fix and reports it (exit 4 when items are left)', async () => {
    const v = res.verify;
    const ok = !!v && Array.isArray(v.rows) && v.rows.length > 0 && typeof v.ok === 'boolean' && (v.ok ? r.code === 0 : r.code === 4) && Array.isArray(res.user_actions);
    return { ok, detail: v ? { ok: v.ok, rounds: v.rounds, failed: v.rows.filter((x: any) => !x.ok).map((x: any) => `${x.scope}/${x.check}: ${x.detail}`), user_actions: res.user_actions } : 'no verify in the onboard JSON' };
  });
  await check('R1', 'manifest on the home volume records kinds and repos', async () => {
    const m = await api('GET', `/v1/volumes/${HOMEVOL}/files/content`, { query: { path: '/.pt/manifest.json' }, raw: true }).then((x: Response) => x.json());
    const kindsIn = new Set((m.imported ?? []).map((i: any) => i.kind));
    const missing = kinds.filter((k) => !kindsIn.has(k));
    const repo = (m.repos ?? []).find((x: any) => x.name === 'hello-world');
    return { ok: m.version === 1 && !missing.length && !!repo, detail: { missing, repos: (m.repos ?? []).map((x: any) => x.name), default_agent: m.default_agent } };
  });
}

async function r2Kinds(): Promise<void> {
  const fx = FIX!;
  const b = await mustBox(BOX);
  const all = Object.entries(fx.expect).flatMap(([k, ps]) => ps.map((p) => [k, p] as const));
  const st = await sh(b.id, all.map(([, p]) => `stat -c '%U %a %n' ${q('/home/dev/' + p)} 2>/dev/null || echo "missing - /home/dev/${p}"`).join('; '));
  const byPath = new Map(st.stdout.trim().split('\n').map((l) => { const [u, m, ...n] = l.split(' '); return [n.join(' ').replace('/home/dev/', ''), { u, m }] as const; }));
  for (const [kind, paths] of Object.entries(fx.expect)) {
    const bad = paths.filter((p) => byPath.get(p)?.u !== 'dev').map((p) => `${p}: ${byPath.get(p)?.u ?? '?'}`);
    emit('R2', `${kind}: arrives on the box, owned by dev`, !bad.length, bad.join(', '));
  }
  const loose = fx.secretFiles.filter((p) => byPath.has(p) && byPath.get(p)!.m !== '600').map((p) => `${p} ${byPath.get(p)!.m}`);
  emit('R2', 'credentials are 0600', !loose.length, loose.join(', ') || `${fx.secretFiles.length} files`);
  await check('R2', 'credential values arrive byte-for-byte (not the real Keychain)', async () => {
    const files = ['.claude/.credentials.json', '.codex/auth.json', '.aws/credentials', '.npmrc'];
    const r = await sh(b.id, files.map((f) => `sha256sum ${q('/home/dev/' + f)} | cut -c1-64`).join('; '));
    const got = r.stdout.trim().split('\n');
    const bad = files.filter((f, i) => got[i] !== sha(readFileSync(join(fx.home, f))));
    return { ok: !bad.length, detail: bad.length ? `differs: ${bad.join(', ')}` : '' };
  });
  await check('R2', 'gh: hosts.yml carries the gh login, git over https', async () => {
    const r = await sh(b.id, `cat /home/dev/.config/gh/hosts.yml; echo ---; ${dev('gh auth token 2>&1; git config --global --get-all url.https://github.com/.insteadof')}`);
    return { ok: r.stdout.includes(fx.ghToken) && r.stdout.includes(fx.ghLogin) && /git@github\.com:/.test(r.stdout), detail: r.code ? r.stderr.slice(0, 200) : '' };
  });
  await check('R2', 'home path rewritten to /home/dev in text configs', async () => {
    const r = await sh(b.id, fx.rewritten.map((p) => `cat ${q('/home/dev/' + p)}`).join('; echo; '));
    return { ok: !r.stdout.includes(fx.home) && r.stdout.includes('/home/dev/.claude/statusline.sh') && r.stdout.includes('/home/dev/') , detail: r.stdout.includes(fx.home) ? 'the local home path is still there' : '' };
  });
  await check('R2', 'shell: aliases moved, secret exports and machine lines not', async () => {
    const r = await sh(b.id, 'cat /home/dev/.zshrc.local');
    const t = r.stdout;
    const bad = [!t.includes("alias gs='git status'") && 'alias gs missing', t.includes(fx.marker) && 'a secret export moved', /OPENAI_API_KEY|GITHUB_TOKEN/.test(t) && 'a token variable moved', /homebrew|open -a/.test(t) && 'a machine line moved'].filter(Boolean);
    return { ok: !bad.length, detail: bad.join(', ') };
  });
  await check('R2', 'gitconfig: identity and aliases kept, machine lines dropped', async () => {
    const t = (await sh(b.id, 'cat /home/dev/.gitconfig')).stdout;
    // The bare [credential] (osxkeychain) is the machine line; the box's own
    // `gh auth setup-git` adds [credential "https://github.com"], which is R2.
    const bad = [!/name = PTXP E2E/.test(t) && 'user.name lost', !/st = status -sb/.test(t) && 'alias lost',
      /osxkeychain|\/Applications\/|op-ssh-sign|opendiff|code --wait|\[credential\]/i.test(t) && 'a macOS-only line survived', t.includes(fx.home) && 'the local home survived'].filter(Boolean);
    return { ok: !bad.length, detail: bad.join(', ') };
  });
  await check('R2', 'history window, caches and other state stay behind', async () => {
    const r = await sh(b.id, fx.notMoved.map((p) => `[ -e ${q('/home/dev/' + p)} ] && echo ${q(p)}`).join('; ') + '; true');
    const moved = r.stdout.trim().split('\n').filter(Boolean);
    return { ok: !moved.length, detail: moved.join(', ') };
  });
  await check('R2', 'ptxp doctor: every check passes', async () => {
    // The login CLIs onboarding installs in the background: done first.
    await until(async () => !(await sh(b.id, 'test -e /tmp/ptxp-clis.running && echo busy')).stdout.includes('busy'), 300_000, 2000);
    const r = await ptxp(['doctor', BOX, '-o', 'json'], { timeoutMs: 180_000 });
    const checks: any[] = Array.isArray(r.json) ? r.json : r.json?.checks ?? [];
    // The fixture's credentials are fake: the checks that ask the provider
    // (gh auth status, aws sts, codex login status) are rejected by it, which
    // proves the login moved and was used: they must fail with the provider's
    // own answer, never "not installed". Only those may fail; the exit code then is 1.
    // R2 runs before any link: "Your computer" and "Ports" say so (R9 proves them).
    const rejected = new Set(['Claude Code', 'GitHub', 'AWS', 'Codex', 'npm', 'Google Cloud', 'Supabase', ...(daemon ? [] : ['Your computer', 'Ports'])]);
    const missing = checks.filter((c) => !c.ok && /not installed|no answer/.test(String(c.detail)));
    if (missing.length) return { ok: false, detail: missing.map((c) => `${c.check}: ${c.detail}`).join('; ') };
    const bad = checks.filter((c) => !c.ok && !rejected.has(c.check)).map((c) => `${c.check}: ${c.detail}`);
    const expected = checks.length > 0 && checks.every((c) => c.ok || rejected.has(c.check));
    return { ok: (r.code === 0 || (r.code === 1 && expected)) && checks.length > 0 && !bad.length, detail: bad.length ? bad.join('; ') : `${checks.length} checks · exit ${r.code} ${r.code ? tail(r) : ''}` };
  });
}

async function r3Repos(): Promise<void> {
  const fx = FIX!, repo = fx.repo!;
  const b = await mustBox(BOX);
  for (const [label, local, dest] of [['repo', repo.path, repo.dest], ['worktree', repo.wt, repo.wtDest]] as const) {
    await check('R3', `${label}: same HEAD, branch and git status on the box`, async () => {
      const head = localGit(local, ['rev-parse', 'HEAD']);
      const br = localGit(local, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const status = lines(localGit(local, ['status', '--porcelain']));
      const r = await sh(b.id, dev(`cd ${q(dest)} && git rev-parse HEAD && git rev-parse --abbrev-ref HEAD && echo --- && git status --porcelain`));
      const [top, rest = ''] = r.stdout.split('---\n');
      const [bh, bb] = top.trim().split('\n');
      const bs = lines(rest);
      const ok = r.code === 0 && bh === head && bb === br && JSON.stringify(bs) === JSON.stringify(status);
      return { ok, detail: ok ? `${head.slice(0, 8)} ${br} · ${status.length} changes` : { local: { head: head.slice(0, 8), br, status }, box: { head: bh?.slice(0, 8), br: bb, status: bs, err: r.stderr.slice(0, 120) } } };
    });
  }
  await check('R3', 'ignored .env.local and untracked files came along; node_modules did not', async () => {
    const r = await sh(b.id, `cd ${q(repo.dest)} && sha256sum .env.local notes.md | cut -c1-64; [ -e node_modules ] && echo HEAVY; true`);
    const want = [sha(readFileSync(join(repo.path, '.env.local'))), sha(readFileSync(join(repo.path, 'notes.md')))];
    const got = r.stdout.trim().split('\n');
    return { ok: got[0] === want[0] && got[1] === want[1] && !r.stdout.includes('HEAVY'), detail: r.stdout.includes('HEAVY') ? 'node_modules moved' : '' };
  });
  await check('R3', 'the worktree is a worktree of the moved repo', async () => {
    const r = await sh(b.id, dev(`git -C ${q(repo.dest)} worktree list --porcelain`));
    return { ok: r.stdout.includes(`worktree ${repo.wtDest}`) && r.stdout.includes(`branch refs/heads/${repo.wtBranch}`), detail: r.stdout.split('\n').filter((l) => l.startsWith('worktree')).join(', ') };
  });
  await check('R3', 'agent memory re-keyed to the box path', async () => {
    const r = await sh(b.id, `ls /home/dev/.claude/projects/${claudeKey(repo.dest)}/memory/MEMORY.md && python3 -c ${q(`import json; d=json.load(open('/home/dev/.claude.json')); print('/work' in ''.join(d.get('projects',{}).keys()) and ${JSON.stringify(repo.dest)} in d['projects'])`)}`);
    return { ok: r.code === 0 && r.stdout.trim().endsWith('True'), detail: (r.stdout + r.stderr).trim().split('\n').slice(-1)[0] };
  });
}

async function r7Tools(): Promise<void> {
  const b = await mustBox(BOX);
  const tools = ['claude', 'codex', 'opencode', 'pi', 'gh', 'aws', 'node', 'bun', 'python3', 'uv', 'git', 'tmux', 'zsh', 'ptxp'];
  const r = await sh(b.id, dev(tools.map((t) => `printf '%s ' ${t}; command -v ${t} >/dev/null && ${t} --version 2>&1 | head -1 || echo MISSING`).join('; ')), 120_000);
  const got = new Map(r.stdout.trim().split('\n').map((l) => { const [t, ...v] = l.split(' '); return [t, v.join(' ')] as const; }));
  for (const t of tools) {
    const v = got.get(t) ?? 'MISSING';
    emit('R7', `${t} on PATH`, !/MISSING|not found/.test(v), v.slice(0, 80));
  }
}

async function r19FirstSave(): Promise<void> {
  if (machineGuard) { emit('R19', 'ptxp save (first: the reference machine)', false, `blocked: ${machineGuard}`); return; }
  const r = await ptxp(['save', ...(await argsFor(['save'], { box: BOX })), '-o', 'json'], { timeoutMs: 10 * 60_000 });
  const v = r.json?.version ?? r.json?.tag ?? /\bv\d+\b/.exec(r.stdout + r.stderr)?.[0];
  if (r.code === 0 && v) saved.push(String(v));
  emit('R19', 'ptxp save (first: the reference machine)', r.code === 0, r.code ? `exit ${r.code}: ${tail(r)}` : r.json ?? r.stdout.trim().slice(0, 200), r.ms);
  if (r.code !== 0) return;
  await check('R19', 'the reference is a fixture volume (never the org ptxp-machine)', async () => {
    const mine = await api('GET', `/v1/volumes/${MACHINEVOL}`).catch(() => null);
    const real = !preexisting.has('ptxp-machine') && await api('GET', '/v1/volumes/ptxp-machine').catch(() => null);
    return { ok: !!mine && !real, detail: real ? 'the run created ptxp-machine: cleanup deletes it' : '' };
  });
  await check('R19', 'the box still has /work and the home after the save', async () => {
    const b = await mustBox(BOX);
    const r2 = await sh(b.id, `test -d ${q(FIX!.repo!.dest + '/.git')} && test -f /home/dev/.gitconfig && echo ok`);
    return { ok: r2.stdout.includes('ok') && b.state === 'running', detail: `state ${b.state}` };
  });
}

async function r6Packages(): Promise<void> {
  let b = await mustBox(BOX);
  const inst = await check('R6', 'apt-get install figlet on the box', async () => {
    const r = await shLong(b.id, 'set -e; export DEBIAN_FRONTEND=noninteractive; apt-get update -qq; apt-get install -y -qq --no-install-recommends figlet; command -v figlet', 10 * 60_000);
    return { ok: r.code === 0, detail: r.code ? r.stdout.slice(-200) : '' };
  });
  if (!inst) return;
  const stop = await ptxp(['stop', BOX], { timeoutMs: 5 * 60_000 });
  emit('R6', 'ptxp stop', stop.code === 0, stop.code ? tail(stop) : '', stop.ms);
  const up = await ptxp(['up', BOX], { timeoutMs: 5 * 60_000 });
  emit('R6', 'ptxp up (start the stopped box)', up.code === 0, up.code ? tail(up) : '', up.ms);
  budget('start a stopped box', up.ms, 'platform floor', up.code === 0, `stop ${fmtMs(stop.ms)}`);
  if (up.code === 0) ran.add('start');
  b = await mustBox(BOX);
  await check('R6', 'figlet survived stop/start', async () => {
    const r = await sh(b.id, dev('figlet -v >/dev/null && command -v figlet'));
    return { ok: r.code === 0, detail: r.stdout.trim() };
  });
}

async function r19SecondSave(): Promise<void> {
  if (machineGuard || !saved.length) return;
  const r = await ptxp(['save', ...(await argsFor(['save'], { box: BOX })), '-o', 'json'], { timeoutMs: 10 * 60_000 });
  const v = r.json?.version ?? r.json?.tag ?? /\bv\d+\b/.exec(r.stdout + r.stderr)?.[0];
  if (r.code === 0 && v) saved.push(String(v));
  emit('R19', 'ptxp save (after installing figlet)', r.code === 0 && saved.length === 2 && saved[0] !== saved[1], r.code ? tail(r) : { versions: saved }, r.ms);
  await check('R19', 'ptxp save --list shows both versions', async () => {
    const l = await ptxp(['save', '--list', ...(await argsFor(['save'], { box: BOX })).filter((x) => x !== '--yes'), '-o', 'json']);
    const text = l.stdout;
    return { ok: l.code === 0 && saved.every((s) => text.includes(s)), detail: l.code ? tail(l) : text.slice(0, 200) };
  });
}

async function r8Attach(): Promise<void> {
  const b = await mustBox(BOX);
  const tab = `e2e${ID}a`;
  // The region's RTT: the box's own host (its previews are DNS-only, Caddy on
  // the host), not the API, which sits behind an anycast edge a few ms away.
  const host = boxHost(b) ?? new URL(b.api_url || API).hostname;
  const rtts: number[] = [];
  for (let i = 0; i < 7; i++) { const x = await tcpRtt(host); if (!Number.isNaN(x)) rtts.push(x); }
  const rtt = pct(rtts, 0.5);

  const t = new Term(['attach', BOX, '--tab', tab]);
  // Typed the instant the window opens: must reach the shell, not be eaten by setup.
  t.send('echo READY-$((40+2))\r');
  let promptMs = await t.waitFor('READY-42', 20_000);
  const early = promptMs !== null;
  if (!early) { t.send('echo READY-$((40+2))\r'); promptMs = await t.waitFor('READY-42', 20_000); }
  emit('R8', 'attach: the shell answers (prompt)', promptMs !== null, `first byte ${fmtMs(t.firstMs ?? NaN)}`, promptMs ?? 0);
  emit('R8', 'keystrokes typed at open reach the shell', early, early ? '' : 'the first line was lost');
  budget('new terminal window → prompt (running box)', promptMs, '< 1 s', promptMs !== null && promptMs < 1000, `first byte ${fmtMs(t.firstMs ?? NaN)}`);
  if (promptMs === null) { t.ctl('kill'); await t.exit; emit('R8', 'attach output', false, t.text().slice(-300)); return; }
  ran.add('attach');
  emit('R8', 'no alternate screen (native scrollback)', !/\x1b\[\?(1049|1047|47)h/.test(t.raw), '');

  // Native scrollback: a burst arrives whole, every line in order (tmux dropped
  // frames: seq 1 3000 left ~300 lines locally).
  const sb0 = t.raw.length;
  t.send('seq 1 5000; echo SEQ-$((1+1))-DONE\r');
  const seqMs = await t.waitFor('SEQ-2-DONE', 30_000, sb0);
  const got = t.text(sb0).split('\n').map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number);
  const contiguous = got.length === 5000 && got.every((n, i) => n === i + 1);
  emit('R8', 'seq 1 5000 lands as 5000 contiguous lines (native scrollback)', seqMs !== null && contiguous, `${got.length} lines${contiguous ? '' : `, first gap after ${got.findIndex((n, i) => n !== i + 1)}`}`, seqMs ?? 0);

  // Live resize: the PTY grows; the session follows (SIGWINCH), no injected bytes.
  const s0 = t.raw.length;
  const tr = performance.now();
  t.ctl('resize 30 100');
  // Asked again until the debounced resize (an exec) has landed.
  const stty = await until(async () => { const from = t.raw.length; t.send('stty size\r'); return (await t.waitFor('30 100', 400, from)) !== null; }, 8000, 0);
  emit('R8', 'live resize reaches the session PTY', stty !== null, stty === null ? `unchanged: ${t.text(s0).slice(-80)}` : '', stty === null ? 0 : performance.now() - tr);

  // Keystroke echo: one frame per keystroke, timed to its echo.
  const echo: number[] = [];
  for (let i = 0; i < 60; i++) {
    const from = t.raw.length;
    const mark = `w${i}v`;
    const s = performance.now();
    t.send(mark);
    const got = await t.waitFor(mark, 3000, from);
    if (got !== null) echo.push(performance.now() - s);
    if (i % 8 === 7) { t.send('\x15'); await sleep(60); }
  }
  t.send('\x15');
  const p50 = pct(echo, 0.5), p90 = pct(echo, 0.9);
  emit('R8', 'keystroke echo p50/p90', echo.length >= 55, { p50: Math.round(p50), p90: Math.round(p90), p99: Math.round(pct(echo, 0.99)), n: echo.length, rtt: Math.round(rtt) }, p50);
  budget('keystroke echo', p50, 'RTT + ≤ 10 ms', p50 <= rtt + 10, `RTT ${Math.round(rtt)} ms (TCP connect to the box's host) · p90 ${Math.round(p90)} ms`);

  // A dropped client (no SIGHUP, no cleanup): the session must still be there to rejoin.
  t.send(`export E2E_TAB=keep-${ID}\r`);
  await t.waitFor(`keep-${ID}`, 3000);
  await sleep(300);
  t.ctl('kill');
  await t.exit;
  const alive = await sh(b.id, `runuser -u dev -- /usr/local/bin/ptxp hold --has tab-${tab}`);
  emit('R8', 'a dropped connection leaves the session running', alive.stdout.includes('yes'), '');
  const t2 = new Term(['attach', BOX, '--tab', tab], 30, 100);
  t2.send('echo TAB=$E2E_TAB\r');
  const back = await t2.waitFor(`TAB=keep-${ID}`, 20_000);
  emit('R8', 'reconnect lands in the same session', back !== null, back === null ? t2.text().slice(-200) : '', back ?? 0);
  // The window closes (SIGHUP): the session ends with it (no --keep).
  t2.ctl('hup');
  await Promise.race([t2.exit, sleep(10_000)]);
  const gone = await until(async () => (await sh(b.id, `runuser -u dev -- /usr/local/bin/ptxp hold --has tab-${tab}`)).stdout.includes('no'), 10_000, 500);
  emit('R8', 'closing the window ends its session', gone !== null, '');

  // A new window opens where the last one was (the hook passes $PWD): ~/x/y → /work/x/y.
  const here = join(FIX!.home, 'Projects');
  const t3 = new Term(['attach', BOX, '--cwd', here]);
  t3.send('echo AT=$PWD\r');
  const at = await t3.waitFor('AT=/work/Projects', 20_000);
  emit('R26', 'a window opens in the box path of the directory it was opened in', at !== null, at === null ? t3.text().slice(-200) : '', at ?? 0);
  t3.ctl('hup');
  await Promise.race([t3.exit, sleep(10_000)]);
}

async function startDaemon(): Promise<boolean> {
  const fx = FIX!;
  const logf = openSync(join(fx.logs, 'link-daemon.log'), 'a');
  daemon = spawn(BIN, ['link', BOX, '--daemon'], { cwd: fx.root, env: childEnv(fx.home), stdio: ['ignore', logf, logf] });
  closeSync(logf);
  daemon.on('exit', (c) => log(`link daemon exited ${c}`));
  ran.add('link');
  return true;
}
// The daemon that runs: onboarding's (its log in the fixture's config), else the one started here.
const daemonLog = (n = 3) => {
  for (const f of [join(FIX!.home, `.config/platinum/link-${BOX}.log`), join(FIX!.logs, 'link-daemon.log')]) {
    try { const t = readFileSync(f, 'utf8').trim(); if (t) return t.split('\n').slice(-n).join(' | '); } catch {}
  }
  return '';
};

async function r9Ports(): Promise<void> {
  const b = await mustBox(BOX);
  ports = await freePorts(4);
  const [P1, P2, P3] = ports;
  const tDaemon = performance.now();
  await startDaemon();
  await serve(b.id, 'http', P1);
  await serve(b.id, 'ws', P2);
  const first = await until(async () => (await httpGet(`http://127.0.0.1:${P1}/`, 1000)) !== null, 60_000, 100);
  emit('R9', 'link up: the first box port is on localhost', first !== null, first === null ? `daemon: ${daemonLog()}` : `link ready ${fmtMs(performance.now() - tDaemon)}`, first ?? 0);
  if (first === null) return;
  await check('R9', `curl localhost:${P1} reaches the box with Host: localhost:${P1}`, async () => {
    const r = spawnSync('curl', ['-s', '-m', '5', `http://localhost:${P1}/`], { encoding: 'utf8' });
    return { ok: r.stdout === `host=localhost:${P1}`, detail: r.stdout.slice(0, 80) || `curl exit ${r.status}; daemon: ${daemonLog(8)}` };
  });
  await check('R9', 'bound on ::1 too', async () => {
    const r = spawnSync('curl', ['-s', '-g', '-m', '5', '-w', '\n@%{time_connect} %{time_total} %{exitcode}', `http://[::1]:${P1}/`], { encoding: 'utf8' });
    const [body, timing] = r.stdout.split('\n@');
    return { ok: body.startsWith('host='), detail: body.slice(0, 80) || `no answer on [::1] (curl connect/total/exit ${timing}); daemon: ${daemonLog(8)}` };
  });
  await check('R9', 'WebSocket echo through localhost (HMR)', async () => {
    await until(async () => (await httpGet(`http://127.0.0.1:${P2}/`, 1000)) !== null, 10_000, 100);
    const r = await wsEcho(`ws://localhost:${P2}/hmr`, `ping-${ID}`);
    return { ok: r?.echo === `ping-${ID}` && r.host === `localhost:${P2}`, detail: r ?? 'no echo' };
  });
  // Steady state: a server started while the link is up.
  const started = await serve(b.id, 'http', P3);
  const reach = await until(async () => (await httpGet(`http://127.0.0.1:${P3}/`, 500)) !== null, 15_000, 25);
  const reachMs = reach === null ? null : performance.now() - started;
  emit('R9', 'a new box port reaches localhost', reach !== null, '', reachMs ?? 0);
  budget('a box port → reachable on localhost', reachMs, '< 1 s', reachMs !== null && reachMs < 1000);
  await check('R9', 'a notification for each forwarded port', async () => {
    const t = await until(async () => { try { return readFileSync(join(FIX!.logs, 'notify.log'), 'utf8').includes(String(P1)); } catch { return false; } }, 3000);
    return { ok: t !== null, detail: t === null ? 'PT_LINK_NOTIFY_CMD got nothing' : '' };
  });
}

// ── R9: ports you can see, 1:1 first, no noise, the mux, share links ────────

/** `ptxp ports <box> -o json`. */
async function portsTable(): Promise<any> { return (await ptxp(['ports', BOX, '-o', 'json'], { token: null })).json ?? {}; }
const rowOf = (t: any, p: number) => (t?.ports ?? []).find((r: any) => r.box_port === p);
/** curl's time to first byte (s → ms) and status for one new connection. */
function curlT(url: string, extra: string[] = []): { code: string; ttfb: number; total: number; size: number } {
  const r = spawnSync('curl', ['-s', '-o', '/dev/null', '-m', '180', '-H', 'Connection: close', '-w', '%{http_code} %{time_starttransfer} %{time_total} %{size_download}', ...extra, url], { encoding: 'utf8' });
  const [code, t, total, size] = r.stdout.trim().split(' ');
  return { code: code ?? '000', ttfb: Number(t) * 1000, total: Number(total) * 1000, size: Number(size) };
}
/** 100 connections at once (a page load): each opens, asks, reads to the end. */
function burst(port: number, n: number): Promise<{ ok: number; maxMs: number; p50: number }> {
  return new Promise((done) => {
    const times: number[] = []; let ok = 0, left = n;
    for (let i = 0; i < n; i++) {
      const t = performance.now(); let got = '';
      const s = connect(port, '127.0.0.1', () => s.write(`GET /c${i} HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`));
      s.setTimeout(30_000, () => s.destroy());
      s.on('data', (d) => { got += d; });
      s.on('close', () => { times.push(performance.now() - t); if (got.startsWith('HTTP/1.') && got.includes('host=')) ok++; if (--left === 0) done({ ok, maxMs: Math.max(...times), p50: pct(times, 0.5) }); });
      s.on('error', () => {});
    }
  });
}
async function restartLink(extra: Record<string, string> = {}): Promise<void> {
  await ptxp(['link', BOX, '--stop'], { token: null });
  if (daemon && daemon.exitCode === null) { daemon.kill('SIGTERM'); await sleep(300); }
  const fx = FIX!;
  const logf = openSync(join(fx.logs, 'link-daemon.log'), 'a');
  daemon = spawn(BIN, ['link', BOX, '--daemon'], { cwd: fx.root, env: { ...childEnv(fx.home), ...extra }, stdio: ['ignore', logf, logf] });
  closeSync(logf);
}
const notes = () => { try { return readFileSync(join(FIX!.logs, 'notify.log'), 'utf8'); } catch { return ''; } };

async function r9Visible(): Promise<void> {
  const b = await mustBox(BOX);
  const [P1] = ports;
  // RTT to the box's own host (as R8 measures it).
  const host = boxHost(b) ?? new URL(b.api_url || API).hostname;
  const rtts: number[] = [];
  for (let i = 0; i < 7; i++) { const x = await tcpRtt(host); if (!Number.isNaN(x)) rtts.push(x); }
  const rtt = pct(rtts, 0.5);

  await check('R9', 'ptxp ports -o json: a 1:1 HTTP port with its URL, process and protocol', async () => {
    const r = await until(async () => { const x = rowOf(await portsTable(), P1); return x?.protocol === 'http'; }, 15_000, 200);
    const x = rowOf(await portsTable(), P1);
    return { ok: r !== null && x?.mapping === 'same' && x?.local_port === P1 && x?.url === `http://localhost:${P1}` && /python/.test(x?.process ?? ''), detail: x ?? 'no row' };
  });

  // A conflict: this computer holds C, the box serves C.
  const [C] = (await freePorts(6)).filter((p) => !ports.includes(p));
  const holder = createServer(() => {}).listen(C, '127.0.0.1');
  await sleep(100);
  await serve(b.id, 'http', C);
  let L = 0;
  await check('R9', 'a port taken here is shifted, the holder named, remembered', async () => {
    await until(async () => !!rowOf(await portsTable(), C)?.why, 15_000, 200);
    const t = await portsTable();
    const x = rowOf(t, C);
    L = x?.local_port ?? 0;
    return { ok: x?.mapping === 'shifted' && L > C && /is used here by/.test(x?.why ?? '') && t.remembered?.[String(C)] === L, detail: { why: x?.why, local: L, remembered: t.remembered } };
  });
  await check('R9', 'curl reaches both: the 1:1 port and the shifted one', async () => {
    const a = spawnSync('curl', ['-s', '-m', '5', `http://localhost:${P1}/`], { encoding: 'utf8' }).stdout;
    const c = spawnSync('curl', ['-s', '-m', '5', `http://localhost:${L}/`], { encoding: 'utf8' }).stdout;
    return { ok: a === `host=localhost:${P1}` && c === `host=localhost:${L}`, detail: { a, c } };
  });
  await check('R9', 'the shift is a notification naming the holder', async () => {
    const t = await until(async () => notes().includes(`box :${C} → localhost:${L}`), 6000, 200);
    return { ok: t !== null, detail: t === null ? notes().split('\n').slice(-3).join(' | ') : '' };
  });
  await check('R9', 'on the box: ptxp local url and local ports name the shifted port', async () => {
    const u = await sh(b.id, dev(`ptxp local url ${C}`));
    const p = await sh(b.id, dev('ptxp local ports -o json'));
    let j: any = {}; try { j = JSON.parse(p.stdout); } catch {}
    const row = (j.computers?.[0]?.ports ?? []).find((r: any) => r.box_port === C);
    return { ok: u.stdout.trim() === `http://localhost:${L}` && row?.local_port === L, detail: { url: u.stdout.trim() || u.stderr.trim().slice(0, 120), row: row?.local_port } };
  });
  await check('R9', 'the box context file lists where its ports are', async () => {
    const t = await until(async () => (await sh(b.id, 'cat /run/pt/context.md')).stdout.includes(`${C} → http://localhost:${L}`), 30_000, 1000);
    return { ok: t !== null, detail: t === null ? (await sh(b.id, 'grep -i computer /run/pt/context.md')).stdout.slice(0, 200) : '' };
  });

  // Noise: a short-lived listener in the box's ephemeral range is never forwarded.
  await check('R9', 'a short-lived ephemeral listener is not forwarded', async () => {
    const r = await sh(b.id, dev(`python3 -c "
import socket,time
s=socket.socket(); s.bind(('127.0.0.1',0)); s.listen(); print(s.getsockname()[1], flush=True); time.sleep(1.5)"`));
    const E = Number(r.stdout.trim());
    let seen = false;
    const t0 = performance.now();
    while (performance.now() - t0 < 5000) { if (rowOf(await portsTable(), E)) seen = true; await sleep(150); }
    const logs = [join(FIX!.home, `.config/platinum/link-${BOX}.log`), join(FIX!.logs, 'link-daemon.log')].map((f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } }).join('\n');
    const logged = logs.includes(`forwarding localhost:${E}`);
    return { ok: E > 0 && !seen && !logged, detail: { port: E, seen, logged } };
  });

  // The link restarts: the shifted port is the same one.
  await restartLink();
  await check('R9', 'a link restart keeps the shifted port', async () => {
    const t = await until(async () => rowOf(await portsTable(), C)?.local_port === L, 60_000, 250);
    return { ok: t !== null, detail: rowOf(await portsTable(), C) ?? daemonLog(5) };
  });

  // Freed here: back to 1:1 by itself.
  await new Promise<void>((r) => holder.close(() => r()));
  await check('R9', 'the holder gone, the box port moves to 1:1 by itself', async () => {
    const t = await until(async () => rowOf(await portsTable(), C)?.local_port === C, 15_000, 250);
    const body = spawnSync('curl', ['-s', '-m', '5', `http://localhost:${C}/`], { encoding: 'utf8' }).stdout;
    return { ok: t !== null && body === `host=localhost:${C}`, detail: { took: t, body, note: notes().includes(`box :${C} now at localhost:${C}`) } };
  });

  // The mux: a new connection's first byte, a big download, a burst.
  const P4 = (await freePorts(8)).find((p) => !ports.includes(p) && p !== C)!;
  await sh(b.id, dev(`mkdir -p /tmp/e2e-big && head -c 52428800 /dev/urandom > /tmp/e2e-big/big.bin && cd /tmp/e2e-big && (nohup python3 -m http.server ${P4} --bind 127.0.0.1 >/dev/null 2>&1 &) ; for i in $(seq 1 100); do (exec 3<>/dev/tcp/127.0.0.1/${P4}) 2>/dev/null && exit 0; sleep 0.05; done`));
  const measure = async (label: string) => {
    await until(async () => (await httpGet(`http://127.0.0.1:${P1}/`, 1000)) !== null, 30_000, 100);
    await until(async () => rowOf(await portsTable(), P4) !== undefined, 30_000, 100);
    await sleep(500);
    const t: number[] = [];
    for (let i = 0; i < 15; i++) t.push(curlT(`http://127.0.0.1:${P1}/`).ttfb);
    const big = curlT(`http://127.0.0.1:${P4}/big.bin`);
    // A server that is not itself the bottleneck (Bun, backlog 512): the burst measures the tunnel.
    await until(async () => (await httpGet(`http://127.0.0.1:${ports[1]}/`, 1000)) !== null, 30_000, 100);
    const bu = await burst(ports[1], 100);
    log(`${label}: new-connection ttfb p50 ${fmtMs(pct(t, 0.5))} p90 ${fmtMs(pct(t, 0.9))}; 50 MB ${fmtMs(big.total)} (${(big.size / big.total / 1000).toFixed(1)} MB/s); 100 at once ${bu.ok}/100, p50 ${fmtMs(bu.p50)}, max ${fmtMs(bu.maxMs)}`);
    return { p50: pct(t, 0.5), p90: pct(t, 0.9), bigMs: big.total, bigOk: big.code === '200' && big.size === 52428800, burst: bu };
  };
  // The platform's own ceiling: the same file straight through the preview edge (a server on 0.0.0.0, a share link).
  const P5 = (await freePorts(10)).find((p) => !ports.includes(p) && p !== C && p !== P4)!;
  await sh(b.id, dev(`cd /tmp/e2e-big && (nohup python3 -m http.server ${P5} --bind 0.0.0.0 >/dev/null 2>&1 &) ; for i in $(seq 1 100); do (exec 3<>/dev/tcp/127.0.0.1/${P5}) 2>/dev/null && exit 0; sleep 0.05; done`));
  const edge = await ptxp(['share', String(P5), BOX, '-o', 'json']);
  const edgeUrl: string = edge.json?.url ?? '';
  if (edgeUrl) { const t = new URL(edgeUrl).searchParams.get('t') ?? ''; SECRETS.push(t); PRINTED.push(t); }
  let edgeBig = { code: '000', ttfb: NaN, total: NaN, size: 0 };
  if (edgeUrl) {
    await until(async () => curlT(edgeUrl).code === '200', 30_000, 1000);
    const u = new URL(edgeUrl); u.pathname = '/big.bin';
    edgeBig = curlT(u.toString());
    const tt: number[] = []; for (let i = 0; i < 10; i++) tt.push(curlT(edgeUrl).ttfb);
    log(`preview edge directly: new connection ttfb p50 ${fmtMs(pct(tt, 0.5))} (TLS included); 50 MB ${fmtMs(edgeBig.total)} (${(edgeBig.size / edgeBig.total / 1000).toFixed(1)} MB/s)`);
    await ptxp(['share', String(P5), BOX, '--stop']);
  }
  const mux = await measure('mux');
  await restartLink({ PT_LINK_MUX: '0' });
  const old = await measure('per-connection /tcp');
  await restartLink();
  await until(async () => rowOf(await portsTable(), P1) !== undefined, 60_000, 250);
  emit('R9', `mux: a new connection's first byte ≤ 1.3 × RTT (${fmtMs(rtt)})`, mux.p50 <= 1.3 * rtt + 5, { mux_p50: Math.round(mux.p50), mux_p90: Math.round(mux.p90), old_p50: Math.round(old.p50), rtt: Math.round(rtt) }, mux.p50);
  emit('R9', 'mux: a 50 MB download at least as fast as per-connection tunnels', mux.bigOk && mux.bigMs <= old.bigMs * 1.1, { mux_ms: Math.round(mux.bigMs), old_ms: Math.round(old.bigMs), mux_MBps: +(52.4288 / (mux.bigMs / 1000)).toFixed(1), old_MBps: +(52.4288 / (old.bigMs / 1000)).toFixed(1), edge_MBps: +(edgeBig.size / edgeBig.total / 1000).toFixed(1) }, mux.bigMs);
  emit('R9', 'mux: 100 connections at once, none stalled', mux.burst.ok === 100 && mux.burst.maxMs < 10_000, { mux: mux.burst, old: old.burst });
  budget('a new forwarded connection → first byte (mux)', mux.p50, '≤ 1.3 × RTT', mux.p50 <= 1.3 * rtt + 5, `RTT ${fmtMs(rtt)}; per-connection tunnels ${fmtMs(old.p50)}`);
  await check('R9', 'WebSocket (HMR) through the mux', async () => {
    const P2 = ports[1];
    await until(async () => (await httpGet(`http://127.0.0.1:${P2}/`, 1000)) !== null, 30_000, 100);
    const r = await wsEcho(`ws://localhost:${P2}/hmr`, `mux-${ID}`);
    return { ok: r?.echo === `mux-${ID}`, detail: r ?? 'no echo' };
  });

  // Share links.
  const tokenOf = (u: string) => new URL(u).searchParams.get('t') ?? '';
  let priv = '';
  await check('R9', 'ptxp share: a private link answers with its token, not without', async () => {
    const r = await ptxp(['share', String(P1), BOX, '-o', 'json']);
    priv = r.json?.url ?? '';
    if (priv) { SECRETS.push(tokenOf(priv)); PRINTED.push(tokenOf(priv)); }
    const bare = priv.split('?')[0];
    const ok = await until(async () => curlT(priv).code === '200', 30_000, 1000);
    const without = curlT(bare).code;
    return { ok: !!priv && ok !== null && r.json?.public === false && without !== '200', detail: { with: ok !== null ? 200 : curlT(priv).code, without, code: r.code, err: r.code ? tail(r) : '' } };
  });
  await check('R9', 'ptxp share --list and ptxp ports show the link', async () => {
    const l = await ptxp(['share', '--list', '-o', 'json'], { token: null });
    const t = await portsTable();
    return { ok: (l.json ?? []).some((s: any) => s.port === P1 && s.box === BOX) && t.shares?.[String(P1)] === priv, detail: { listed: (l.json ?? []).length } };
  });
  await check('R9', 'ptxp local share on the box: a private link minted by this computer', async () => {
    const r = await sh(b.id, dev(`ptxp local share ${P1}`));
    const u = r.stdout.trim();
    if (u) { SECRETS.push(tokenOf(u)); PRINTED.push(tokenOf(u)); }
    const ok = u.startsWith('https://') && (await until(async () => curlT(u).code === '200', 30_000, 1000)) !== null;
    return { ok, detail: ok ? '' : u ? `the link answered ${curlT(u).code}` : r.stderr.trim().slice(0, 160) };
  });
  await check('R9', 'ptxp share --public: no token needed', async () => {
    const r = await ptxp(['share', String(P1), BOX, '--public', '-o', 'json']);
    const u = r.json?.url ?? '';
    const ok = await until(async () => curlT(u).code === '200', 30_000, 1000);
    return { ok: r.json?.public === true && !u.includes('?t=') && ok !== null, detail: { code: r.code, warned: /anyone with this URL/.test(r.stderr) } };
  });
  await check('R9', 'ptxp share --stop: the link no longer reaches the port', async () => {
    const pub = (await ptxp(['share', '--list', '-o', 'json'], { token: null })).json?.find((s: any) => s.port === P1)?.url ?? priv.split('?')[0];
    const r = await ptxp(['share', String(P1), BOX, '--stop']);
    const gone = await until(async () => curlT(pub).code !== '200' && curlT(priv).code !== '200', 30_000, 1000);
    return { ok: r.code === 0 && gone !== null, detail: { code: r.code, after: curlT(pub).code } };
  });
}

async function r10Local(): Promise<void> {
  const fx = FIX!;
  const b = await mustBox(BOX);
  const L = (args: string, input?: string) => sh(b.id, dev(input !== undefined ? `printf %s ${q(input)} | ptxp local ${args}` : `ptxp local ${args}`), 30_000);
  await check('R10', 'ptxp local info names this computer and its policy', async () => {
    const r = await L('info -o json');
    return { ok: r.code === 0 && /"files"/.test(r.stdout) && r.stdout.includes('"~"'), detail: r.code ? (r.stderr || r.stdout).slice(0, 200) : '' };
  });
  await check('R10', 'ptxp local ls mac:~/linkfiles', async () => {
    const r = await L('ls mac:~/linkfiles');
    return { ok: r.code === 0 && r.stdout.includes('hello.txt'), detail: r.code ? r.stderr.slice(0, 200) : '' };
  });
  await check('R10', 'ptxp local cat', async () => {
    const r = await L('cat mac:~/linkfiles/hello.txt');
    return { ok: r.stdout === readFileSync(join(fx.home, 'linkfiles/hello.txt'), 'utf8'), detail: r.code ? r.stderr.slice(0, 200) : '' };
  });
  await check('R10', 'ptxp local cp mac:… → box', async () => {
    const r = await sh(b.id, dev(`ptxp local cp mac:~/linkfiles/hello.txt /tmp/e2e-cp-${ID}.txt && sha256sum /tmp/e2e-cp-${ID}.txt | cut -c1-64`));
    return { ok: r.stdout.trim() === sha(readFileSync(join(fx.home, 'linkfiles/hello.txt'))), detail: r.code ? r.stderr.slice(0, 200) : '' };
  });
  await check('R10', 'ptxp local cp box → mac:…', async () => {
    const r = await sh(b.id, dev(`printf up-${ID} > /tmp/e2e-up-${ID}.txt && ptxp local cp /tmp/e2e-up-${ID}.txt mac:~/linkfiles/`));
    const p = join(fx.home, 'linkfiles', `e2e-up-${ID}.txt`);
    return { ok: existsSync(p) && readFileSync(p, 'utf8') === `up-${ID}`, detail: r.code ? r.stderr.slice(0, 200) : '' };
  });
  await check('R10', 'a path outside the allowed root is refused', async () => {
    const r = await L('cat mac:/etc/hosts');
    return { ok: r.code !== 0 && !r.stdout.includes('localhost'), detail: r.stderr.trim().slice(0, 120) };
  });
  await check('R10', 'a symlink out of the allowed root is refused', async () => {
    const r = await L('cat mac:~/linkfiles/escape/hosts');
    return { ok: r.code !== 0 && !r.stdout.includes('localhost'), detail: r.stderr.trim().slice(0, 120) };
  });
  await check('R10', 'ptxp local open: the local browser, localhost rewritten', async () => {
    const P = ports[0];
    const r = await L(`open ${q(`http://127.0.0.1:${P}/cb?code=e2e`)}`);
    const t = await until(async () => { try { return readFileSync(join(fx.logs, 'open.log'), 'utf8').includes(`http://localhost:${P}/cb?code=e2e`); } catch { return false; } }, 3000);
    return { ok: r.code === 0 && t !== null, detail: t === null ? `recorded: ${existsSync(join(fx.logs, 'open.log')) ? readFileSync(join(fx.logs, 'open.log'), 'utf8').trim() : 'nothing'} ${r.stderr.slice(0, 100)}` : '' };
  });
  await check('R10', 'BROWSER on the box is ptxp local open', async () => {
    // BROWSER may be a wrapper (/usr/local/bin/pt-open, as the TS reference
    // has it) that execs ptxp local open; its body counts.
    const r = await sh(b.id, dev('echo "$BROWSER"; case "$BROWSER" in /*) cat "$BROWSER" 2>/dev/null | head -c 400;; esac'));
    return { ok: /ptxp local open|\/ptxp"? local open/.test(r.stdout), detail: r.stdout.trim().split('\n')[0] };
  });
  await check('R10', 'clipboard: copy and paste on by default, each read announced', async () => {
    const c = await L('copy', `clip-${ID}`);
    const copied = await until(async () => { try { return readFileSync(join(fx.logs, 'clipboard'), 'utf8') === `clip-${ID}`; } catch { return false; } }, 3000);
    writeFileSync(join(fx.logs, 'clipboard'), `paste-${ID}`);
    const p = await L('paste');
    const told = await until(async () => { try { return /read your clipboard/.test(readFileSync(join(fx.logs, 'notify.log'), 'utf8')); } catch { return false; } }, 3000);
    return { ok: c.code === 0 && copied !== null && p.code === 0 && p.stdout === `paste-${ID}` && told !== null, detail: { copy: c.code, copied: copied !== null, paste: p.stdout.slice(0, 40), notified: told !== null } };
  });
  await check('R10', 'clipboard: paste refused after ptxp link --deny-paste, back with --allow-paste', async () => {
    const d = await ptxp(['link', BOX, '--deny-paste'], { token: null });
    const p = await L('paste');
    await ptxp(['link', BOX, '--allow-paste'], { token: null });
    return { ok: d.code === 0 && p.code !== 0 && !p.stdout.includes(`paste-${ID}`) && /allow-paste/.test(p.stderr), detail: { deny: d.code, paste: p.code, stderr: p.stderr.trim().slice(0, 100) } };
  });
  // R23 over the link: what --skip-prod held back, and production env files, are never readable from a box.
  await check('R23', '--skip-prod: the held-back file is denied over the link (and listed in link.json)', async () => {
    const held = join(fx.skipRepo.path, '.vercel/.env.production.local');
    if (!existsSync(held)) return { ok: false, detail: 'no held file in the fixture' };
    const r = await L(`cat ${q(`mac:${held}`)}`);
    const pol = JSON.parse(readFileSync(join(fx.home, '.config/platinum/link.json'), 'utf8'));
    const denied = (pol.deny ?? []).some((d: string) => d.endsWith('/other/skiprepo/.vercel/.env.production.local'));
    const keys = await L(`cat ${q(`mac:${join(fx.skipRepo.path, '.env.keys')}`)}`);
    return { ok: r.code !== 0 && r.stdout === '' && keys.code !== 0 && keys.stdout === '' && denied, detail: { prod: r.stderr.trim().slice(0, 100), keys: keys.stderr.trim().slice(0, 100), in_deny: denied } };
  });
  await check('R10', 'other logins on this computer are never readable from a box', async () => {
    const r = await L(`cat mac:~/.config/gh/hosts.yml`);
    return { ok: r.code !== 0 && r.stdout === '', detail: r.stderr.trim().slice(0, 120) };
  });
  await check('R10', 'notify', async () => {
    const r = await L(`notify ${q(`note-${ID}`)}`);
    const t = await until(async () => { try { return readFileSync(join(fx.logs, 'notify.log'), 'utf8').includes(`note-${ID}`); } catch { return false; } }, 3000);
    return { ok: r.code === 0 && t !== null, detail: r.code ? r.stderr.slice(0, 120) : '' };
  });
  await check('R10', 'exec runs on this computer by default, and is logged', async () => {
    const r = await L('exec -- uname -s');
    const log = join(fx.home, '.config/platinum', `link-${BOX}.log`);
    const logged = await until(async () => { try { return readFileSync(log, 'utf8').includes('ran on this computer: uname -s'); } catch { return false; } }, 3000);
    return { ok: r.code === 0 && r.stdout.trim() === (process.platform === 'darwin' ? 'Darwin' : 'Linux') && logged !== null, detail: { code: r.code, out: r.stdout.trim().slice(0, 40), logged: logged !== null } };
  });
  await check('R10', 'exec is refused after ptxp link --deny-exec', async () => {
    await ptxp(['link', BOX, '--deny-exec'], { token: null });
    const marker = join(fx.logs, 'exec-ran');
    const r = await L(`exec -- touch ${q(marker)}`);
    await sleep(500);
    await ptxp(['link', BOX, '--allow-exec'], { token: null });
    return { ok: r.code !== 0 && !existsSync(marker), detail: r.stderr.trim().slice(0, 120) };
  });
}

async function r18Resize(): Promise<void> {
  const b0 = await mustBox(BOX);
  const tmuxTab = `tab-e2e${ID}r`;
  // A held session open before the restart (a detached one, as a window that is open).
  await spawnOn(b0.id, `runuser -l dev -c '/usr/local/bin/ptxp hold ${tmuxTab} --spawn --dir /work'`);
  const r = await ptxp(['resize', BOX, '--cpu', '4', '--ram', '8g', '--yes'], { timeoutMs: 10 * 60_000 });
  emit('R18', 'ptxp resize 2c/4g → 4c/8g', r.code === 0, r.code ? tail(r) : '', r.ms);
  emit('R5', 'resize completes', r.code === 0, '', r.ms);
  budget('resize (stop, resize, start)', r.ms, 'reported (5.9 s measured)', r.code === 0);
  if (r.code !== 0) return;
  ran.add('resize');
  const tDone = performance.now();
  const b = await mustBox(BOX);
  await check('R18', 'the new size is applied', async () => ({ ok: b.cpu === 4 && b.ram_mb === 8192, detail: { cpu: b.cpu, ram_mb: b.ram_mb } }));
  await check('R18', 'files, home and installed packages are kept', async () => {
    const x = await sh(b.id, dev(`cd ${q(FIX!.repo!.dest)} && git rev-parse HEAD && cat ~/Desktop/notes.txt && { command -v figlet || { echo 'figlet missing' >&2; exit 1; }; }`));
    const ok = x.code === 0 && x.stdout.includes(localGit(FIX!.repo!.path, ['rev-parse', 'HEAD']));
    emit('R5', 'resize keeps files and home', ok, '');
    return { ok, detail: x.code ? x.stderr.slice(0, 120) : '' };
  });
  await check('R18', 'terminal sessions restored', async () => {
    const x = await sh(b.id, `runuser -u dev -- /usr/local/bin/ptxp hold --has ${tmuxTab}`);
    return { ok: x.stdout.includes('yes'), detail: x.stdout.includes('yes') ? '' : 'the session is gone after the restart' };
  });
  if (!daemon) return;
  const linkMs = await until(async () => (await sh(b.id, dev('ptxp local info -o json'), 15_000)).code === 0, 120_000, 1000);
  emit('R18', 'the link comes back by itself', linkMs !== null, daemonLog(), linkMs === null ? 0 : performance.now() - tDone);
  const P4 = ports[3];
  const started = await serve(b.id, 'http', P4).catch(() => null);
  const reach = started === null ? null : await until(async () => (await httpGet(`http://127.0.0.1:${P4}/`, 500)) !== null, 30_000, 50);
  emit('R18', 'forwarded ports come back by themselves', reach !== null, '', reach === null || started === null ? 0 : performance.now() - started);
}

async function r19Scale(): Promise<void> {
  const r = await ptxp(['scale', '2', '--from', BOX, '-o', 'json'], { timeoutMs: 15 * 60_000 });
  emit('R5', 'ptxp scale 2', r.code === 0, r.code ? tail(r) : '', r.ms);
  emit('R28', 'scale shows the hourly run rate first', r.json?.cost?.usd_per_hour > 0 && /× .* ≈ .*\$[0-9.]+\/h while running/.test(r.json?.cost?.line ?? ''), r.json?.cost?.line ?? 'no cost in the answer');
  if (r.code !== 0) return;
  ran.add('scale');
  await check('R28', 'an extra box sleeps after 30 idle minutes', async () => {
    const v = await api('GET', `/v1/sandboxes/${(await mustBox(`${BOX}-1`)).id}`);
    const m = v.auto_stop_minutes ?? v.autoStopMinutes ?? v.auto_stop_interval;
    return { ok: m === 30, detail: `auto_stop ${m}` };
  });
  await check('R28', 'the primary never sleeps by itself (founder, 2026-12-12)', async () => {
    const v = await api('GET', `/v1/sandboxes/${(await mustBox(BOX)).id}`);
    const m = v.auto_stop_minutes ?? v.autoStopMinutes ?? v.auto_stop_interval;
    return { ok: m === 0, detail: `auto_stop ${m}` };
  });
  for (const n of [`${BOX}-1`, `${BOX}-2`]) {
    await check('R5', `${n}: running, carries /work and the home`, async () => {
      const b = await mustBox(n);
      const x = await sh(b.id, dev(`cd ${q(FIX!.repo!.dest)} && git rev-parse HEAD && cat ~/Desktop/notes.txt`));
      return { ok: b.state === 'running' && x.code === 0 && x.stdout.includes(localGit(FIX!.repo!.path, ['rev-parse', 'HEAD'])), detail: `state ${b.state}` };
    });
    if (saved.length >= 2) {
      await check('R19', `${n} starts from the reference (figlet installed)`, async () => {
        const b = await mustBox(n);
        const x = await sh(b.id, dev('command -v figlet'));
        return { ok: x.code === 0, detail: x.stdout.trim() || 'figlet missing' };
      });
    }
  }
  await r24Fleet().catch((e) => emit('R24', 'fleet phase aborted', false, e?.message ?? String(e)));
  // Fewer boxes running for the rest of the run, and `ptxp rm` covered.
  for (const n of [`${BOX}-1`, `${BOX}-2`]) {
    const rm = await ptxp(['rm', n, '--yes'], { timeoutMs: 5 * 60_000 });
    const gone = rm.code === 0 && await until(async () => !(await box(n)), 60_000, 2000) !== null;
    emit('R5', `ptxp rm ${n} (home untouched)`, gone && !!(await api('GET', `/v1/volumes/${HOMEVOL}`).catch(() => null)), rm.code ? tail(rm) : '', rm.ms);
  }
}

// R28: `ptxp usage` totals equal /v1/billing/usage. The org accrues while
// the binary runs, so a fixed window is read before and after it: before ≤
// ptxp ≤ after, and its kinds add up to its total.
async function r28Usage(): Promise<void> {
  const since = new Date(Date.now() - 6 * 3600_000).toISOString().slice(0, 19) + 'Z';
  const sinceMs = Date.parse(since);
  const read = () => api('GET', '/v1/billing/usage', { query: { since_ms: sinceMs }, tries: 8 }).catch(() => null);
  const before = await read();
  const r = await ptxp(['usage', '--since', since, '-o', 'json'], { timeoutMs: 5 * 60_000 });
  const after = await read();
  const rep = r.json;
  emit('R28', 'ptxp usage -o json', r.code === 0 && rep?.total_usd !== undefined, r.code ? tail(r) : '', r.ms);
  ran.add('usage');
  if (!rep || rep.total_usd === undefined) return;
  if (before && after) {
    const ok = rep.since_ms === sinceMs && before.total_usd <= rep.total_usd + 1e-9 && rep.total_usd <= after.total_usd + 1e-9;
    emit('R28', 'usage total equals /v1/billing/usage (read before and after)', ok, `before ${before.total_usd.toFixed(4)} · ptxp ${rep.total_usd.toFixed(4)} · after ${after.total_usd.toFixed(4)}`);
  } else emit('R28', 'usage total equals /v1/billing/usage (read before and after)', false, 'the API did not answer /v1/billing/usage');
  const kinds = (rep.by_kind ?? []).reduce((x: number, l: any) => x + l.usd, 0);
  emit('R28', 'usage: the kinds add up to the total', Math.abs(kinds - rep.total_usd) < 1e-6, `${kinds.toFixed(6)} vs ${rep.total_usd.toFixed(6)}`);
  emit('R28', 'usage: run rate from the org\'s own rates, tier and box cap', typeof rep.running_usd_per_hour === 'number' && rep.rates?.usd_per_cpu_hour > 0 && (rep.tier?.box_cap?.cpu ?? 0) > 0, { rates: rep.rates, tier: rep.tier });
}

async function r5Fork(): Promise<void> {
  const F = `${BOX}-f`;
  const r = await ptxp(['fork', BOX, F, '-o', 'json'], { timeoutMs: 10 * 60_000 });
  emit('R5', 'ptxp fork', r.code === 0, r.code ? tail(r) : '', r.ms);
  budget('fork', r.ms, 'platform floor (12.8 s measured)', r.code === 0);
  if (r.code !== 0) return;
  ran.add('fork');
  const a0 = await mustBox(BOX), f = await mustBox(F);
  await check('R5', 'the fork carries /work, the installed packages and the home', async () => {
    const x = await sh(f.id, dev(`cd ${q(FIX!.repo!.dest)} && git rev-parse HEAD && git status --porcelain | wc -l && cat ~/Desktop/notes.txt && { command -v figlet || { echo 'figlet missing' >&2; exit 1; }; }`));
    const head = x.stdout.includes(localGit(FIX!.repo!.path, ['rev-parse', 'HEAD'])), home = f.metadata?.['pt.home'] === HOMEVOL;
    return { ok: x.code === 0 && head && home, detail: x.code ? x.stderr.slice(0, 120) : [!head && `HEAD differs: ${x.stdout.trim().split('\n')[0]}`, !home && `pt.home=${f.metadata?.['pt.home'] ?? 'unset'}`].filter(Boolean).join(', ') };
  });
  // One identity: a write on one box appears on the other.
  const nonce = randomBytes(4).toString('hex');
  const shareInfo = await api('GET', '/v1/volumes/limits').catch(() => ({}));
  const nodeShare = shareInfo?.node_share === true;
  const t = performance.now();
  await sh(a0.id, dev(`mkdir -p ~/.pt && echo ${nonce} > ~/.pt/e2e-r4-${nonce} && sync`));
  const seen = await until(async () => (await sh(f.id, `cat /home/dev/.pt/e2e-r4-${nonce} 2>/dev/null`, 10_000)).stdout.includes(nonce), nodeShare ? 15_000 : 180_000, 250);
  const ms = seen === null ? null : performance.now() - t;
  emit('R4', `a home write on ${BOX} is visible on ${F}`, seen !== null, `${nodeShare ? 'node share' : 'private mounts (commit + pull)'}${seen === null ? ', not seen' : ''}`, ms ?? 0);
  budget('home write → visible on another box', ms, nodeShare ? 'instant (node share)' : 'reported (private mounts)', seen !== null);
  await check('R4', 'the login works on the other box (same gh token)', async () => {
    const x = await sh(f.id, dev('gh auth token'));
    return { ok: x.stdout.trim() === FIX!.ghToken, detail: x.code ? x.stderr.slice(0, 120) : '' };
  });
  // A login done on one box (not one moved at onboarding) is used on the other:
  // npm reads the token box A just wrote into ~/.npmrc.
  await check('R4', 'a login done on one box is used on the other', async () => {
    const tok = `npm_e2e${nonce}`;
    await sh(a0.id, dev(`npm config set //registry.e2e.invalid/:_authToken ${tok} && sync`));
    // `npm config get` prints "(protected)" for a token: the file, as npm reads it.
    const got = await until(async () => (await sh(f.id, dev('cat ~/.npmrc'), 10_000)).stdout.includes(`_authToken=${tok}`), nodeShare ? 15_000 : 180_000, 500);
    await sh(a0.id, dev('npm config delete //registry.e2e.invalid/:_authToken')).catch(() => {});
    return { ok: got !== null, detail: got === null ? 'box B never saw the login box A wrote' : `${fmtMs(got)} after the write` };
  });
  await sh(a0.id, `rm -f /home/dev/.pt/e2e-r4-${nonce}`).catch(() => {});
}

async function r19Restore(): Promise<void> {
  if (saved.length < 2) { emit('R19', 'ptxp restore <previous version>', false, machineGuard ? `blocked: ${machineGuard}` : 'needs two saves'); return; }
  const prev = saved[0];
  const r = await ptxp(['restore', ...(await argsFor(['restore'], { box: BOX, version: prev })), '-o', 'json'], { timeoutMs: 10 * 60_000 });
  emit('R19', `ptxp restore ${prev}`, r.code === 0, r.code ? tail(r) : '', r.ms);
  if (r.code !== 0) return;
  ran.add('restore');
  await check('R19', 'the box is back at the previous version (figlet gone, home kept)', async () => {
    const b = await mustBox(BOX);
    const x = await sh(b.id, dev('command -v figlet || echo none; cat ~/Desktop/notes.txt'));
    return { ok: x.stdout.includes('none') && x.stdout.includes(`desktop ${ID}`), detail: x.stdout.trim().split('\n')[0] };
  });
}

async function r12Skill(): Promise<void> {
  const md = readFileSync(join(REPO, 'skills/platinum-experience/SKILL.md'), 'utf8');
  // Every `ptxp <cmd> [<sub>] [--flag…]` the skill names, from code spans and blocks.
  const code = [...md.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].map((m) => m[0]);
  const uses = new Map<string, Set<string>>();
  for (const c of code) {
    for (const m of c.matchAll(/\bptxp((?:\s+[a-z][a-z-]*)*)((?:\s+(?:--?[a-z][\w-]*|[^\s`|;&]+))*)/g)) {
      const words = m[1].trim().split(/\s+/).filter(Boolean);
      const flags = [...m[0].matchAll(/[\s[](--[a-z][\w-]*)/g)].map((f) => f[1]);
      if (!words.length) continue;
      const key = words.slice(0, 2).join(' ');
      if (!uses.has(key)) uses.set(key, new Set());
      for (const f of flags) uses.get(key)!.add(f);
    }
  }
  const top = await help([]);
  const topCmds = new Set([...top.matchAll(/^\s{2}([a-z][a-z-]*)\b/gm)].map((m) => m[1]));
  for (const [key, flags] of uses) {
    const [cmd, sub] = key.split(' ');
    await check('R12', `ptxp ${key}`, async () => {
      if (!topCmds.has(cmd)) return { ok: false, detail: `${cmd} is not in ptxp --help` };
      const h = await help([cmd]);
      const subs = new Set([...h.matchAll(/^\s{2}([a-z][a-z-]*)\b/gm)].map((m) => m[1]));
      const isSub = sub && /Commands:/.test(h);
      if (isSub && !subs.has(sub)) return { ok: false, detail: `${cmd} has no ${sub}` };
      const hh = isSub ? await help([cmd, sub]) : h;
      const missing = [...flags].filter((f) => !new RegExp(`${f.replace(/[-]/g, '\\-')}\\b`).test(hh + top));
      return { ok: !missing.length, detail: missing.length ? `missing flags ${missing.join(' ')}` : [...flags].join(' ') };
    });
  }
}

async function r17Login(): Promise<void> {
  const root = FIX!.root;
  const { home } = buildLoginHome(root);
  const cfg = join(home, '.config/platinum');
  const lane = async (args: string[]) => (await ptxp([...args], { home, token: null })).stdout.trim();
  // Resolution only: never a login to another lane.
  for (const [ln, url] of [['dev', 'https://api-dev.platinum.dev'], ['staging', 'https://api-staging.platinum.dev'], ['prod', 'https://api.platinum.dev']] as const) {
    await check('R17', `--lane ${ln} resolves ${url}`, async () => {
      const out = await lane(['config', 'get', 'api-url', '--lane', ln]);
      return { ok: out.includes(url), detail: out.slice(0, 120) };
    });
  }
  await check('R17', 'config set lane / api-url resolve', async () => {
    const s1 = await ptxp(['config', 'set', 'lane', 'staging'], { home, token: null });
    const g1 = await lane(['config', 'get', 'api-url']);
    const s2 = await ptxp(['config', 'set', 'api-url', 'https://api.example.invalid'], { home, token: null });
    const g2 = await lane(['config', 'get', 'api-url']);
    const toml = existsSync(join(cfg, 'config.toml')) ? readFileSync(join(cfg, 'config.toml'), 'utf8') : '';
    const ok = s1.code === 0 && g1.includes('https://api-staging.platinum.dev') && s2.code === 0 && g2.includes('https://api.example.invalid') && toml.includes('api.example.invalid');
    // Back to the live API for the login below.
    await ptxp(['config', 'set', 'lane', 'prod'], { home, token: null });
    await ptxp(['config', 'set', 'api-url', API], { home, token: null });
    return { ok, detail: { lane: g1.slice(0, 60), url: g2.slice(0, 60) } };
  });
  if (DRY || !OP) { skip('R17', 'login --token - / whoami / logout', DRY ? 'dry run' : 'no operator login'); return; }
  // Never hand a key to another lane's API: the login runs only against the one we test.
  const resolved = await lane(['config', 'get', 'api-url']);
  if (!resolved.includes(API)) { emit('R17', 'login --token -', false, `config resolves ${resolved.slice(0, 80)}, not ${API}: login not attempted`); return; }
  // A key of its own: logout revokes what it holds. Full scope, as ptxp login
  // mints: a scoped key cannot revoke itself (DELETE /api-keys needs '*').
  let key: any;
  try { key = await api('POST', '/v1/auth/api-keys', { body: { name: `e2e-${ID}-login`, scopes: ['*'], expires_at: new Date(Date.now() + 3600_000).toISOString() } }); }
  catch (e: any) { emit('R17', 'login --token -', false, `could not mint a test key: ${e.message}`); return; }
  SECRETS.push(key.token); mintedKeys.push(key.id);
  const li = await ptxp(['login', '--token', '-'], { home, token: null, stdin: key.token + '\n' });
  const credPath = join(cfg, 'credentials');
  const cred = existsSync(credPath) ? readFileSync(credPath, 'utf8') : '';
  const mode = existsSync(credPath) ? (statSync(credPath).mode & 0o777).toString(8) : '-';
  emit('R17', 'ptxp login --token - (stdin)', li.code === 0 && cred.includes(key.token) && mode === '600', li.code ? tail(li) : `credentials ${mode}`, li.ms);
  await check('R17', 'whoami shows user, org and api', async () => {
    const me = await api('GET', '/v1/auth/me', { token: key.token });
    const w = await ptxp(['whoami', '-o', 'json'], { home, token: null });
    const s = w.stdout;
    const org = me?.org_id ?? me?.orgId ?? me?.org?.id ?? me?.activeOrg?.id ?? me?.orgs?.[0]?.id;
    return { ok: w.code === 0 && s.includes(API.replace(/^https?:\/\//, '')) && (!me?.user?.email || s.includes(me.user.email)) && (!org || s.includes(org)), detail: w.code ? tail(w) : '' };
  });
  const lo = await ptxp(['logout'], { home, token: null });
  const after = existsSync(credPath) ? readFileSync(credPath, 'utf8') : '';
  const keys = rowsOf(await api('GET', '/v1/auth/api-keys').catch(() => []));
  const k = keys.find((x: any) => x.id === key.id);
  emit('R17', 'logout removes the credential and revokes the key', lo.code === 0 && !after.includes(key.token) && !!k?.revokedAt, { exit: lo.code, revoked: !!k?.revokedAt });
}

async function r15Local(): Promise<void> {
  // Cold start: spawn → first byte, p50 of 15 (page cache warm, like a second
  // window), less the same spawn of /bin/echo: bun's own spawn cost is not ptxp's.
  const firstByte = async (cmd: string, args: string[]) => {
    const runs: number[] = [];
    for (let i = 0; i < 15; i++) {
      const t = performance.now();
      await new Promise<void>((r) => {
        const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
        p.stdout.once('data', () => runs.push(performance.now() - t));
        p.on('close', () => r());
      });
    }
    return pct(runs, 0.5);
  };
  const raw = await firstByte(BIN, ['--version']);
  const base = await firstByte('/bin/echo', ['x']);
  const cold = Math.max(0, raw - base);
  emit('R15', 'cold start → first output', cold < 15, { net_ms: +cold.toFixed(1), raw_ms: +raw.toFixed(1), spawn_baseline_ms: +base.toFixed(1) }, cold);
  budget('ptxp cold start → first output', cold, '< 15 ms', cold < 15, `ptxp --version ${raw.toFixed(1)} ms less a /bin/echo spawn ${base.toFixed(1)} ms`);
  const heavy = buildHeavyHome(FIX!.root);
  const s = await ptxp(['scan', '-o', 'json'], { home: heavy, token: null, timeoutMs: 30_000 });
  emit('R15', 'ptxp scan of a 20k-file home', s.code === 0 && s.ms < 1000, s.code ? tail(s) : '', s.ms);
  budget('ptxp scan (20k files)', s.ms, '< 1 s', s.code === 0 && s.ms < 1000);
  const install = process.env.PTXP_INSTALL_URL;
  if (install) {
    const d = join(FIX!.root, 'install-home');
    mkdirSync(d, { recursive: true });
    const t = performance.now();
    const r = spawnSync('sh', ['-c', `curl -fsSL ${q(install)} | sh`], { env: { PATH: process.env.PATH, HOME: d }, encoding: 'utf8', timeout: 60_000 });
    const ms = performance.now() - t;
    emit('R15', 'install (curl | sh)', r.status === 0 && ms < 5000, r.status ? r.stderr.slice(-200) : '', ms);
    budget('install, warm CDN', ms, '< 5 s', r.status === 0 && ms < 5000);
  } else {
    budget('install, warm CDN', null, '< 5 s', null, 'not measured: set PTXP_INSTALL_URL');
  }
}

async function r16Metrics(): Promise<void> {
  const fx = FIX!;
  const file = join(fx.home, '.local/state/ptxp/metrics.jsonl');
  if (!existsSync(file)) { emit('R16', 'events recorded in metrics.jsonl', false, 'no ~/.local/state/ptxp/metrics.jsonl in the fixture'); return; }
  // R17 signs in on its own fixture computer: its events are in that home.
  const loginFile = join(fx.root, 'login-home/.local/state/ptxp/metrics.jsonl');
  const loginText = existsSync(loginFile) ? readFileSync(loginFile, 'utf8') : '';
  const text = readFileSync(file, 'utf8') + loginText;
  if (want('R17') && OP) emit('R16', 'login produced its event', /"op":\s*"login"/.test(loginText), loginText ? '' : 'no metrics.jsonl in the login fixture');
  const events = text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  const bad = events.filter((e) => !e || typeof e.op !== 'string' || typeof e.ms !== 'number' || typeof e.ok !== 'boolean' || !e.ts);
  emit('R16', 'every line is an event {ts, op, ms, ok, …}', !bad.length && events.length > 0, `${events.length} events, ${bad.length} malformed`);
  const ops = new Set(events.filter(Boolean).map((e: any) => e.op));
  const expect: Record<string, RegExp[]> = {
    onboard: [/^scan$/, /^upload$/, /^box\.create$/], attach: [/^attach\.connect$/, /^attach\.first_byte$/], link: [/^link\.prepare$/, /^port\.forward$/],
    fork: [/^box\.fork$/], scale: [/^box\.(fork|create)$/], resize: [/^box\.resize$/], stop: [/^box\.stop$/], start: [/^box\.start$/],
    save: [/^(save|volume\.commit|machine\.save)/], restore: [/restore/], doctor: [/^(doctor|exec)/],
  };
  for (const [cmd, res] of Object.entries(expect)) {
    if (!ran.has(cmd)) continue;
    const missing = res.filter((re) => ![...ops].some((o) => re.test(o))).map((re) => re.source);
    emit('R16', `${cmd} produced its events`, !missing.length, missing.length ? `missing ${missing.join(', ')}` : '');
  }
  // R17's login ran on the login fixture's home: its own metrics file.
  const leaks = [OP?.token && text.includes(OP.token) && 'operator token', BIN_TOKEN && text.includes(BIN_TOKEN) && 'run key', text.includes(fx.marker) && 'a fake credential', text.includes(fx.home) && 'the fixture home path', text.includes(realHome) && 'the real home path'].filter(Boolean);
  emit('R16', 'events are scrubbed (no token, secret or home path)', !leaks.length, leaks.join(', '));
  const m = await ptxp(['metrics', '--json'], { token: null });
  const mj = m.json ?? (await ptxp(['metrics', '-o', 'json'], { token: null })).json;
  const flat = JSON.stringify(mj ?? {});
  emit('R16', 'ptxp metrics --json returns percentiles', !!mj && /p50/.test(flat) && /p90/.test(flat) && /p99/.test(flat), mj ? flat.slice(0, 160) : tail(m));
}

async function r16Bench(): Promise<void> {
  if (a['skip-bench']) { skip('R16', 'ptxp bench --suite quick --boxes 2', '--skip-bench'); return; }
  const before = new Set((await sandboxes()).map((s) => s.id));
  const extra = /--from\b/.test(await help(['bench'])) ? ['--from', BOX] : /--box\b/.test(await help(['bench'])) ? ['--box', BOX] : [];
  const r = await ptxp(['bench', '--suite', 'quick', '--boxes', '2', ...extra, '-o', 'json'], { timeoutMs: 30 * 60_000 });
  emit('R16', 'ptxp bench --suite quick --boxes 2 completes', r.code === 0, r.code ? tail(r) : (r.json ? JSON.stringify(r.json).slice(0, 200) : ''), r.ms);
  const leaked = (await sandboxes()).filter((s) => !before.has(s.id) && !ours(s) && /^box-bench|^bench/.test(s.name ?? ''));
  if (leaked.length) emit('R16', 'bench boxes are on the fixture home', false, `${leaked.length} bench boxes on another home: ${leaked.map((s) => s.name).join(', ')} (left for the operator)`);
}

function leakScan(): void {
  let dlog = '';
  try { dlog = FIX ? readFileSync(join(FIX.logs, 'link-daemon.log'), 'utf8') : ''; } catch { /* no daemon */ }
  const all = transcript.join('\n') + dlog;
  const leaks: string[] = [...new Set(SECRETS)].filter((t) => t && !PRINTED.includes(t) && all.includes(t)).map((t) => (t === OP?.token ? 'operator token' : t === BIN_TOKEN ? 'run key' : 'a test key'));
  if (FIX && all.includes(FIX.marker)) leaks.push('a fake credential value');
  emit('R16', 'no secret in anything ptxp printed', !leaks.length, leaks.length ? `${leaks.join(', ')} (in ${transcript.length} streams)` : `${transcript.length} streams`);
}

// ── v1: start where you are, secrets by class, credential tools, skill, hook, size ──

const SKILL_SRC = () => readFileSync(join(REPO, 'skills/platinum-experience/SKILL.md'));
/** A value of the fixture's fake secrets in a text: never in anything ptxp prints. */
const hasMarker = (t: string) => !!FIX && t.includes(FIX.marker);

// R26: `ptxp plan` started inside a repo puts it first; in a folder of repos finds them all.
async function r26Plan(): Promise<void> {
  const fx = FIX!, repo = fx.repo!;
  await check('R26', 'plan in a repo: it moves first, new windows open in its /work path', async () => {
    const r = await ptxp(['plan', '-o', 'json'], { token: null, cwd: repo.path });
    const j = r.json ?? {};
    const first = j.repos?.[0];
    const ok = r.code === 0 && j.start_repo === repo.dest && j.first_dir === repo.dest && first?.dest === repo.dest && first?.selected === true && /here/.test(first?.reason ?? '');
    return { ok, detail: r.code ? tail(r) : { start_repo: j.start_repo ?? null, first_dir: j.first_dir ?? null, first: first ? { dest: first.dest, reason: first.reason } : null } };
  });
  await check('R26', 'plan in a subfolder of a repo: the repo moves first, the window opens in the subfolder', async () => {
    const sub = join(repo.path, '.ptxp-e2e-sub');   // empty: git never shows it
    mkdirSync(sub, { recursive: true });
    const r = await ptxp(['plan', '-o', 'json'], { token: null, cwd: sub });
    rmSync(sub, { recursive: true, force: true });
    const j = r.json ?? {};
    return { ok: r.code === 0 && j.start_repo === repo.dest && j.first_dir === `${repo.dest}/.ptxp-e2e-sub`, detail: { start_repo: j.start_repo ?? null, first_dir: j.first_dir ?? null } };
  });
  await check('R26', 'plan in a folder of repos finds the repos under it (no start repo)', async () => {
    const r = await ptxp(['plan', '-o', 'json'], { token: null, cwd: join(fx.home, 'Projects') });
    const j = r.json ?? {};
    const names = (j.repos ?? []).map((x: any) => x.name);
    return { ok: r.code === 0 && !j.start_repo && names.includes('hello-world'), detail: { repos: names, code_folder: j.code_folder } };
  });
  await check('R26', 'plan outside any repo has no start repo', async () => {
    const r = await ptxp(['plan', '-o', 'json'], { token: null });
    return { ok: r.code === 0 && !r.json?.start_repo && !r.json?.first_dir, detail: r.code ? tail(r) : '' };
  });
}

// R23: every env file by class, production-grade marked, all moving by default; --skip-prod holds them back; never a value.
async function r23Plan(): Promise<void> {
  const fx = FIX!, repo = fx.repo!;
  const r = await ptxp(['plan', '-o', 'json'], { token: null, cwd: repo.path });
  const env: any[] = r.json?.repos?.[0]?.env ?? [];
  const byFile = new Map(env.map((f) => [f.path, f]));
  await check('R23', 'plan -o json classifies every env file (dev, staging, prod)', async () => {
    const wrong = fx.env.filter((e) => byFile.get(e.file)?.class !== e.cls).map((e) => `${e.file}: ${byFile.get(e.file)?.class ?? 'missing'} (want ${e.cls})`);
    return { ok: r.code === 0 && !wrong.length, detail: wrong.length ? wrong : env.map((f) => `${f.path}=${f.class}`) };
  });
  await check('R23', 'by default everything moves (secrets all, nothing held back)', async () => {
    const files: string[] = r.json?.repos?.[0]?.env_files ?? [];
    const missing = fx.env.filter((e) => !files.includes(e.file)).map((e) => e.file);
    return { ok: r.json?.secrets === 'all' && r.json?.skip_prod === false && !(r.json?.repos?.[0]?.env_held ?? []).length && !missing.length, detail: { secrets: r.json?.secrets, missing } };
  });
  await check('R23', 'keys are listed by name and class, never a value', async () => {
    const keys = byFile.get('.env.keys')?.keys ?? [];
    const cls = Object.fromEntries(keys.map((k: any) => [k.name, k.class]));
    const ok = cls.DOTENV_PRIVATE_KEY_DEV === 'dev' && cls.DOTENV_PRIVATE_KEY_STAGING === 'staging' && cls.DOTENV_PRIVATE_KEY_PROD === 'prod' && !hasMarker(r.stdout + r.stderr);
    return { ok, detail: hasMarker(r.stdout + r.stderr) ? 'a value is in the plan output' : cls };
  });
  await check('R23', 'the plan screen marks production-grade secrets, no values', async () => {
    const t = await ptxp(['plan'], { token: null, cwd: repo.path });
    const text = t.stdout + t.stderr;
    return { ok: t.code === 0 && /production/.test(text) && /--skip-prod/.test(text) && !hasMarker(text), detail: text.split('\n').filter((l) => /env file|production/.test(l)).join(' | ').slice(0, 300) };
  });
  await check('R23', 'plan --skip-prod holds production-grade files and keys back', async () => {
    const s = await ptxp(['plan', '--skip-prod', '-o', 'json'], { token: null, cwd: repo.path });
    const rp = s.json?.repos?.[0] ?? {};
    const held = new Map((rp.env_held ?? []).map((f: any) => [f.path, (f.keys ?? []).map((k: any) => k.name)]));
    const moving = new Map((rp.env ?? []).map((f: any) => [f.path, f]));
    const keysMoving = ((moving.get('.env.keys') as any)?.keys ?? []).map((k: any) => k.name);
    const bad = [
      !held.has('.vercel/.env.production.local') && 'the production env file is not held',
      moving.has('.vercel/.env.production.local') && 'the production env file still moves',
      !(held.get('.env.keys') as string[] | undefined)?.includes('DOTENV_PRIVATE_KEY_PROD') && '.env.keys PROD key not held',
      keysMoving.includes('DOTENV_PRIVATE_KEY_PROD') && '.env.keys PROD key still moves',
      !keysMoving.includes('DOTENV_PRIVATE_KEY_DEV') && '.env.keys DEV key does not move',
      !(held.get('.env.armor') as string[] | undefined)?.includes('DOTENVX_ARMOR_TOKEN') && 'Armor token not held',
      !moving.has('.env.staging') && 'staging no longer moves',
      s.json?.skip_prod !== true && 'skip_prod not set',
      hasMarker(s.stdout + s.stderr) && 'a value in the output',
    ].filter(Boolean);
    return { ok: s.code === 0 && !bad.length, detail: bad.length ? bad : { held: [...held.keys()] } };
  });
}

// R23 on the box: the onboarding moved every env file (prod included) as a 0600 secret on the home, the repo file a link to it.
// R29: `ptxp verify` on the e2e box: every failure names a repair or an
// action; after `--fix` every check outside the repos passes; `--fix`
// repairs a broken Mac shim on its own.
async function r29Verify(): Promise<void> {
  const b = await mustBox(BOX);
  // The fixture's credentials are fake (as in R2's doctor row): the checks
  // that ask the provider are rejected by it; only those may stay red.
  const rejected = new Set(['Claude Code', 'GitHub', 'AWS', 'Codex', 'npm', 'Google Cloud', 'Supabase']);
  const boxBad = (rows: any[]) => rows.filter((x) => x.scope === 'box' && !x.ok && (!rejected.has(x.check) || /not installed|no answer/.test(String(x.detail))));
  await check('R29', 'ptxp verify -o json: a row per check, each failure with a repair or an action', async () => {
    const r = await ptxp(['verify', BOX, '-o', 'json'], { timeoutMs: 20 * 60_000 });
    const rows: any[] = r.json?.rows ?? [];
    const silent = rows.filter((x) => !x.ok && !x.action);
    return { ok: rows.length > 0 && rows.some((x) => x.scope !== 'box') && !silent.length && (r.code === 0) === !!r.json?.ok, detail: { rows: rows.length, failing: rows.filter((x) => !x.ok).map((x) => `${x.scope}/${x.check}`), without_action: silent.map((x) => x.check) } };
  });
  await check('R29', 'ptxp verify --fix: every non-repo check passes (fake fixture logins aside)', async () => {
    const r = await ptxp(['verify', BOX, '--fix', '-o', 'json'], { timeoutMs: 20 * 60_000 });
    const bad = boxBad(r.json?.rows ?? []).map((x) => `${x.check}: ${x.detail}`);
    const fixed = (r.json?.rows ?? []).filter((x: any) => (x.repaired ?? []).length).map((x: any) => `${x.check}: ${x.repaired.join('; ')}`);
    return { ok: (r.json?.rows ?? []).length > 0 && !bad.length, detail: bad.length ? bad : { rounds: r.json?.rounds, repaired: fixed } };
  });
  await check('R29', 'verify --fix repairs a removed Mac shim', async () => {
    await sh(b.id, 'rm -f /usr/local/bin/pbcopy');
    const r = await ptxp(['verify', BOX, '--fix', '-o', 'json'], { timeoutMs: 20 * 60_000 });
    const row = (r.json?.rows ?? []).find((x: any) => x.scope === 'box' && x.check === 'Mac shims');
    const back = await sh(b.id, 'test -x /usr/local/bin/pbcopy && echo yes');
    return { ok: !!row?.ok && (row.repaired ?? []).length > 0 && back.stdout.trim() === 'yes', detail: row ?? 'no Mac shims row' };
  });
}

async function r23Moved(): Promise<void> {
  const fx = FIX!, repo = fx.repo!;
  const b = await mustBox(BOX);
  const sdir = `/home/dev/.pt/secrets${repo.dest.slice('/work'.length)}`;
  await check('R23', 'every env file arrived (prod included), as a link to a 0600 secret on the home', async () => {
    const script = fx.env.map((e) => `f=${q(`${repo.dest}/${e.file}`)}; t=$(readlink "$f"); printf '%s|%s|%s\\n' "$t" "$(stat -L -c '%U %a' "$f" 2>/dev/null)" "$(sha256sum < "$f" 2>/dev/null | cut -c1-64)"`).join('; ');
    const r = await sh(b.id, script);
    const got = r.stdout.trim().split('\n');
    const bad = fx.env.map((e, i) => {
      const [t, mode, h] = (got[i] ?? '').split('|');
      const want = sha(readFileSync(join(repo.path, e.file)));
      return t !== `${sdir}/${e.file}` ? `${e.file}: not a link to the home (${t || 'plain file'})` : mode !== 'dev 600' ? `${e.file}: ${mode}` : h !== want ? `${e.file}: content differs` : '';
    }).filter(Boolean);
    return { ok: !bad.length, detail: bad.length ? bad : `${fx.env.length} files` };
  });
}

// R23: `ptxp move --skip-prod` leaves production-grade files and keys on this computer.
async function r23SkipProd(): Promise<void> {
  const fx = FIX!, sk = fx.skipRepo;
  const b = await mustBox(BOX);
  const r = await ptxp(['move', sk.path, '--box', BOX, '--skip-prod', '-o', 'json'], { timeoutMs: 10 * 60_000 });
  const row = Array.isArray(r.json) ? r.json[0] : r.json;
  const dest = row?.dest ?? '/work/other/skiprepo';
  emit('R23', 'ptxp move --skip-prod', r.code === 0 && row?.ok !== false, r.code ? tail(r) : { dest }, r.ms);
  if (r.code !== 0) return;
  await check('R23', '--skip-prod: the production file stayed here, the keys file moved without its prod key', async () => {
    const x = await sh(b.id, [
      `cd ${q(dest)} || exit 9`,
      `[ -e .vercel/.env.production.local ] && echo PRODFILE`,
      // grep -c prints 0 AND exits 1 on no match: one line each, whatever the exit.
      `n=$(grep -c '^DOTENV_PRIVATE_KEY_PROD=' .env.keys 2>/dev/null); echo "\${n:-0}"`,
      `n=$(grep -c '^DOTENVX_ARMOR_TOKEN=' .env.armor 2>/dev/null); echo "\${n:-0}"`,
      `sha256sum < .env.keys | cut -c1-64`,
      `sha256sum < .env.staging | cut -c1-64`,
    ].join('; '));
    const [l0, ...rest] = x.stdout.trim().split('\n');
    const lines2 = l0 === 'PRODFILE' ? rest : [l0, ...rest];
    const keysText = readFileSync(join(sk.path, '.env.keys'), 'utf8').split('\n').filter((l) => !l.startsWith('DOTENV_PRIVATE_KEY_PROD=')).join('\n');
    const bad = [
      x.code !== 0 && `exit ${x.code}`,
      l0 === 'PRODFILE' && '.vercel/.env.production.local moved',
      lines2[0] !== '0' && 'the PROD key moved',
      lines2[1] !== '0' && 'the Armor token moved',
      lines2[2] !== sha(keysText) && '.env.keys is not the local file without the PROD key',
      lines2[3] !== sha(readFileSync(join(sk.path, '.env.staging'))) && '.env.staging differs',
    ].filter(Boolean);
    return { ok: !bad.length, detail: bad.join(', ') };
  });
}

// R2 (credential discovery): move-file, move-secret --env/--keychain, and the box's security shim.
async function r2CredTools(): Promise<void> {
  const fx = FIX!;
  const b = await mustBox(BOX);
  // move-file: a config naming this home, as a credential.
  const kube = `apiVersion: v1\nclusters:\n- cluster:\n    certificate-authority: ${fx.home}/.kube/ca.crt\n  name: e2e\nusers:\n- name: e2e\n  user:\n    token: ${fx.marker}-kube\n`;
  mkdirSync(join(fx.home, '.kube'), { recursive: true });
  writeFileSync(join(fx.home, '.kube/config'), kube, { mode: 0o600 });
  const mf = await ptxp(['move-file', '~/.kube/config', '-o', 'json'], { timeoutMs: 120_000 });
  emit('R2', 'ptxp move-file ~/.kube/config', mf.code === 0 && mf.json?.mode === '0600', mf.code ? tail(mf) : mf.json, mf.ms);
  await check('R2', 'move-file: on the box 0600, owned by dev, home path rewritten', async () => {
    const x = await sh(b.id, `stat -c '%U %a' /home/dev/.kube/config; sha256sum < /home/dev/.kube/config | cut -c1-64`);
    const [mode, h] = x.stdout.trim().split('\n');
    const want = sha(kube.split(fx.home).join('/home/dev'));
    return { ok: mode === 'dev 600' && h === want, detail: { mode, content: h === want ? 'rewritten' : 'differs' } };
  });
  await check('R2', 'move-file refuses what only works here (outside the home)', async () => {
    const x = await ptxp(['move-file', '/etc/hosts'], { timeoutMs: 60_000 });
    return { ok: x.code !== 0, detail: tail(x).slice(0, 120) };
  });
  // move-secret --env: from the login shell (the fixture's ~/.zshrc exports it).
  const env = await ptxp(['move-secret', '--env', 'OPENAI_API_KEY', '-o', 'json'], { timeoutMs: 120_000 });
  emit('R2', 'ptxp move-secret --env OPENAI_API_KEY', env.code === 0, env.code ? tail(env) : env.json, env.ms);
  await check('R2', 'move-secret --env: box login shells export it (0600 on the home)', async () => {
    const x = await sh(b.id, `stat -c '%U %a' /home/dev/.pt/secrets/env/OPENAI_API_KEY; ${dev('printf %s "$OPENAI_API_KEY" | sha256sum | cut -c1-64')}`);
    const [mode, h] = x.stdout.trim().split('\n');
    return { ok: mode === 'dev 600' && h === sha(`${fx.marker}-shell`), detail: { mode, value: h === sha(`${fx.marker}-shell`) ? 'matches' : 'differs' } };
  });
  // move-secret --keychain: the stub `security` answers two fake items (never the real Keychain).
  const kc = fx.keychain;
  if (!mac) { skip('R2', 'move-secret --keychain', 'macOS only'); }
  else {
    const k1 = await ptxp(['move-secret', '--keychain', kc.service, '-o', 'json'], { timeoutMs: 120_000, unset: ['PTXP_NO_KEYCHAIN'] });
    emit('R2', 'ptxp move-secret --keychain <service>', k1.code === 0, k1.code ? tail(k1) : k1.json, k1.ms);
    const k2 = await ptxp(['move-secret', '--keychain', kc.acctService, '--account', kc.account, '-o', 'json'], { timeoutMs: 120_000, unset: ['PTXP_NO_KEYCHAIN'] });
    emit('R2', 'ptxp move-secret --keychain <service> --account <a>', k2.code === 0, k2.code ? tail(k2) : k2.json, k2.ms);
    await check('R2', 'the box security shim answers find-generic-password -w (with -a, and without it for a one-account service)', async () => {
      const x = await sh(b.id, dev([
        `printf %s "$(security find-generic-password -s ${q(kc.service)} -w)" | sha256sum | cut -c1-64`,
        `printf %s "$(security find-generic-password -s ${q(kc.acctService)} -a ${q(kc.account)} -w)" | sha256sum | cut -c1-64`,
        `printf %s "$(security find-generic-password -s ${q(kc.acctService)} -w)" | sha256sum | cut -c1-64`,
        `security find-generic-password -s ptxp-e2e-absent-${ID} -w >/dev/null 2>&1; echo "absent=$?"`,
      ].join('; ')));
      const [a1, a2, a3, absent] = x.stdout.trim().split('\n');
      const bad = [a1 !== sha(kc.value) && '-s service', a2 !== sha(kc.acctValue) && '-s -a', a3 !== sha(kc.acctValue) && '-s without -a (one account)', absent !== 'absent=44' && `absent → ${absent}`].filter(Boolean);
      return { ok: !bad.length, detail: bad.join(', ') };
    });
  }
  await check('R2', 'move-secret --list names every moved secret, never a value', async () => {
    const l = await ptxp(['move-secret', '--list', '-o', 'json'], { timeoutMs: 60_000 });
    const names = (Array.isArray(l.json) ? l.json : []).map((x: any) => x.name);
    const want = ['env/OPENAI_API_KEY', ...(mac ? [`keychain/${kc.service}`, `keychain/${kc.acctService}@${kc.account}`] : [])];
    const missing = want.filter((n) => !names.includes(n));
    return { ok: l.code === 0 && !missing.length && !hasMarker(l.stdout + l.stderr), detail: missing.length ? { missing, names } : names };
  });
  await check('R2', 'move-secret --rm removes one', async () => {
    const x = await ptxp(['move-secret', '--rm', 'env/OPENAI_API_KEY', '-o', 'json'], { timeoutMs: 60_000 });
    const l = await ptxp(['move-secret', '--list', '-o', 'json'], { timeoutMs: 60_000 });
    const names = (Array.isArray(l.json) ? l.json : []).map((y: any) => y.name);
    return { ok: x.code === 0 && !names.includes('env/OPENAI_API_KEY'), detail: x.code ? tail(x) : names };
  });
}

// R25 on this computer: the skill in Claude Code's and the cross-agent folder; old copies of ours removed; a user's own kept.
async function r25SkillLocal(): Promise<void> {
  const root = FIX!.root;
  const src = SKILL_SRC();
  const put = (home: string, rel: string, body: string) => { mkdirSync(dirname(join(home, rel)), { recursive: true }); writeFileSync(join(home, rel), body); };
  const a = join(root, 'skill-home-a');
  put(a, '.codex/skills/ptxp/SKILL.md', '---\nname: ptxp\n---\nold\n');
  put(a, '.pi/agent/skills/platinum-experience/SKILL.md', '---\nname: platinum-experience\n---\nold\n');
  const foreignOc = '---\nname: someone-else\n---\nmine\n';
  put(a, '.config/opencode/skills/ptxp/SKILL.md', foreignOc);
  await check('R25', 'skill install: ~/.claude/skills/ptxp and ~/.agents/skills/ptxp, real copies of the skill', async () => {
    const r = await ptxp(['skill', 'install', '-o', 'json'], { home: a, token: null });
    const bad = ['.claude/skills/ptxp/SKILL.md', '.agents/skills/ptxp/SKILL.md'].filter((p) => {
      const f = join(a, p);
      return !existsSync(f) || statSync(f).isSymbolicLink() || sha(readFileSync(f)) !== sha(src);
    });
    return { ok: r.code === 0 && !bad.length, detail: r.code ? tail(r) : bad.length ? `missing or different: ${bad.join(', ')}` : (r.json?.installed ?? []).length };
  });
  await check('R25', 'skill install removes older copies of ours (~/.codex/skills, the old name) and keeps a user\'s own', async () => {
    const bad = [
      existsSync(join(a, '.codex/skills/ptxp')) && '~/.codex/skills/ptxp still there',
      existsSync(join(a, '.pi/agent/skills/platinum-experience')) && 'the old platinum-experience copy still there',
      (!existsSync(join(a, '.config/opencode/skills/ptxp/SKILL.md')) || readFileSync(join(a, '.config/opencode/skills/ptxp/SKILL.md'), 'utf8') !== foreignOc) && 'a user\'s own skill folder was touched',
    ].filter(Boolean);
    return { ok: !bad.length, detail: bad.join(', ') };
  });
  await check('R25', 'skill install again rewrites nothing', async () => {
    const f = join(a, '.claude/skills/ptxp/SKILL.md');
    const m0 = statSync(f).mtimeMs;
    await sleep(20);
    const r = await ptxp(['skill', 'install'], { home: a, token: null });
    return { ok: r.code === 0 && statSync(f).mtimeMs === m0, detail: statSync(f).mtimeMs === m0 ? '' : 'rewritten' };
  });
  const bHome = join(root, 'skill-home-b');
  const mine = '---\nname: my-ptxp\n---\nmy own\n';
  put(bHome, '.agents/skills/ptxp/SKILL.md', mine);
  await check('R25', 'a ptxp folder whose SKILL.md is not ours is left alone', async () => {
    const r = await ptxp(['skill', 'install', '-o', 'json'], { home: bHome, token: null });
    const kept = readFileSync(join(bHome, '.agents/skills/ptxp/SKILL.md'), 'utf8') === mine;
    return { ok: r.code === 0 && kept && (r.json?.kept ?? []).length === 1 && existsSync(join(bHome, '.claude/skills/ptxp/SKILL.md')), detail: { kept: r.json?.kept?.length ?? null } };
  });
  await check('R25', 'skill uninstall removes only ours', async () => {
    const r = await ptxp(['skill', 'uninstall'], { home: bHome, token: null });
    return { ok: r.code === 0 && !existsSync(join(bHome, '.claude/skills/ptxp')) && readFileSync(join(bHome, '.agents/skills/ptxp/SKILL.md'), 'utf8') === mine, detail: tail(r).slice(0, 120) };
  });
}

// R25 on the box: skill copies on the home, the live context file, the agents' wiring, the pointer blocks.
async function r25SkillBox(): Promise<void> {
  const b = await mustBox(BOX);
  const src = sha(SKILL_SRC());
  await check('R25', 'home volume: both skill folders are the current skill; the older ~/.codex/skills copy is gone', async () => {
    const x = await sh(b.id, `for f in /home/dev/.claude/skills/ptxp/SKILL.md /home/dev/.agents/skills/ptxp/SKILL.md; do sha256sum < $f | cut -c1-64 || echo missing; done; [ -e /home/dev/.codex/skills/ptxp ] && echo OLD; true`);
    const l = x.stdout.trim().split('\n');
    const bad = [l[0] !== src && '~/.claude/skills/ptxp', l[1] !== src && '~/.agents/skills/ptxp', l.includes('OLD') && '~/.codex/skills/ptxp left'].filter(Boolean);
    return { ok: !bad.length, detail: bad.join(', ') };
  });
  await check('R25', 'context: ~/.pt/context.md → /run/pt/context.md, fresh, this box\'s facts, ≤ 6,000 chars', async () => {
    const x = await sh(b.id, `readlink /home/dev/.pt/context.md; echo $(( $(date +%s) - $(stat -c %Y /run/pt/context.md) )); python3 -c ${q(`t=open('/run/pt/context.md').read(); print(len(t)); print(int(${JSON.stringify(BOX)} in t)); print(t.splitlines()[1][:160] if len(t.splitlines()) > 1 else '')`)}`);
    const [link, age, len, named, line2] = x.stdout.trim().split('\n');
    const ok = link === '/run/pt/context.md' && Number(age) <= 45 && Number(len) > 0 && Number(len) <= 6000 && named === '1';
    return { ok, detail: { link, age_s: Number(age), chars: Number(len), names_box: named === '1', ...(named === '1' ? {} : { line2 }) } };
  });
  await check('R25', 'Claude Code managed SessionStart hook and opencode instructions print the context', async () => {
    const x = await sh(b.id, `python3 -c ${q(`import json
m=json.load(open('/etc/claude-code/managed-settings.d/ptxp.json'))
cmd=m['hooks']['SessionStart'][0]['hooks'][0]['command']
o=json.load(open('/etc/opencode/opencode.json'))
print(int('context.md' in cmd), int('~/.pt/context.md' in o.get('instructions',[])))`)}`);
    return { ok: x.code === 0 && x.stdout.trim() === '1 1', detail: x.code ? x.stderr.slice(-160) : x.stdout.trim() };
  });
  await check('R25', 'Codex and pi: one pointer block in their AGENTS.md, the user\'s text kept', async () => {
    const x = await sh(b.id, `for f in /home/dev/.codex/AGENTS.md /home/dev/.pi/agent/AGENTS.md; do n=$(grep -c '<!-- >>> ptxp >>> -->' $f 2>/dev/null); printf '%s ' "\${n:-0}"; done; n=$(grep -c 'codex e2e' /home/dev/.codex/AGENTS.md 2>/dev/null); echo "\${n:-0}"`);
    const [codex, pi, kept] = x.stdout.trim().split(/\s+/);
    const ok = codex === '1' && pi === '1' && kept === '1';
    const head = ok ? '' : (await sh(b.id, 'head -c 160 /home/dev/.codex/AGENTS.md; echo; echo ---; ls -la /home/dev/.codex/ | head -20')).stdout;
    return { ok, detail: { codex, pi, user_text: kept, ...(ok ? {} : { head }) } };
  });
  await check('R25', 'ptxp skill check --only context passes on the box', async () => {
    const x = await sh(b.id, dev('ptxp skill check --only context -o json'), 60_000);
    let j: any = null; try { j = JSON.parse(x.stdout); } catch { /* text */ }
    return { ok: x.code === 0 && j?.ok === true, detail: (j?.checks ?? []).filter((c: any) => !c.ok).map((c: any) => `${c.what}: ${c.detail}`).join('; ') || x.stderr.slice(-160) };
  });
}

// R8 (the shell hook): install replaces an older block wherever and under whatever marker; ZDOTDIR; bash profiles.
async function r8HookReplace(): Promise<void> {
  const h = join(FIX!.root, 'hook-home');
  mkdirSync(h, { recursive: true });
  const user = '# user init\nexport FOO=1\nalias k=kubectl\n';
  writeFileSync(join(h, '.zshrc'), `${user}\n# >>> ptxp >>>\necho old-ptxp-block\n# <<< ptxp <<<\n\n# >>> pt box >>>\necho older\n# <<< pt box <<<\n`);
  writeFileSync(join(h, '.bash_profile'), '# my bash profile\n');
  const realBin = spawnSync('realpath', [BIN], { encoding: 'utf8' }).stdout.trim() || BIN;
  const BEGIN = '# >>> platinum experience >>>';
  const count = (t: string, s: string) => t.split(s).length - 1;
  const legacy = /# >>> (ptxp|pt box|platinum-experience) >>>/;
  const r = await ptxp(['hook', 'install'], { home: h, token: null, extra: { SHELL: '/bin/bash' } });
  await check('R8', 'hook install: one block at the top of ~/.zshrc, older blocks under old markers replaced, user init kept', async () => {
    const z = readFileSync(join(h, '.zshrc'), 'utf8');
    const bad = [r.code !== 0 && `exit ${r.code}`, !z.startsWith(BEGIN) && 'not at the top', count(z, BEGIN) !== 1 && `${count(z, BEGIN)} blocks`, legacy.test(z) && 'an old block left', /old-ptxp-block|echo older/.test(z) && 'old block body left',
      !z.includes(user.trim()) && 'user init changed', !z.includes(`__ptxp='${realBin}'`) && 'ptxp not named by its absolute path', !z.includes('--cwd "$PWD"') && 'no --cwd'].filter(Boolean);
    return { ok: !bad.length, detail: bad.join(', ') };
  });
  await check('R8', 'hook install (bash): ~/.bashrc and the existing ~/.bash_profile get it; no profile created', async () => {
    const bp = readFileSync(join(h, '.bash_profile'), 'utf8');
    const br = existsSync(join(h, '.bashrc')) ? readFileSync(join(h, '.bashrc'), 'utf8') : '';
    const bad = [!bp.startsWith(BEGIN) && '.bash_profile', !bp.includes('# my bash profile') && '.bash_profile text lost', !br.includes(BEGIN) && '.bashrc', existsSync(join(h, '.bash_login')) && '.bash_login created'].filter(Boolean);
    return { ok: !bad.length, detail: bad.join(', ') };
  });
  await check('R8', 'hook install with ZDOTDIR: the block goes to $ZDOTDIR/.zshrc and the stale one in ~/.zshrc goes', async () => {
    const zd = join(h, 'zdot');
    mkdirSync(zd, { recursive: true });
    writeFileSync(join(zd, '.zshrc'), '# zdot init\n');
    const x = await ptxp(['hook', 'install'], { home: h, token: null, extra: { SHELL: '/bin/zsh', ZDOTDIR: zd } });
    const zz = readFileSync(join(zd, '.zshrc'), 'utf8'), z = readFileSync(join(h, '.zshrc'), 'utf8');
    const st = await ptxp(['hook', 'status'], { home: h, token: null, extra: { SHELL: '/bin/zsh', ZDOTDIR: zd } });
    const bad = [x.code !== 0 && `exit ${x.code}`, !zz.startsWith(BEGIN) && '$ZDOTDIR/.zshrc has no block at the top', !zz.includes('# zdot init') && 'zdot text lost', z.includes(BEGIN) && '~/.zshrc still has one', !z.includes(user.trim()) && 'user init changed', !/on/.test(tail(st)) && `status: ${tail(st)}`].filter(Boolean);
    return { ok: !bad.length, detail: bad.join(', ') };
  });
  await check('R8', 'hook uninstall removes every block, user text intact', async () => {
    const zd = join(h, 'zdot');
    const x = await ptxp(['hook', 'uninstall'], { home: h, token: null, extra: { SHELL: '/bin/bash', ZDOTDIR: zd } });
    const files = ['.zshrc', 'zdot/.zshrc', '.bashrc', '.bash_profile'].map((f) => [f, existsSync(join(h, f)) ? readFileSync(join(h, f), 'utf8') : ''] as const);
    const left = files.filter(([, t]) => t.includes(BEGIN) || legacy.test(t)).map(([f]) => f);
    const z = files[0][1];
    return { ok: x.code === 0 && !left.length && z.includes(user.trim()) && files[3][1].includes('# my bash profile'), detail: left.length ? `blocks left in ${left.join(', ')}` : '' };
  });
}

// R28: a new box with no --cpu/--ram is the org's largest (the tier's per-box cap, at most 16c/32g).
async function r28DefaultSize(): Promise<void> {
  const tier = await api('GET', '/v1/billing/tier').catch(() => null);
  const quota = tier?.limits?.maxCpu ? null : await api('GET', '/v1/auth/orgs/quota').catch(() => null);
  const lim = tier?.limits?.maxCpu ? tier.limits : quota?.perSandbox;
  const want = lim?.maxCpu ? { cpu: Math.min(lim.maxCpu, 16), ram_mb: Math.min(lim.maxRamMb, 32768) } : { cpu: 4, ram_mb: 8192 };
  const D = `${BOX}-d`;
  const r = await ptxp(['up', D], { timeoutMs: 10 * 60_000 });
  emit('R28', `ptxp up ${D} (no size given)`, r.code === 0, r.code ? tail(r) : '', r.ms);
  if (r.code === 0) {
    await check('R28', 'the default size is the tier\'s largest box (≤ 16c/32g)', async () => {
      const b = await mustBox(D);
      return { ok: b.cpu === want.cpu && b.ram_mb === want.ram_mb, detail: { got: { cpu: b.cpu, ram_mb: b.ram_mb }, want, from: tier?.limits?.maxCpu ? 'tier' : quota ? 'quota' : 'fallback' } };
    });
  }
  const rm = await ptxp(['rm', D, '--yes'], { timeoutMs: 5 * 60_000 });
  if (rm.code !== 0) log(`rm ${D}: ${tail(rm)} (cleanup deletes it)`);
}


// ── v2: the volume computer (stale-mount guard, autopilot, distributed context, skill per agent) ──

// R25: per-agent and per-project installs on a fixture computer (no live box).
async function r25SkillAgents(): Promise<void> {
  const root = FIX!.root;
  const src = sha(SKILL_SRC());
  const h = join(root, 'skill-home-agents');
  mkdirSync(h, { recursive: true });
  await check('R25', 'skill install --agent codex: only ~/.agents/skills/ptxp, no instruction file touched on the computer', async () => {
    const r = await ptxp(['skill', 'install', '--agent', 'codex', '-o', 'json'], { home: h, token: null });
    const a = join(h, '.agents/skills/ptxp/SKILL.md');
    const bad = [!existsSync(a) && 'no ~/.agents copy', existsSync(a) && sha(readFileSync(a)) !== src && '~/.agents copy differs', existsSync(join(h, '.claude/skills/ptxp')) && 'a Claude copy was made', existsSync(join(h, '.codex/AGENTS.md')) && '~/.codex/AGENTS.md written on the computer'].filter(Boolean);
    return { ok: r.code === 0 && !bad.length, detail: r.code ? tail(r) : bad.join(', ') };
  });
  await check('R25', 'skill install --agent claude adds the Claude copy', async () => {
    const r = await ptxp(['skill', 'install', '--agent', 'claude', '-o', 'json'], { home: h, token: null });
    const f = join(h, '.claude/skills/ptxp/SKILL.md');
    return { ok: r.code === 0 && existsSync(f) && sha(readFileSync(f)) === src, detail: r.code ? tail(r) : '' };
  });
  // A repository with a linked worktree: the skill in the project, never committed.
  const repo = join(root, 'skill-repo'), wt = join(root, 'skill-repo-wt');
  const g = (cwd: string, args: string[]) => spawnSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@e2e.invalid', ...args], { cwd, encoding: 'utf8' });
  mkdirSync(repo, { recursive: true });
  g(repo, ['init', '-q']); writeFileSync(join(repo, 'README.md'), 'x\n'); g(repo, ['add', '.']); g(repo, ['commit', '-qm', 'init']);
  g(repo, ['worktree', 'add', '-q', wt]);
  await check('R25', 'skill install --project: .claude and .agents copies, listed in info/exclude, git status clean', async () => {
    const r = await ptxp(['skill', 'install', '--project', repo, '-o', 'json'], { home: h, token: null });
    const ex = readFileSync(join(repo, '.git/info/exclude'), 'utf8');
    const st = g(repo, ['status', '--porcelain']).stdout.trim();
    const bad = [!existsSync(join(repo, '.claude/skills/ptxp/SKILL.md')) && 'no .claude copy', !existsSync(join(repo, '.agents/skills/ptxp/SKILL.md')) && 'no .agents copy',
      !(ex.includes('/.claude/skills/ptxp/') && ex.includes('/.agents/skills/ptxp/')) && 'exclude lines missing', existsSync(join(repo, '.gitignore')) && '.gitignore written', st && `git status: ${st}`].filter(Boolean);
    return { ok: r.code === 0 && !bad.length, detail: r.code ? tail(r) : bad.join(', ') };
  });
  await check('R25', 'skill install --project <worktree> --agent pi: excluded through the clone\'s common exclude', async () => {
    const r = await ptxp(['skill', 'install', '--project', wt, '--agent', 'pi', '-o', 'json'], { home: h, token: null });
    const st = g(wt, ['status', '--porcelain']).stdout.trim();
    return { ok: r.code === 0 && existsSync(join(wt, '.agents/skills/ptxp/SKILL.md')) && !existsSync(join(wt, '.claude/skills/ptxp')) && !st, detail: r.code ? tail(r) : st };
  });
  await check('R25', 'skill uninstall --project: folders and exclude lines gone, nothing else', async () => {
    const r = await ptxp(['skill', 'uninstall', '--project', repo, '-o', 'json'], { home: h, token: null });
    const ex = readFileSync(join(repo, '.git/info/exclude'), 'utf8');
    const bad = [existsSync(join(repo, '.claude/skills/ptxp')) && '.claude copy left', existsSync(join(repo, '.agents/skills/ptxp')) && '.agents copy left', ex.includes('ptxp') && 'exclude lines left',
      (existsSync(join(repo, '.claude')) || existsSync(join(repo, '.agents'))) && 'empty .claude/.agents folders left', !existsSync(join(repo, 'README.md')) && 'README gone'].filter(Boolean);
    return { ok: r.code === 0 && (r.json?.removed ?? []).length === 2 && !bad.length, detail: r.code ? tail(r) : bad.length ? bad.join(', ') : { removed: r.json?.removed?.length ?? null } };
  });
}

// R24: the autopilot's policy file and commands (no live box: PT_LINK=0, no token).
async function r24AutopilotLocal(): Promise<void> {
  const h = join(FIX!.root, 'autopilot-home');
  mkdirSync(h, { recursive: true });
  const o = { home: h, token: null, extra: { PT_LINK: '0' } } as const;
  const toml = () => { try { return readFileSync(join(h, '.config/platinum/ptxp.toml'), 'utf8'); } catch { return ''; } };
  await check('R24', 'autopilot is off by default, with the documented limits', async () => {
    const r = await ptxp(['autopilot', 'status', '-o', 'json'], o);
    const c = r.json?.config ?? {};
    const want = { enabled: false, max_boxes: 4, max_hourly_usd: 3, idle_stop_minutes: 20, ask_above_usd: 0.5, agents_per_box: 3 };
    const diff = Object.entries(want).filter(([k, v]) => c[k] !== v).map(([k, v]) => `${k}=${c[k]} (want ${v})`);
    return { ok: r.code === 0 && !diff.length, detail: r.code ? tail(r) : diff.join(', ') };
  });
  await check('R24', 'autopilot set writes [autopilot] in ptxp.toml and status reads it back', async () => {
    const sets: Array<[string, string]> = [['max-boxes', '2'], ['max-hourly-usd', '1.25'], ['idle-stop-minutes', '45'], ['ask-above-usd', '0'], ['agents-per-box', '1']];
    for (const [k, v] of sets) { const r = await ptxp(['autopilot', 'set', k, v], o); if (r.code) return { ok: false, detail: `${k}: ${tail(r)}` }; }
    const c = (await ptxp(['autopilot', 'status', '-o', 'json'], o)).json?.config ?? {};
    const t = toml();
    const ok = c.max_boxes === 2 && c.max_hourly_usd === 1.25 && c.idle_stop_minutes === 45 && c.ask_above_usd === 0 && c.agents_per_box === 1 && /^\[autopilot\]/m.test(t);
    return { ok, detail: ok ? '' : { config: c, toml: t.slice(0, 200) } };
  });
  await check('R24', 'autopilot set refuses an unknown key and a bad value (exit 2), the file unchanged', async () => {
    const before = toml();
    const a1 = await ptxp(['autopilot', 'set', 'max-cows', '3'], o);
    const a2 = await ptxp(['autopilot', 'set', 'max-boxes', 'many'], o);
    const a3 = await ptxp(['autopilot', 'set', 'max-hourly-usd', '-1'], o);
    return { ok: a1.code === 2 && a2.code === 2 && a3.code === 2 && toml() === before, detail: { codes: [a1.code, a2.code, a3.code] } };
  });
  await check('R24', 'autopilot on / off toggle enabled (and record autopilot.decision)', async () => {
    const on = await ptxp(['autopilot', 'on', '-o', 'json'], o);
    const off = await ptxp(['autopilot', 'off', '-o', 'json'], o);
    let ev = '';
    try { ev = readFileSync(join(h, '.local/state/ptxp/metrics.jsonl'), 'utf8'); } catch { /* none */ }
    const acts = ev.split('\n').filter((l) => l.includes('"autopilot.decision"')).length;
    return { ok: on.json?.config?.enabled === true && off.json?.config?.enabled === false && acts >= 2, detail: { on: on.json?.config?.enabled, off: off.json?.config?.enabled, events: acts } };
  });
}

// R4: the stale-mount guard. Files uploaded through the API while the box
// mounts the home (a shell holding the home open, so a plain pull is refused
// busy); verify sees the mount behind, verify --fix brings it to the head,
// the box sees every file and its next commit keeps them.
async function r4FreshGuard(): Promise<void> {
  const b = await mustBox(BOX);
  const N = 24;
  const nonce = randomBytes(3).toString('hex');
  const dir = `/.pt/e2e-fresh-${nonce}`;
  const row = (r: Run) => (r.json?.rows ?? []).find((x: any) => x.check === 'Home mounts current');
  await check('R4', 'verify: "Home mounts current" passes after onboarding', async () => {
    const r = await ptxp(['verify', BOX, '-o', 'json'], { timeoutMs: 20 * 60_000 });
    const x = row(r);
    return { ok: !!x?.ok, detail: x ?? `no row (${tail(r)})` };
  });
  // A process with its cwd in the home: the host refuses a pull with volume_busy.
  await api('POST', `/v1/sandboxes/${b.id}/processes`, { body: { cmd: ['sh', '-c', `cd /home/dev && exec sleep 600`], timeout_ms: 700_000 }, tries: 2 });
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    const u = new URL(`${API}/v1/volumes/${HOMEVOL}/files/content`);
    u.searchParams.set('path', `${dir}/f${i}.txt`); u.searchParams.set('overwrite', 'true');
    // An overwrite of the same bytes is safe to send again (a 429/5xx is the platform's, not the guard's).
    for (let t = 0; ; t++) {
      const res = await fetch(u, { method: 'PUT', headers: { authorization: `Bearer ${OP!.token}`, 'content-type': 'application/octet-stream', 'user-agent': 'ptxp-e2e' }, body: `uploaded ${i} ${nonce}\n` });
      if (res.ok) break;
      if ((res.status === 429 || res.status >= 500) && t < 4) { await sleep(1500 * (t + 1)); continue; }
      throw new Error(`upload ${i}: ${res.status} ${(await res.text()).slice(0, 160)}`);
    }
  }
  const upMs = performance.now() - t0;
  await check('R4', `verify sees the box's home mount behind the head after ${N} API uploads`, async () => {
    const r = await ptxp(['verify', BOX, '-o', 'json'], { timeoutMs: 20 * 60_000 });
    const x = row(r);
    return { ok: !!x && x.ok === false && /behind the head/.test(String(x.detail)), detail: x ?? `no row (${tail(r)})`, ms: r.ms };
  });
  const fixT = performance.now();
  const fx = await ptxp(['verify', BOX, '--fix', '-o', 'json'], { timeoutMs: 20 * 60_000 });
  const fixedMs = performance.now() - fixT;
  await check('R4', 'verify --fix brings the mount to the head (refreshed in place under an open file)', async () => {
    const x = row(fx);
    return { ok: !!x?.ok, detail: { row: x, uploads_ms: Math.round(upMs) }, ms: fixedMs };
  });
  await check('R4', 'the box sees every uploaded file', async () => {
    const seen = await until(async () => Number((await sh(b.id, `ls /home/dev${dir} 2>/dev/null | wc -l`, 10_000)).stdout.trim()) === N, 30_000, 1000);
    const n = (await sh(b.id, `ls /home/dev${dir} 2>/dev/null | wc -l`)).stdout.trim();
    return { ok: seen !== null, detail: `${n} of ${N}` };
  });
  await check('R4', 'the box\'s next commit keeps the uploads (nothing deleted at the head)', async () => {
    // As root: files uploaded through the API arrive root's until a chown (onboarding's own-home step).
    const w = await sh(b.id, `echo box ${nonce} > /home/dev${dir}/from-box.txt && sync`);
    if (w.code) return { ok: false, detail: `the box could not write: ${w.stderr.slice(-160)}` };
    // The box's write is committed through its mount; then the head is read.
    const at = await until(async () => {
      const r: Response = await api('GET', `/v1/volumes/${HOMEVOL}/files/content`, { query: { path: `${dir}/from-box.txt` }, raw: true });
      return r.ok && (await r.text()).includes(nonce);
    }, 120_000, 2000);
    const ls = await api('GET', `/v1/volumes/${HOMEVOL}/files`, { query: { path: dir, limit: 1000 } }).catch(() => null);
    const names = (ls?.entries ?? []).map((e: any) => String(e.path ?? '').split('/').pop());
    const up = names.filter((n: string) => /^f\d+\.txt$/.test(n)).length;
    return { ok: at !== null && up === N, detail: { box_write_at_head: at !== null, uploads_at_head: up } };
  });
  await check('R4', 'each repair is a mount.fresh event (busy: pull, then refresh)', async () => {
    let t = '';
    try { t = readFileSync(join(FIX!.home, '.local/state/ptxp/metrics.jsonl'), 'utf8'); } catch { /* none */ }
    const ev = t.split('\n').filter((l) => l.includes('"mount.fresh"')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const last = ev[ev.length - 1];
    const repairs = JSON.stringify(last ?? {});
    return { ok: !!last && last.ok === true && /pull/.test(String(last.attrs?.repairs ?? '')), detail: last ? { repairs: last.attrs?.repairs, after: last.attrs?.after, unseen: last.attrs?.unseen } : 'no mount.fresh event' };
  });
  await sh(b.id, `pkill -f 'sleep 600' ; rm -rf /home/dev${dir}`).catch(() => {});
}

/** Starts a long-lived process on a box (a managed process, so it outlives the exec). */
async function keepOn(id: string, script: string, ms = 900_000): Promise<void> {
  await api('POST', `/v1/sandboxes/${id}/processes`, { body: { cmd: ['sh', '-c', script], timeout_ms: ms }, tries: 2 });
}

// R24 + R25 while `<box>-1` and `<box>-2` run on the home: the autopilot's
// reading of every box, a scale for agents asked from a box over the link,
// the question to the person, and the distributed context on each box.
async function r24Fleet(): Promise<void> {
  const fx = FIX!;
  const B1 = `${BOX}-1`, B2 = `${BOX}-2`;
  const [b0, b1, b2] = await Promise.all([mustBox(BOX), mustBox(B1), mustBox(B2)]);
  // A coding agent on -1 (a process named claude), nothing on -2.
  await sh(b1.id, 'cp /bin/sleep /tmp/claude');
  await keepOn(b1.id, 'exec /tmp/claude 900');
  await check('R24', 'autopilot status reads every box: the agent on -1, nothing on -2', async () => {
    let last: any = null;
    const got = await until(async () => {
      const r = await ptxp(['autopilot', 'status', '-o', 'json'], { timeoutMs: 90_000 });
      last = r.json;
      const v = (n: string) => (r.json?.boxes ?? []).find((x: any) => x.name === n);
      return v(B1)?.reading?.agents?.claude === 1 && v(B2)?.reading && !Object.keys(v(B2).reading.agents ?? {}).length;
    }, 120_000, 5000);
    const brief = (last?.boxes ?? []).map((x: any) => ({ name: x.name, running: x.running, agents: x.reading?.agents, attached: x.reading?.attached }));
    return { ok: got !== null, detail: brief };
  });
  await check('R24', 'a look never stops a box: status "now" never stops main or the box with an agent', async () => {
    const r = await ptxp(['autopilot', 'status', '-o', 'json'], { timeoutMs: 90_000 });
    const stops = (r.json?.now ?? []).filter((d: any) => /stop/.test(String(d.action ?? '')) && [BOX, B1].includes(d.box ?? d.name));
    return { ok: r.code === 0 && !stops.length, detail: { now: r.json?.now } };
  });
  // Budget: as many boxes as run now, so only an idle running box can be granted.
  const set = async (k: string, v: string) => { const r = await ptxp(['autopilot', 'set', k, v], { token: null }); if (r.code) throw new Error(`autopilot set ${k}: ${tail(r)}`); };
  await set('max-boxes', '3'); await set('ask-above-usd', '0'); await set('max-hourly-usd', '50');
  const scaleFrom = async (n: number) => {
    const x = await sh(b0.id, dev(`ptxp scale --for-agent ${n} --reason e2e-${ID} -o json`), 240_000);
    let j: any = null; try { j = JSON.parse(x.stdout); } catch { /* text */ }
    return { x, j };
  };
  await check('R24', 'ptxp scale --for-agent 2 from the box: over the link, the idle box granted, the second refused by max-boxes', async () => {
    let r: { x: Exec; j: any } | null = null;
    // -2 is idle once its boot load has passed (load per CPU < 0.15).
    const got = await until(async () => { r = await scaleFrom(2); return (r.j?.boxes ?? []).some((x: any) => x.name === B2 && x.how === 'idle' && x.ok); }, 300_000, 15_000);
    const j = r!?.j;
    if (got === null && !j) {
      const d = await sh(b0.id, 'ls -l /tmp/pt-link-1000.sock 2>&1; pgrep -af "ptxp (agent|link)" | head -4; tail -n 6 /tmp/pt-link.log 2>&1');
      return { ok: false, detail: { err: (r!?.x.stderr ?? '').slice(-200), box: d.stdout.slice(-700), daemon: daemonLog(6) } };
    }
    const ok = got !== null && j?.plan?.refused === 1 && /max 3 boxes/.test(String(j?.plan?.why)) && j?.declined === false && !(j?.boxes ?? []).some((x: any) => x.name === B1 || x.name === BOX);
    return { ok, detail: j ? { boxes: j.boxes?.map((x: any) => `${x.name}:${x.how}:${x.ok}`), refused: j.plan?.refused, why: j.plan?.why, asked: j.plan?.ask } : (r!?.x.stderr ?? '').slice(-200) };
  });
  // The question: -2 asleep, a scale would start it; the person says no.
  await check('R24', 'a scale that adds spend asks the person on the computer; a no grants nothing', async () => {
    const st = await ptxp(['stop', B2], { timeoutMs: 5 * 60_000 });
    if (st.code) return { ok: false, detail: `stop ${B2}: ${tail(st)}` };
    await waitState(b2.id, 'stopped', 180_000).catch(() => null);
    await set('max-boxes', '4');
    writeFileSync(join(fx.logs, 'ask-answer'), '1');
    const { x, j } = await scaleFrom(1);
    let asks = ''; try { asks = readFileSync(join(fx.logs, 'asks.log'), 'utf8'); } catch { /* none */ }
    const still = await box(B2);
    const ok = j?.declined === true && (j?.boxes ?? []).length === 0 && asks.includes(B2) && asks.includes(`e2e-${ID}`) && still?.state !== 'running' && x.code !== 0;
    return { ok, detail: { declined: j?.declined, asked: asks.trim().split('\n').pop()?.slice(0, 160), b2: still?.state, exit: x.code } };
  });
  await check('R24', 'every scale decision is an autopilot.decision event', async () => {
    let t = ''; try { t = readFileSync(join(fx.home, '.local/state/ptxp/metrics.jsonl'), 'utf8'); } catch { /* none */ }
    const ev = t.split('\n').filter((l) => l.includes('"autopilot.decision"'));
    const scale = ev.filter((l) => l.includes('"scale"')).length, grant = ev.filter((l) => l.includes('"grant"')).length;
    return { ok: scale >= 2 && grant >= 1, detail: { scale, grant } };
  });
  await set('max-boxes', '4'); await set('ask-above-usd', '0.5'); await set('max-hourly-usd', '3');
  // The agent process still runs on -1 (a managed process can be reaped): the context checks need it.
  const alive = (await sh(b1.id, 'pgrep -x claude >/dev/null && echo up || echo gone')).stdout.trim();
  if (alive !== 'up') { log(`R25: the agent on ${B1} was ${alive}; started again`); await keepOn(b1.id, 'exec /tmp/claude 900'); }
  // The distributed context, on the box with the agent and on main.
  await check('R25', 'context on -1: this box\'s agent, the other boxes on the home, the state model and where work runs', async () => {
    let t = '';
    const got = await until(async () => {
      t = (await sh(b1.id, 'cat /run/pt/context.md', 10_000)).stdout;
      return /Agents running here: claude 1/.test(t) && t.includes(`\`${BOX}\``);
    }, 120_000, 5000);
    const need = ['one distributed computer', '## State: one computer made of volumes', 'the home volume, shared live by every box', '## Every box on this home', '## Where work runs', 'ptxp scale --for-agent N'];
    const miss = need.filter((n) => !t.includes(n));
    const why = got === null ? (await sh(b1.id, `pgrep -ax claude; ls -l /proc/$(pgrep -x claude | head -1)/exe 2>&1; pgrep -af 'ptxp agent' | head -2`)).stdout.slice(0, 300) : '';
    return { ok: got !== null && !miss.length && t.length <= 6000, detail: miss.length ? { missing: miss } : got === null ? { boxes: t.split('## Every box on this home')[1]?.split('\n## ')[0]?.slice(0, 400), procs: why, alive } : { chars: t.length } };
  });
  await check('R25', 'context on main lists -1 with its agent (from its report on the home)', async () => {
    let line = '';
    const got = await until(async () => {
      const t = (await sh(b0.id, 'cat /run/pt/context.md', 10_000)).stdout;
      line = t.split('\n').find((l) => l.includes(`\`${B1}\``)) ?? '';
      return /claude 1/.test(line);
    }, 240_000, 5000);
    return { ok: got !== null, detail: line.slice(0, 200) || 'no line for -1' };
  });
  await check('R25', 'box reports on the home hold numbers only (no command line, no secret)', async () => {
    const x = await sh(b0.id, `cat /home/dev/.pt/boxes/${B1}.json 2>/dev/null`);
    let j: any = null; try { j = JSON.parse(x.stdout); } catch { /* none */ }
    const flat = x.stdout;
    const leaks = [flat.includes('/tmp/claude') && 'a command line', flat.includes(fx.marker) && 'a fake credential', flat.includes(fx.ghToken) && 'the gh token', BIN_TOKEN && flat.includes(BIN_TOKEN) && 'the run key'].filter(Boolean);
    return { ok: !!j && j.name === B1 && j.agents?.claude === 1 && !leaks.length, detail: leaks.length ? leaks.join(', ') : j ? Object.keys(j).join(',') : 'no report' };
  });
  await check('R25', 'no secret reaches any box context', async () => {
    const all = (await Promise.all([b0, b1].map((b) => sh(b.id, 'cat /run/pt/context.md', 10_000)))).map((x) => x.stdout).join('\n');
    const leaks = [all.includes(fx.marker) && 'a fake credential', all.includes(fx.ghToken) && 'the gh token', BIN_TOKEN && all.includes(BIN_TOKEN) && 'the run key', OP && all.includes(OP.token) && 'the operator token', /pt_live_[a-z0-9]{8,}/.test(all) && 'a Platinum key'].filter(Boolean);
    // PTXP_E2E_CONTEXT_OUT=<dir>: keep both boxes' contexts (scrubbed, and only when nothing leaked) for the spec.
    const out = process.env.PTXP_E2E_CONTEXT_OUT;
    if (out && !leaks.length) { mkdirSync(out, { recursive: true }); writeFileSync(join(out, 'context-main.md'), scrub((await sh(b0.id, 'cat /run/pt/context.md', 10_000)).stdout)); writeFileSync(join(out, 'context-1.md'), scrub((await sh(b1.id, 'cat /run/pt/context.md', 10_000)).stdout)); }
    return { ok: !leaks.length && all.length > 0, detail: leaks.join(', ') };
  });
  await sh(b1.id, `pkill -x claude; rm -f /tmp/claude`).catch(() => {});
}

// ── cleanup ──────────────────────────────────────────────────────────────────

async function cleanup(): Promise<void> {
  if (daemon && daemon.exitCode === null) { daemon.kill('SIGTERM'); await sleep(300); if (daemon.exitCode === null) daemon.kill('SIGKILL'); }
  // ptxp attach starts its own detached link daemon (then ours exits: "already
  // running"); every daemon of this run's boxes goes, by the pid files.
  if (FIX) {
    const dir = join(FIX.home, '.config/platinum');
    let names: string[] = [];
    try { names = readdirSync(dir).filter((n: string) => /^link-.*\.pid$/.test(n)); } catch { /* none */ }
    for (const n of names) {
      const pid = Number(readFileSync(join(dir, n), 'utf8').trim());
      if (pid > 1) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
    }
    if (names.length) await sleep(300);
    spawnSync('pkill', ['-f', `${BIN} link ${BOX}`]);
  }
  if (DRY || !OP) return;
  if (a.keep) { log(`--keep: left ${HOMEVOL}, boxes ${BOX}*, keys e2e-${ID}*`); return; }
  log('cleanup');
  // The box key onboarding minted lives on the home volume: revoke it by prefix.
  try {
    const cred = await api('GET', `/v1/volumes/${HOMEVOL}/files/content`, { query: { path: '/.config/platinum/credentials' }, raw: true }).then((r: Response) => (r.ok ? r.text() : ''));
    for (const m of cred.matchAll(/(pt_live_[a-z0-9]+)_[a-z0-9]+/g)) { boxKeyPrefixes.push(m[1]); SECRETS.push(m[0]); }
  } catch { /* no home */ }
  const mine = (await sandboxes().catch(() => [])).filter(ours);
  await Promise.allSettled(mine.map((s) => api('DELETE', `/v1/sandboxes/${s.id}`)));
  for (let i = 0; i < 90; i++) {
    const left = (await sandboxes().catch(() => [])).filter(ours);
    if (!left.length) break;
    await sleep(2000);
  }
  const vols = rowsOf(await api('GET', '/v1/volumes', { query: { limit: 200, q: `e2e-${ID}` } }).catch(() => [])).map((v: any) => v.name as string);
  // Org-level names (ptxp-machine, ptxp-metrics) are never deleted here: another
  // client may own them. One that appeared during the run is reported instead.
  for (const n of ['ptxp-machine', 'ptxp-metrics']) {
    if (!preexisting.has(n) && await api('GET', `/v1/volumes/${n}`).catch(() => null)) emit('R0', `org volume ${n} appeared during the run`, false, 'left in place: check whether this run created it');
  }
  for (const v of [...new Set([HOMEVOL, MACHINEVOL, METRICSVOL, ...vols.filter((n) => n.includes(`e2e-${ID}`))])]) {
    for (let i = 0; i < 30; i++) {
      try { await api('DELETE', `/v1/volumes/${v}`, { query: { missing_ok: 1 } }); break; }
      catch (e: any) { if (e.status !== 409) { log(`volume ${v}: ${e.message}`); break; } await sleep(3000); }
    }
  }
  const keys = rowsOf(await api('GET', '/v1/auth/api-keys').catch(() => []));
  for (const k of keys) {
    if (k.revokedAt) continue;
    if (mintedKeys.includes(k.id) || boxKeyPrefixes.includes(k.prefix) || String(k.name ?? '').includes(`e2e-${ID}`)) {
      await api('DELETE', `/v1/auth/api-keys/${k.id}`).catch((e) => log(`key ${k.id}: ${e.message}`));
    }
  }
}

// ── report ───────────────────────────────────────────────────────────────────

function report(): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const out = resolve(REPO, a.out!);
  mkdirSync(out, { recursive: true });
  for (const b of budgets) emit('R15', `budget: ${b.step}`, b.ok !== false, `${b.value === null ? 'not measured' : fmtMs(b.value)} · budget ${b.limit}${b.detail ? ' · ' + b.detail : ''}`, b.value ?? 0, b.ok === null && b.value === null);
  const all = rows.filter((r) => !r.skipped);
  const p = all.filter((r) => r.ok).length, f = all.length - p;
  const meta = { at: new Date().toISOString(), api: API, run: ID, home: HOMEVOL, box: BOX, bin: BIN.replace(REPO + '/', ''), dry: DRY, only: a.only ?? null, total_ms: Date.now() - T0 };
  writeFileSync(join(out, `e2e-${stamp}.json`), scrub(JSON.stringify({ meta, rows, budgets }, null, 2)));
  const reqs = [...new Set(rows.map((r) => r.req))];
  const md = [
    `# PTXP E2E — ${meta.at}`, '',
    `API ${meta.api} · run \`${ID}\` · home \`${HOMEVOL}\` · box \`${BOX}\` · binary \`${meta.bin}\`${DRY ? ' · **dry run**' : ''} · ${fmtMs(meta.total_ms)}`, '',
    `**${p} passed, ${f} failed**${rows.some((r) => r.skipped) ? `, ${rows.filter((r) => r.skipped).length} skipped` : ''}`, '',
    '| Req | Passed | Failed |', '|---|---:|---:|',
    ...reqs.map((r) => { const x = rows.filter((y) => y.req === r && !y.skipped); return `| ${r} | ${x.filter((y) => y.ok).length} | ${x.filter((y) => !y.ok).length} |`; }),
    '', '## Performance budget', '', '| Step | Measured | Budget | Within | Detail |', '|---|---:|---|---|---|',
    ...budgets.map((b) => `| ${b.step} | ${b.value === null ? '—' : fmtMs(b.value)} | ${b.limit} | ${b.ok === null ? '—' : b.ok ? 'yes' : '**no**'} | ${b.detail.replace(/\|/g, '/')} |`),
    '', '## Checks', '', '| Req | Check | Result | Time | Detail |', '|---|---|---|---:|---|',
    ...rows.map((r) => `| ${r.req} | ${r.check.replace(/\|/g, '/')} | ${r.skipped ? 'skipped' : r.ok ? 'pass' : '**fail**'} | ${r.ms ? fmtMs(r.ms) : ''} | ${r.detail.replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 240)} |`),
    '',
  ].join('\n');
  writeFileSync(join(out, `e2e-${stamp}.md`), scrub(md));
  log(`report: ${join(a.out!, `e2e-${stamp}.md`)}`);
  process.stdout.write(`E2E passed=${p} failed=${f}\n`);
}

// ── R30: the computer's files on the box, as the computer names them ────────

/** A small valid PNG (4x4 red), different per call. */
function pngBytes(tag: string): Buffer {
  const crc = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t: string, d: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(4, 0); ihdr.writeUInt32BE(4, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0])));
  const { deflateSync } = require('node:zlib');
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('tEXt', Buffer.from(`ptxp\0${tag}`)), chunk('IEND', Buffer.alloc(0))]);
}

async function r30MacFs(): Promise<void> {
  const fx = FIX!;
  const b = await mustBox(BOX);
  const tmp = join(dirname(fx.home), 'tmp'); // the binary's $TMPDIR (childEnv)
  // The computer's files, at the paths the user would paste: a screenshot in
  // the temp folder's TemporaryItems (what dragging one into a terminal gives),
  // a PNG on the Desktop, a 200 MB file.
  const shotDir = join(tmp, 'TemporaryItems', `NSIRD_screencaptureui_${ID}`);
  mkdirSync(shotDir, { recursive: true });
  const shot = join(shotDir, 'Screenshot 2026-10-27 at 00.31.15.png');
  const shotPng = pngBytes(`shot-${ID}`);
  writeFileSync(shot, shotPng);
  const desk = join(fx.home, 'Desktop', `e2e-${ID}.png`);
  mkdirSync(dirname(desk), { recursive: true });
  const deskPng = pngBytes(`desk-${ID}`);
  writeFileSync(desk, deskPng);
  const big = join(fx.home, 'linkfiles', `big-${ID}.bin`);
  const bigHash = createHash('sha256');
  {
    const fd = openSync(big, 'w');
    for (let i = 0; i < 200; i++) { const c = randomBytes(1 << 20); bigHash.update(c); require('node:fs').writeSync(fd, c); }
    closeSync(fd);
  }
  const bigSha = bigHash.digest('hex');
  // The temp folder as macOS names it to the user (/var/folders/…) and as it resolves (/private/var/folders/…).
  const real = (p: string) => require('node:fs').realpathSync(p) as string;
  const asUser = (p: string) => real(p).replace(/^\/private\/var\//, '/var/');
  const D = (script: string, ms = 60_000) => sh(b.id, dev(script), ms);

  const up = await until(async () => {
    const r = await D('ptxp local fs status -o json');
    try { const j = JSON.parse(r.stdout); return j.mounted && j.connected; } catch { return false; }
  }, 60_000, 1000);
  const st = await D('ptxp local fs status');
  if (!emit('R30', '/mac is mounted and the computer is connected', up !== null, up === null ? `${st.stdout.trim()} ${st.stderr.trim()}`.slice(0, 300) : st.stdout.trim().split('\n')[0])) return;
  emit('R30', 'ptxp local fs status lists the temp folder read-only', /\(read-only\)/.test(st.stdout) && st.stdout.includes(real(tmp)), st.stdout.trim().slice(0, 400));

  await check('R30', 'a screenshot path from the computer (/var/folders/…/T/TemporaryItems/…) reads on the box as-is', async () => {
    const r = await D(`sha256sum ${q(asUser(shot))} | cut -c1-64; sha256sum ${q(real(shot))} | cut -c1-64`);
    const [a1, a2] = r.stdout.trim().split('\n');
    return { ok: a1 === sha(shotPng) && a2 === sha(shotPng), detail: r.code ? r.stderr.trim().slice(0, 200) : `${asUser(shot).slice(0, 60)}…` };
  });
  await check('R30', 'a PNG on the computer\'s Desktop: cat and sha256sum at its exact path', async () => {
    const r = await D(`cat ${q(real(desk))} | sha256sum | cut -c1-64; file ${q(real(desk))} 2>/dev/null | cut -d: -f2`);
    return { ok: r.stdout.trim().split('\n')[0] === sha(deskPng), detail: r.stdout.trim().split('\n')[1] ?? r.stderr.trim().slice(0, 200) };
  });
  await check('R30', '/mac/home is the computer\'s home; /tmp stays the box\'s', async () => {
    const r = await D(`readlink /mac/home; ls /mac/home/linkfiles; test ! -L /tmp && echo tmp-local`);
    return { ok: r.stdout.includes('hello.txt') && r.stdout.includes('tmp-local') && real(fx.home).endsWith(r.stdout.split('\n')[0].trim()), detail: r.stdout.trim().replace(/\n/g, ' | ').slice(0, 200) };
  });
  {
    const t = performance.now();
    const r = await shLong(b.id, dev(`sha256sum ${q(real(big))} | cut -c1-64`), 15 * 60_000);
    const ms = performance.now() - t;
    const ok = r.stdout.trim().split('\n').pop() === bigSha;
    emit('R30', 'a 200 MB file streams through /mac byte-exact', ok, ok ? `${(200 / (ms / 1000)).toFixed(1)} MB/s` : r.stdout.trim().slice(-200), ms);
    budget('/mac: 200 MB sequential read', ms, 'link speed', ok, `${(200 / (ms / 1000)).toFixed(1)} MB/s`);
  }
  await check('R30', 'a write under ~/Desktop lands on the computer', async () => {
    const p = join(fx.home, 'Desktop', `e2e-w-${ID}.txt`);
    const r = await D(`printf %s ${q(`from-box-${ID}`)} > ${q(real(dirname(p)) + '/' + `e2e-w-${ID}.txt`)} && echo wrote`);
    const t = await until(async () => existsSync(p) && readFileSync(p, 'utf8') === `from-box-${ID}`, 5000, 100);
    return { ok: r.stdout.includes('wrote') && t !== null, detail: r.code ? r.stderr.trim().slice(0, 200) : '' };
  });
  await check('R30', 'writes outside what the user allowed are refused (temp folder, a file that runs code here, outside every root)', async () => {
    // Onboarding here passes --link-write (anywhere in ~); a policy with write_files narrows it further.
    const no1 = `${real(tmp)}/e2e-no-${ID}.txt`;
    const no2 = `${real(join(fx.home, 'linkfiles'))}/package.json`;
    const r = await D(`for f in ${q(no1)} ${q(no2)}; do printf x > "$f" 2>&1 || echo "refused: $f"; done; cat /Users/nobody-${ID}/x 2>&1; true`);
    const refused = (r.stdout.match(/refused:/g) ?? []).length;
    const ok = refused === 2 && /Permission denied/.test(r.stdout) && !existsSync(no1) && !existsSync(no2);
    return { ok, detail: r.stdout.trim().replace(/\n/g, ' | ').slice(0, 300) };
  });
  await check('R30', 'xclip / wl-paste on the box: the computer\'s clipboard image, as Claude Code asks for it', async () => {
    const img = pngBytes(`clip-${ID}`);
    writeFileSync(join(fx.logs, 'clip-image'), img);
    writeFileSync(join(fx.logs, 'clip-targets'), 'public.png\npublic.tiff\n');
    const r = await D([
      'xclip -selection clipboard -t TARGETS -o 2>/dev/null | grep -E "image/(png|jpeg|jpg|gif|webp|bmp)"',
      'xclip -selection clipboard -t image/png -o | sha256sum | cut -c1-64',
      'wl-paste -l | grep -c image/png',
      'wl-paste --type image/png | sha256sum | cut -c1-64',
    ].join('; '));
    const lines = r.stdout.trim().split('\n');
    const told = await until(async () => { try { return readFileSync(join(fx.logs, 'notify.log'), 'utf8').includes('read an image from your clipboard'); } catch { return false; } }, 3000);
    return { ok: lines[0] === 'image/png' && lines[1] === sha(img) && lines[2] === '1' && lines[3] === sha(img) && told !== null, detail: { lines, notified: told !== null, err: r.stderr.trim().slice(0, 120) } };
  });
  await check('R30', 'the box\'s context tells agents the computer\'s paths work as-is', async () => {
    const r = await D(`grep -c "paths from the user's computer work here as-is" /run/pt/context.md`);
    return { ok: r.stdout.trim() === '1', detail: r.stdout.trim() || r.stderr.trim().slice(0, 120) };
  });
  // The link goes away: reads fail fast with EIO, never hang (no D-state left behind).
  await ptxp(['link', BOX, '--stop'], { token: null });
  if (daemon && daemon.exitCode === null) { daemon.kill('SIGKILL'); await sleep(300); }
  await sleep(2000);
  await check('R30', 'link killed: a read fails fast with EIO, nothing hangs', async () => {
    const r = await D(`s=$(date +%s%N); timeout 60 cat ${q(real(desk))} > /dev/null 2> /tmp/e2e-eio-${ID}; rc=$?; e=$(date +%s%N); echo "rc=$rc ms=$(( (e - s) / 1000000 ))"; cat /tmp/e2e-eio-${ID}; ps -eo stat,cmd | grep -c "^D.* cat " || true`, 90_000);
    const m = /rc=(\d+) ms=(\d+)/.exec(r.stdout);
    const rc = Number(m?.[1] ?? -1), ms = Number(m?.[2] ?? -1);
    return { ok: rc !== 0 && rc !== 124 && ms >= 0 && ms < 25_000 && /Input\/output error/.test(r.stdout), detail: r.stdout.trim().replace(/\n/g, ' | ').slice(0, 200), ms };
  });
  await restartLink();
  const back = await until(async () => (await D(`cat ${q(real(desk))} | sha256sum | cut -c1-64`)).stdout.trim() === sha(deskPng), 120_000, 2000);
  emit('R30', 'the link back: /mac answers again', back !== null, back === null ? `not answering 120 s after the restart; daemon: ${daemonLog(6)}` : `${fmtMs(back)} after the daemon restarted`, back ?? 0);
  for (const f of [big, desk]) { try { rmSync(f); } catch {} }
}

// ── main ─────────────────────────────────────────────────────────────────────

let finished = false;
async function finish(code?: number): Promise<never> {
  if (!finished) {
    finished = true;
    for (const p of live) p.kill('SIGKILL');
    await cleanup().catch((e) => log(`cleanup: ${e?.message ?? e}`));
    if (FIX && !a.keep) rmSync(FIX.root, { recursive: true, force: true });
    report();
  }
  process.exit(code ?? (rows.some((r) => !r.ok && !r.skipped) ? 1 : 0));
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { log(`${sig}: cleaning up`); void finish(130); });

async function main(): Promise<void> {
  const root = fixtureRoot(ID);
  const t = performance.now();
  FIX = buildHome(root, ID, { repoUrl: a['repo-url'] ?? undefined });
  const fx = FIX;
  // The autopilot's question to the person (R24): recorded, answered from a file (default no).
  writeFileSync(join(fx.bin, 'record-ask'), `#!/bin/sh\nprintf '%s | %s\\n' "$1" "$2" >> ${q(join(fx.logs, 'asks.log'))}\nexit "$(cat ${q(join(fx.logs, 'ask-answer'))} 2>/dev/null || echo 1)"\n`, { mode: 0o755 });
  emit('R0', 'fixture computer generated', true, { kinds: fx.kinds.length, secrets: fx.secretFiles.length, repo: fx.repo?.remote ? 'clone + local state' : 'no remote (offline)', worktree: !!fx.repo?.wt }, performance.now() - t);
  // The fixture must itself be what the checks assume.
  const st = lines(localGit(fx.repo!.path, ['status', '--porcelain', '--untracked-files=all']));
  const ignored = localGit(fx.repo!.path, ['ls-files', '-o', '-i', '--exclude-standard']);
  const localOnly = localGit(fx.repo!.path, ['rev-list', '--count', '--branches', '--not', '--remotes']);
  const fixtureOk = st.some((l) => l.startsWith(' M README')) && st.some((l) => l === '?? notes.md') && ignored.includes('.env.local') && Number(localOnly) >= 1
    && localGit(fx.repo!.wt, ['status', '--porcelain']).includes('wt-notes.md');
  emit('R0', 'fixture repo has local-only, uncommitted, untracked, ignored and worktree state', fixtureOk, { status: st, local_only: localOnly });
  const modes = fx.secretFiles.map((p) => (mac && p.startsWith('.local/share/com.vercel') ? 'Library/Application Support/com.vercel.cli/auth.json' : mac && p.startsWith('.config/.wrangler') ? 'Library/Preferences/.wrangler/config/default.toml' : p))
    .filter((p) => existsSync(join(fx.home, p))).filter((p) => (statSync(join(fx.home, p)).mode & 0o777) !== 0o600);
  emit('R0', 'fixture credentials are 0600 locally', !modes.length, modes.join(', '));
  const gh = spawnSync('gh', ['auth', 'token'], { env: { PATH: `${fx.bin}:${process.env.PATH}`, HOME: fx.home }, encoding: 'utf8' });
  emit('R0', 'stub gh answers with the fake login', gh.stdout.trim() === fx.ghToken, '');

  const ready = await preflight();
  if (want('R12') && ready) await r12Skill();
  if (want('R17') && ready) await r17Login();
  if (want('R15') && ready) await r15Local();
  if (want('R26') && ready) await r26Plan();
  if (want('R23') && ready) await r23Plan();
  if (want('R25') && ready) await r25SkillLocal();
  if (want('R25') && ready) await r25SkillAgents();
  if (want('R24') && ready) await r24AutopilotLocal();
  if (want('R8') && ready) await r8HookReplace();
  if (DRY) { log(`dry run: fixture at ${fx.root}${a.keep ? ' (kept)' : ''}`); return; }
  if (!ready || !(await setupLive())) return;
  if (want('R28')) await r28Usage();

  const boxReqs = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R18', 'R19', 'R16', 'R23', 'R24', 'R25', 'R26', 'R28', 'R29', 'R30'];
  if (!boxReqs.some(want)) return;
  await r1Onboard();
  if (!onboarded) { for (const r of boxReqs.slice(1)) emit(r, 'blocked', false, 'onboarding failed'); return; }
  const phase = async (reqs: string[], fn: () => Promise<void>) => {
    if (!reqs.some(want)) return;
    try { await fn(); } catch (e: any) { emit(reqs[0], 'phase aborted', false, e?.message ?? String(e)); }
  };
  await phase(['R2'], r2Kinds);
  await phase(['R3'], r3Repos);
  await phase(['R23'], r23Moved);
  await phase(['R23'], r23SkipProd);
  await phase(['R2'], r2CredTools);
  await phase(['R7'], r7Tools);
  await phase(['R19'], r19FirstSave);
  await phase(['R6', 'R19'], r6Packages);
  await phase(['R19'], r19SecondSave);
  await phase(['R8'], r8Attach);
  await phase(['R9', 'R10', 'R18', 'R30'], r9Ports);
  await phase(['R9'], r9Visible);
  await phase(['R10', 'R23'], r10Local);
  await phase(['R30'], r30MacFs);
  await phase(['R29'], r29Verify);
  await phase(['R4'], r4FreshGuard);
  await phase(['R25'], r25SkillBox);
  await phase(['R18', 'R5'], r18Resize);
  await phase(['R5', 'R19', 'R24', 'R25'], r19Scale);
  await phase(['R28'], r28DefaultSize);
  await phase(['R5', 'R4'], r5Fork);
  await phase(['R19'], r19Restore);
  await phase(['R16'], r16Metrics);
  await phase(['R16'], r16Bench);
}

await main().catch((e) => emit('R0', 'suite crashed', false, e?.stack ?? String(e)));
leakScan();
await finish();
