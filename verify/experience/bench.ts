#!/usr/bin/env bun
// The kortix benchmark (R13): the author's suna and platinum moved onto a
// test box with the ptxp BINARY, then the dev loop and the platform timed on
// that box. The binary is driven as a black box, like verify/experience/e2e.ts.
//
//   bun verify/experience/bench.ts \
//     [--repos ~/Projects/kortix/suna,~/Projects/kortix/platinum] [--home home-bench] [--box bench]
//     [--only gh,git] [--cpu 4] [--ram 8g] [--scale 3] [--keys 200] [--windows 3]
//     [--skip-onboard] [--keep] [--out reports/experience]
//   PTXP_BIN=ptxp/target/release/ptxp (default)   PTXP_LINUX_BIN_DIR=ptxp/dist (default when present)
//
// Layers (each row is timed; JSON + markdown in --out as kortix-<stamp>.*):
//   A  onboarding into a fresh home (only --only kinds), each repo moved with
//      its local state but no env files, HEAD + `git status` checked against the Mac
//   B  dev loop on the box: git status, installs cold / warm cache / no-op,
//      typecheck of platinum's packages/cli, agent CLIs, the home volume
//   C  platform: windows (attach → prompt) + keystroke echo, fork, home
//      visibility across boxes, scale N, resize, stop → start
//
// The repos are read-only inputs: only git reads run there (GIT_OPTIONAL_LOCKS=0).
// HOME is a generated fixture (copies of the git kind's files, nothing else); gh's
// token reaches the binary as GH_TOKEN in its environment. The binary runs with
// a key minted for this run (PLATINUM_API_KEY in its environment, never argv),
// revoked at the end with the box key onboarding mints. Without --skip-onboard
// the old box and the home volume are deleted first, so onboarding is cold.
// Forks are deleted at the end (unless --keep) and the box is left stopped.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const REPO = resolve(import.meta.dir, '../..');
const { values: a } = parseArgs({
  options: {
    repos: { type: 'string', default: '~/Projects/kortix/suna,~/Projects/kortix/platinum' },
    home: { type: 'string', default: 'home-bench' }, box: { type: 'string', default: 'bench' },
    only: { type: 'string', default: 'gh,git' }, cpu: { type: 'string', default: '4' }, ram: { type: 'string', default: '8g' },
    scale: { type: 'string', default: '3' }, keys: { type: 'string', default: '200' }, windows: { type: 'string', default: '3' },
    'skip-onboard': { type: 'boolean' }, keep: { type: 'boolean' }, out: { type: 'string', default: 'reports/experience' },
    profile: { type: 'string' },
  },
});
const realHome = homedir();
const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, realHome));
const REPOS = a.repos!.split(',').map((s) => s.trim()).filter(Boolean).map(expand);
const HOMEVOL = a.home!, BOX = a.box!;
if (!/^home-(bench|perf-|e2e-)/.test(HOMEVOL) || !/^(bench|perf|e2e)/.test(BOX)) throw new Error('test resources only: --home home-bench|home-perf-*|home-e2e-*, --box bench*|perf*|e2e*');
const BIN = resolve(REPO, process.env.PTXP_BIN ?? 'ptxp/target/release/ptxp');
const LINUX_DIR = process.env.PTXP_LINUX_BIN_DIR ?? (existsSync(join(REPO, 'ptxp/dist')) ? join(REPO, 'ptxp/dist') : undefined);
const ID = `${Date.now().toString(36).slice(-4)}${randomBytes(2).toString('hex')}`;
const T0 = Date.now();
const STAMP = new Date(T0).toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = resolve(REPO, a.out!);

// ── rows ─────────────────────────────────────────────────────────────────────

interface Row { layer: string; phase: string; ms: number; ok: boolean; detail?: unknown }
const rows: Row[] = [];
const SECRETS: string[] = [];
const scrub = (s: string) => { let o = String(s); for (const t of SECRETS) if (t) o = o.split(t).join('[secret]'); return o.split(realHome).join('~'); };
const log = (s: string) => process.stderr.write(`\x1b[2m${new Date().toISOString().slice(11, 19)}\x1b[0m ${scrub(s)}\n`);
const fmtMs = (ms: number) => (ms < 0 ? '–' : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
function row(layer: string, phase: string, ms: number, ok: boolean, detail?: unknown) {
  rows.push({ layer, phase, ms: Math.round(ms), ok, ...(detail === undefined ? {} : { detail: JSON.parse(scrub(JSON.stringify(detail))) }) });
  log(`${ok ? '\x1b[32m✓' : '\x1b[31m✗'}\x1b[0m ${layer} ${phase} ${fmtMs(ms)}${detail === undefined ? '' : ` \x1b[2m${scrub(JSON.stringify(detail)).slice(0, 200)}\x1b[0m`}`);
}
const pct = (xs: number[], p: number) => { const s = [...xs].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── the operator's login (in-process only) ───────────────────────────────────

function operatorLogin(): { token: string; apiUrl: string } {
  const dir = join(realHome, '.config', 'platinum');
  let cfg = '';
  try { cfg = readFileSync(join(dir, 'config.toml'), 'utf8'); } catch { /* defaults */ }
  const profile = a.profile ?? process.env.PLATINUM_PROFILE ?? /^default_profile\s*=\s*"([^"]+)"/m.exec(cfg)?.[1] ?? 'default';
  const section = cfg.split(/^\[/m).find((s) => s.startsWith(`profile.${profile}]`)) ?? '';
  const apiUrl = (/^api_url\s*=\s*"([^"]+)"/m.exec(section)?.[1] ?? 'https://api.platinum.dev').replace(/\/+$/, '');
  let token = process.env.PLATINUM_API_KEY ?? '';
  if (!token) {
    for (const line of readFileSync(join(dir, 'credentials'), 'utf8').split('\n')) {
      const m = /^([\w.-]+)\s*=\s*(.+)$/.exec(line.trim());
      if (m && m[1] === profile) token = m[2].trim();
    }
  }
  if (!token) throw new Error('no Platinum login in ~/.config/platinum (pt login)');
  return { token, apiUrl };
}
const OP = operatorLogin();
SECRETS.push(OP.token);
const API = OP.apiUrl;

async function api(method: string, path: string, body?: unknown): Promise<any> {
  for (let i = 0; ; i++) {
    const res = await fetch(API + path, {
      method,
      headers: { authorization: `Bearer ${OP.token}`, accept: 'application/json', 'user-agent': 'ptxp-bench', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }).catch(() => null);
    if ((!res || res.status === 429 || res.status >= 502) && i < 3) { await sleep(1500 * (i + 1)); continue; }
    if (!res) throw new Error(`${method} ${path}: network`);
    const text = await res.text();
    let j: any = text;
    try { j = text ? JSON.parse(text) : null; } catch { /* text */ }
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${String(j?.code ?? j?.error ?? text).slice(0, 160)}`);
    return j;
  }
}
const list = (r: any): any[] => (Array.isArray(r) ? r : r?.data ?? r?.items ?? []);

// ── the fixture computer ─────────────────────────────────────────────────────

const FIX = mkdtempSync(join(tmpdir(), 'ptxp-bench-'));
const HOME = join(FIX, 'home');
for (const d of ['.config', '.local/state', '.local/share', '.cache', '../tmp']) mkdirSync(join(HOME, d), { recursive: true });
// The git kind's files (identity and the global ignores: without them a file the
// Mac ignores is untracked in the fixture, and on the box).
for (const f of ['.gitconfig', '.gitignore_global', '.config/git/ignore']) {
  if (!existsSync(join(realHome, f))) continue;
  mkdirSync(dirname(join(HOME, f)), { recursive: true });
  copyFileSync(join(realHome, f), join(HOME, f));
}
const METRICS = join(HOME, '.local/state/ptxp/metrics.jsonl');
// gh keeps its token in the login keychain, which macOS finds through HOME: read
// it here with the real HOME and hand it over as GH_TOKEN (what `gh auth token`
// then answers in the fixture), so the binary moves it like any gh login.
const GH_TOKEN = a.only!.split(',').includes('gh') ? spawnSync('gh', ['auth', 'token', '--hostname', 'github.com'], { encoding: 'utf8' }).stdout.trim() : '';
if (GH_TOKEN) SECRETS.push(GH_TOKEN);
let BIN_TOKEN = OP.token;

function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  // Nothing of the operator's environment that could steer the binary to the real home.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME, USER: process.env.USER ?? 'bench', LOGNAME: process.env.USER ?? 'bench', SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8', TMPDIR: join(FIX, 'tmp'), TERM: 'dumb', NO_COLOR: '1', PTXP_NO_ANIM: '1',
    XDG_CONFIG_HOME: join(HOME, '.config'), XDG_STATE_HOME: join(HOME, '.local/state'), XDG_DATA_HOME: join(HOME, '.local/share'), XDG_CACHE_HOME: join(HOME, '.cache'),
    PT_HOME_VOLUME: HOMEVOL, PT_BOX: BOX, PTXP_NO_KEYCHAIN: '1', PTXP_METRICS_SHARE: '0',
    PLATINUM_API_KEY: BIN_TOKEN, PLATINUM_API_URL: API,
  };
  if (LINUX_DIR) env.PTXP_LINUX_BIN_DIR = LINUX_DIR;
  if (GH_TOKEN) env.GH_TOKEN = GH_TOKEN;
  return { ...env, ...extra };
}

interface Run { code: number; stdout: string; stderr: string; ms: number; json: any; events: any[] }
const live = new Set<ChildProcess>();
let metricsAt = 0;
/** Events the binary recorded since the last call. */
function newEvents(): any[] {
  let lines: string[] = [];
  try { lines = readFileSync(METRICS, 'utf8').split('\n'); } catch { return []; }
  const fresh = lines.slice(metricsAt).filter(Boolean);
  metricsAt = lines.length - (lines[lines.length - 1] === '' ? 1 : 0);
  return fresh.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
async function ptxp(args: string[], o: { timeoutMs?: number; onLine?: (l: string) => void } = {}): Promise<Run> {
  newEvents();
  const t = performance.now();
  return new Promise<Run>((done) => {
    const p = spawn(BIN, args, { cwd: HOME, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    live.add(p);
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; if (o.onLine) for (const l of String(d).split('\n')) if (l) o.onLine(l); });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { err += `\n[bench] timed out after ${o.timeoutMs ?? 600_000} ms`; p.kill('SIGKILL'); }, o.timeoutMs ?? 600_000);
    p.on('close', (code) => {
      live.delete(p);
      clearTimeout(timer);
      let json: any = null;
      try { json = JSON.parse(out); } catch { /* not json */ }
      done({ code: code ?? -1, stdout: out, stderr: err, ms: performance.now() - t, json, events: newEvents() });
    });
  });
}
const tail = (r: Run) => scrub((r.stderr.trim() || r.stdout.trim()).split('\n').slice(-3).join(' | ')).slice(0, 300);
/** `op ms` + phases of the events a command recorded, for the detail column. */
const phasesOf = (r: Run, op?: string) => r.events.filter((e) => !op || e.op === op).filter((e) => !String(e.op).startsWith('cmd.') && !String(e.op).startsWith('api.'))
  .map((e) => `${e.op} ${fmtMs(e.ms)}${e.phases ? ` (${Object.entries(e.phases).map(([k, v]) => `${k} ${fmtMs(Number(v))}`).join(' · ')})` : ''}`).join('; ');

/** A script on a box as dev, timed on the box itself (exec overhead apart). */
async function onBox(box: string, script: string, timeoutMs = 30 * 60_000): Promise<{ code: number; ms: number; wall: number; tail: string }> {
  const wrapped = `s=$(date +%s%N); ( ${script} ) >/tmp/ptxp-bench.log 2>&1; c=$?; e=$(date +%s%N); echo "BENCH $c $(( (e - s) / 1000000 ))"; [ $c = 0 ] || tail -8 /tmp/ptxp-bench.log`;
  const r = await ptxp(['exec', box, wrapped], { timeoutMs });
  const m = /BENCH (\d+) (\d+)/.exec(r.stdout);
  return { code: m ? Number(m[1]) : r.code, ms: m ? Number(m[2]) : -1, wall: r.ms, tail: scrub((r.stdout.split(/BENCH \d+ \d+/)[1] ?? r.stderr).trim()).slice(-500) };
}
const localGit = (cwd: string, args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LANG: 'C' } }).stdout.trimEnd();
const lines = (s: string) => s.split('\n').map((l) => l.trimEnd()).filter(Boolean).sort();

function tcpRtt(host: string): Promise<number> {
  return new Promise((r) => { const t = performance.now(); const s = connect(443, host, () => { r(performance.now() - t); s.destroy(); }); s.on('error', () => r(NaN)); });
}

// ── a terminal window ────────────────────────────────────────────────────────

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHMNOc]|\r/g;
class Term {
  p: ChildProcess; raw = ''; exit: Promise<number>;
  constructor(args: string[], rows = 30, cols = 100) {
    const env: Record<string, string> = { ...childEnv(), TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    delete env.NO_COLOR;
    this.p = spawn('python3', ['-I', join(import.meta.dir, 'fixtures/pty.py'), String(rows), String(cols), '--', BIN, ...args], { cwd: HOME, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    live.add(this.p);
    this.p.stdout!.on('data', (d) => { this.raw += d.toString('latin1'); });
    this.p.stderr!.on('data', (d) => { this.raw += d.toString('latin1'); });
    this.exit = new Promise((r) => this.p.on('close', (c) => { live.delete(this.p); r(c ?? -1); }));
  }
  send(s: string) { this.p.stdin!.write(s); }
  ctl(s: string) { (this.p.stdio[3] as any).write(s + '\n'); }
  text(from = 0) { return this.raw.slice(from).replace(ANSI, ''); }
  async waitFor(needle: string, ms: number, from = 0): Promise<number | null> {
    const t = performance.now();
    while (performance.now() - t < ms) { if (this.text(from).includes(needle)) return performance.now() - t; await sleep(1); }
    return null;
  }
}

// ── cleanup ──────────────────────────────────────────────────────────────────

let keysBefore = new Set<string>();
let mintedId = '';
async function boxesNow(): Promise<string[]> {
  const r = await ptxp(['status', '-o', 'json'], { timeoutMs: 60_000 });
  const bs: any[] = r.json?.boxes ?? (Array.isArray(r.json) ? r.json : []);
  return bs.map((b) => String(b.name ?? b.box ?? '')).filter(Boolean);
}
async function cleanup() {
  for (const p of live) try { p.kill('SIGKILL'); } catch { /* gone */ }
  // Link daemons the windows started (fixture pidfiles only).
  const cfg = join(HOME, '.config/platinum');
  for (const f of existsSync(cfg) ? readdirSync(cfg) : []) {
    if (!/^link-.*\.pid$/.test(f)) continue;
    const pid = Number(readFileSync(join(cfg, f), 'utf8').trim());
    if (pid > 1) try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
  }
  if (!a.keep) {
    const extra = (await boxesNow().catch(() => [])).filter((n) => n !== BOX && n.startsWith(`${BOX}-`));
    for (const n of extra) { const r = await ptxp(['rm', n, '-y'], { timeoutMs: 180_000 }); log(`rm ${n}: exit ${r.code}`); }
  }
  const st = await ptxp(['stop', BOX], { timeoutMs: 180_000 });
  log(`stop ${BOX}: exit ${st.code}`);
  // The run key, and the box key onboarding minted (it lives on the home volume:
  // matched by prefix, since other runs mint keys with the same name).
  try {
    const cred = await fetch(`${API}/v1/volumes/${HOMEVOL}/files/content?path=${encodeURIComponent('/.config/platinum/credentials')}`, { headers: { authorization: `Bearer ${OP.token}` } }).then((r) => (r.ok ? r.text() : ''));
    const prefixes = [...cred.matchAll(/(pt_live_[a-z0-9]+)_[a-z0-9]+/g)].map((m) => { SECRETS.push(m[0]); return m[1]; });
    for (const k of list(await api('GET', '/v1/auth/api-keys'))) {
      if (keysBefore.has(k.id)) continue;
      if (k.id === mintedId || prefixes.includes(k.prefix)) { await api('DELETE', `/v1/auth/api-keys/${k.id}`).catch(() => {}); log(`revoked ${k.name}`); }
    }
  } catch (e: any) { log(`key cleanup: ${e.message}`); }
  // The binary's own events (ops with their phases; no values, no paths of the home).
  try {
    mkdirSync(OUT, { recursive: true });
    const ev = readFileSync(METRICS, 'utf8').split('\n').filter((l) => l && !/"op":"(api|cmd\.[a-z_]+)"/.test(l));
    writeFileSync(join(OUT, `kortix-${STAMP}.events.jsonl`), scrub(ev.join('\n')) + '\n');
  } catch { /* nothing recorded */ }
  rmSync(FIX, { recursive: true, force: true });
}
let stopping = false;
process.on('SIGINT', async () => { if (stopping) return; stopping = true; log('interrupted: cleaning up'); await cleanup(); process.exit(130); });

// ── setup ────────────────────────────────────────────────────────────────────

const ver = spawnSync(BIN, ['--version'], { encoding: 'utf8' }).stdout.trim();
// The deployed commit from the API's public manifest (GET / → sourceVersion "git:<sha>").
const apiSha = await fetch(`${API}/`).then((r) => r.json()).then((m: any) => String(m?.sourceVersion ?? '').replace(/^git:/, '').slice(0, 12)).catch(() => '');
keysBefore = new Set(list(await api('GET', '/v1/auth/api-keys')).map((k: any) => k.id));
try {
  const k = await api('POST', '/v1/auth/api-keys', { name: `bench-${ID}`, scopes: ['*'], expires_at: new Date(Date.now() + 4 * 3600_000).toISOString() });
  BIN_TOKEN = k.token; mintedId = k.id; SECRETS.push(k.token);
} catch (e: any) { log(`could not mint a run key (${e.message}); the binary uses the operator's login`); }
log(`${ver} · ${API} ${apiSha} · home ${HOMEVOL} · box ${BOX} · run ${ID}`);

try {
  // ── A: onboarding ──────────────────────────────────────────────────────────
  if (!a['skip-onboard']) {
    // Cold: no box, no home volume from an earlier run.
    for (const n of await boxesNow()) if (n === BOX || n.startsWith(`${BOX}-`)) { const r = await ptxp(['rm', n, '-y'], { timeoutMs: 180_000 }); log(`pre-clean rm ${n}: exit ${r.code}`); }
    // A volume stays attached for a moment after its box is gone (409): retry.
    for (const v of [HOMEVOL, `${HOMEVOL}-machine`]) {
      for (let i = 0; i < 30; i++) {
        const e = await api('DELETE', `/v1/volumes/${v}`).then(() => null, (x: Error) => x.message);
        if (!e) { log(`pre-clean volume ${v}`); break; }
        if (/→ 404/.test(e)) break;
        if (i === 29) throw new Error(`could not delete ${v}: ${e}`);
        await sleep(2000);
      }
    }
    const r = await ptxp(['onboard', '--yes', '--no-input', '--no-agent', '--only', a.only!, '--no-repos', '--history', 'none', '--box', BOX,
      '--no-hook', '--link-files', 'none', '--cpu', a.cpu!, '--ram', a.ram!, '-o', 'json'], { timeoutMs: 30 * 60_000 });
    for (const p of r.json?.phases ?? []) row('A', `onboard: ${p.name}`, p.ms, true, p.detail);
    row('A', `onboarding total (${a.only}, no repos)`, r.ms, r.code === 0, r.code === 0 ? { box: r.json?.box_name, home: r.json?.home, node_share: r.json?.node_share } : tail(r));
    if (r.code !== 0) throw new Error('onboarding failed');
    const moved = new Set((r.json?.phases ?? []).flatMap((p: any) => (p.detail?.kinds ?? []).map((k: any) => k.kind)));
    const lost = a.only!.split(',').filter((k) => !moved.has(k));
    if (lost.length) throw new Error(`onboarding did not move ${lost.join(', ')}`);
  }

  const moves: Array<{ from: string; to: string; name: string }> = [];
  for (const path of REPOS) {
    const name = path.split('/').pop()!;
    const r = await ptxp(['move', path, '--box', BOX, '--no-env-files', '-o', 'json'], { timeoutMs: 60 * 60_000 });
    const m = Array.isArray(r.json) ? r.json.find((x: any) => x.name === name) ?? r.json[0] : null;
    row('A', `move ${name}`, r.ms, r.code === 0 && !!m?.ok, m ? { dest: m.dest, stage_ms: m.stage_ms, restore_ms: m.restore_ms, staged_bytes: m.staged_bytes, ...(m.ok ? {} : { error: m.error ?? tail(r) }) } : tail(r));
    if (m?.ok) moves.push({ from: path, to: m.dest, name });
  }

  // Did each repo arrive as it is here? HEAD, `git status`, and no env file.
  for (const m of moves) {
    const head = localGit(m.from, ['rev-parse', 'HEAD']);
    const status = lines(localGit(m.from, ['status', '--porcelain']));
    const r = await ptxp(['exec', BOX, `cd ${m.to} && git rev-parse HEAD && echo ---STATUS && git status --porcelain && echo ---ENV && git ls-files -o -i --exclude-standard | grep -E '(^|/)\\.env|\\.local$|\\.dev\\.vars$' | grep -v node_modules || true`], { timeoutMs: 120_000 });
    const [bh, rest = ''] = r.stdout.split('---STATUS');
    const [bs, env = ''] = rest.split('---ENV');
    const boxStatus = lines(bs), envs = lines(env);
    const missing = status.filter((l) => !boxStatus.includes(l)), extra = boxStatus.filter((l) => !status.includes(l));
    row('A', `verify ${m.name}: HEAD + git status`, 0, bh.trim() === head && !missing.length && !extra.length, { head: head.slice(0, 12), box_head: bh.trim().slice(0, 12), changes: status.length, missing, extra });
    row('A', `verify ${m.name}: no env files`, 0, envs.length === 0, { env_files: envs.length });
  }
  const man = await fetch(`${API}/v1/volumes/${HOMEVOL}/files/content?path=${encodeURIComponent('/.pt/manifest.json')}`, { headers: { authorization: `Bearer ${OP.token}` } }).then((x) => x.json()).catch(() => null);
  const kinds = (man?.imported ?? []).map((i: any) => i.kind).sort();
  row('A', 'home holds only the moved kinds', 0, kinds.join(',') === a.only!.split(',').sort().join(','), { kinds, repos: (man?.repos ?? []).map((x: any) => x.name) });

  // ── B: the dev loop on the box ─────────────────────────────────────────────
  for (const m of moves) {
    const t = Date.now();
    for (const p of [m.from]) { localGit(p, ['status', '--short']); }
    const localMs = Date.now() - t;
    const gs = await onBox(BOX, `cd ${m.to} && git status --short >/dev/null`);
    row('B', `${m.name}: git status`, gs.ms, gs.code === 0, { mac_ms: localMs, exec_wall_ms: Math.round(gs.wall) });
    const gs2 = await onBox(BOX, `cd ${m.to} && git status --short >/dev/null`);
    row('B', `${m.name}: git status (warm)`, gs2.ms, gs2.code === 0);
    const pnpm = existsSync(join(m.from, 'pnpm-lock.yaml'));
    // platinum is not a workspace: each package has its own bun.lock, and the
    // CLI takes the SDK as file:../sdk-ts (copied at install, so built first).
    const install = pnpm ? 'pnpm install --frozen-lockfile'
      : m.name === 'platinum' ? 'bun install --frozen-lockfile && (cd packages/sdk-ts && bun install --frozen-lockfile && bun run build) && (cd packages/mcp && bun install --frozen-lockfile) && (cd packages/cli && bun install --frozen-lockfile)'
      : 'bun install --frozen-lockfile';
    const clearCache = pnpm ? 'rm -rf "$(pnpm store path 2>/dev/null)"' : 'bun pm cache rm >/dev/null 2>&1';
    const nuke = `find ${m.to} -name node_modules -type d -prune -exec rm -rf {} + 2>/dev/null`;
    for (const [phase, script] of [
      ['install (cold: no cache, no node_modules)', `${clearCache}; ${nuke}; cd ${m.to} && ${install}`],
      ['install (warm cache, no node_modules)', `${nuke}; cd ${m.to} && ${install}`],
      ['install (no-op)', `cd ${m.to} && ${install}`],
    ] as const) {
      const r = await onBox(BOX, script);
      row('B', `${m.name}: ${pnpm ? 'pnpm' : 'bun'} ${phase}${m.name === 'platinum' ? ' (root, sdk-ts + build, mcp, cli)' : ''}`, r.ms, r.code === 0, r.code ? { exit: r.code, tail: r.tail } : undefined);
    }
    if (m.name === 'platinum') {
      for (const phase of ['typecheck packages/cli', 'typecheck packages/cli (again)']) {
        const r = await onBox(BOX, `cd ${m.to}/packages/cli && bun run typecheck`);
        row('B', `platinum: ${phase}`, r.ms, r.code === 0, r.code ? { exit: r.code, tail: r.tail } : undefined);
      }
    }
  }
  for (const [phase, cmd] of [['claude --version', 'claude --version'], ['codex --version', 'codex --version'], ['gh auth status', 'gh auth status'], ['ls ~ (home volume)', 'ls -A ~ | wc -l']] as const) {
    const r = await onBox(BOX, cmd, 120_000);
    row('B', phase, r.ms, r.code === 0, r.code ? { exit: r.code, tail: r.tail } : undefined);
  }

  // ── C: platform ────────────────────────────────────────────────────────────
  // The region's RTT, for the echo: TCP connects to the box's own host (its
  // previews are DNS-only) and to the API's edge.
  const st = await ptxp(['status', '-o', 'json'], { timeoutMs: 60_000 });
  const me = (st.json?.boxes ?? []).find((b: any) => b.name === BOX);
  const sbxDomain: Record<string, string> = { 'api.platinum.dev': 'sbx.platinum.dev', 'api-staging.platinum.dev': 'sbx-staging.platinum.dev' };
  for (const [what, host] of [['box host', me && sbxDomain[new URL(API).hostname] ? `47000-${String(me.id).toLowerCase()}.${sbxDomain[new URL(API).hostname]}` : ''], ['API edge', new URL(API).hostname]] as const) {
    if (!host) continue;
    const xs: number[] = [];
    for (let i = 0; i < 15; i++) { const x = await tcpRtt(host); if (Number.isFinite(x)) xs.push(x); }
    row('C', `RTT to the ${what} (TCP connect)`, pct(xs, 0.5), xs.length > 10, { p50: Math.round(pct(xs, 0.5)), min: Math.round(Math.min(...xs)), n: xs.length });
  }
  // New windows: the first one learns the box (uncached), the rest are cached.
  const N = Number(a.windows), KEYS = Number(a.keys);
  for (let w = 0; w < N; w++) {
    const tab = `bench${ID}${w}`;
    const t = new Term(['attach', BOX, '--tab', tab]);
    t.send('echo READY-$((40+2))\r');
    const prompt = await t.waitFor('READY-42', 30_000);
    row('C', `window → prompt${w === 0 ? ' (first)' : ' (cached)'}`, prompt ?? -1, prompt !== null, prompt === null ? scrub(t.text().slice(-300)) : undefined);
    if (prompt !== null && w === N - 1) {
      const echo: number[] = [];
      for (let i = 0; i < KEYS; i++) {
        const from = t.raw.length, mark = `k${i}q`, s = performance.now();
        t.send(mark);
        if (await t.waitFor(mark, 3000, from) !== null) echo.push(performance.now() - s);
        if (i % 8 === 7) { t.send('\x15'); await sleep(40); }
      }
      t.send('\x15');
      row('C', `keystroke echo (${KEYS} keys)`, pct(echo, 0.5), echo.length >= KEYS * 0.95, { p50: Math.round(pct(echo, 0.5)), p90: Math.round(pct(echo, 0.9)), p99: Math.round(pct(echo, 0.99)), n: echo.length });
    }
    t.ctl('hup');
    await Promise.race([t.exit, sleep(8000)]);
    newEvents();
  }

  const forkName = `${BOX}-f`;
  const f = await ptxp(['fork', BOX, forkName, '-o', 'json'], { timeoutMs: 600_000 });
  row('C', 'fork (one box, repos on /work)', f.ms, f.code === 0, f.code === 0 ? phasesOf(f, 'box.fork') || undefined : tail(f));

  if (f.code === 0) {
    // Home visibility: the fork writes, the box polls (guest clocks + the Mac's).
    const nonce = randomBytes(4).toString('hex');
    let seenAt = 0;
    const waiter = ptxp(['exec', BOX, `for i in $(seq 1 12000); do [ -f ~/.pt/bench-${nonce} ] && { echo SEEN $(date +%s%N); exit 0; }; sleep 0.01; done; exit 1`], { timeoutMs: 180_000, onLine: (l) => { if (l.startsWith('SEEN')) seenAt = performance.now(); } });
    await sleep(3000);
    const w0 = performance.now();
    const w = await ptxp(['exec', forkName, `mkdir -p ~/.pt; date +%s%N; echo x > ~/.pt/bench-${nonce}; sync`], { timeoutMs: 60_000 });
    const s = await waiter;
    const wrote = Number(w.stdout.trim().split('\n')[0]) / 1e6, seen = Number(/SEEN (\d+)/.exec(s.stdout)?.[1] ?? NaN) / 1e6;
    row('C', 'home: write on one box → visible on another', Number.isFinite(seen - wrote) ? seen - wrote : -1, s.code === 0, { guest_clocks: true, mac_wall_ms: seenAt ? Math.round(seenAt - w0) : null });
    await ptxp(['exec', BOX, `rm -f ~/.pt/bench-${nonce}`], { timeoutMs: 60_000 });
  }

  const sc = await ptxp(['scale', a.scale!, '--from', BOX, '-o', 'json'], { timeoutMs: 900_000 });
  const okN = (sc.json?.boxes ?? []).filter((b: any) => b.ok).length;
  row('C', `scale ${a.scale} (parallel, from the box)`, sc.ms, sc.code === 0 && okN === Number(a.scale), { ok: okN, per_box: (sc.json?.boxes ?? []).map((b: any) => fmtMs(b.ms)), ...(sc.code ? { tail: tail(sc) } : {}) });

  if (f.code === 0) {
    const rz = await ptxp(['resize', forkName, '--cpu', String(Number(a.cpu) * 2), '--ram', `${Number.parseInt(a.ram!) * 2}g`, '-y', '-o', 'json'], { timeoutMs: 600_000 });
    row('C', `resize fork ${a.cpu}c/${a.ram} → ${Number(a.cpu) * 2}c/${Number.parseInt(a.ram!) * 2}g`, rz.ms, rz.code === 0, rz.code === 0 ? { live: rz.json?.live ?? rz.json?.mode, phases: phasesOf(rz, 'box.resize') } : tail(rz));
    const st = await ptxp(['stop', forkName, '-o', 'json'], { timeoutMs: 300_000 });
    row('C', 'stop', st.ms, st.code === 0, st.code ? tail(st) : undefined);
    const up = await ptxp(['up', forkName, '-o', 'json'], { timeoutMs: 600_000 });
    row('C', 'start a stopped box (cold boot of its root volume)', up.ms, up.code === 0, up.code === 0 ? phasesOf(up, 'box.start') || undefined : tail(up));
  }
} catch (e: any) {
  row('-', 'aborted', 0, false, String(e?.message ?? e));
} finally {
  log('cleaning up');
  await cleanup();
}

// ── report ───────────────────────────────────────────────────────────────────

/** The page's numbers block from a run's rows (the shape of reports/experience/numbers.json). */
function numbers(meta: { at: string; api: string; size: string; ptxp: string }, rs: Row[], source: string) {
  const find = (p: string) => rs.find((r) => r.phase.startsWith(p));
  const sec = (ms?: number) => (ms === undefined ? '–' : (ms / 1000).toFixed(1));
  const d = (r: Row | undefined) => (r?.detail ?? {}) as Record<string, any>;
  const onb = find('onboarding total'), echo = find('keystroke echo'), first = find('window → prompt (first)');
  const cached = rs.filter((r) => r.phase === 'window → prompt (cached)').map((r) => r.ms);
  const win = cached.length ? Math.min(...cached) : undefined;
  const scale = find('scale'), fork = find('fork'), resize = find('resize'), start = find('start a stopped'), home = find('home: write');
  const e = d(echo);
  const [cpu, ram] = meta.size.split('c/');
  return {
    label: 'Kortix benchmark',
    date: meta.at.slice(0, 10),
    where: `${new URL(meta.api).host} · eu-west`,
    box: `box ${cpu} vCPU · ${Number.parseInt(ram)} GB`,
    source,
    note: `One run of verify/experience/bench.ts (${meta.ptxp}) against ${new URL(meta.api).host}. Node share off: boxes see each other’s home after a sync.`,
    stats: [
      { v: String(e.p50 ?? echo?.ms), unit: 'ms', k: 'Keystroke echo, p50', d: `p90 ${e.p90} ms, p99 ${e.p99} ms over ${e.n} keys` },
      { v: sec(onb?.ms), unit: 's', k: 'Onboarding to a working box', d: 'home volume, box key, home move, boot, setup; repos not included' },
      { v: sec(win), unit: 's', k: 'New window → prompt', d: `on a running box, cached; ${sec(first?.ms)} s for the first` },
      { v: sec(scale?.ms), unit: 's', k: `Scale to ${d(scale).ok ?? ''}, in parallel`.replace('  ', ' '), d: 'boxes from main, every one running' },
    ],
    phases: [
      { k: 'Onboarding total', v: `${sec(onb?.ms)} s`, d: 'no repos' },
      ...rs.filter((r) => r.phase.startsWith('move ')).map((r) => ({ k: r.phase.replace(/^move /, 'Move '), v: `${sec(r.ms)} s` })),
      { k: 'Keystroke echo', v: `${e.p50} ms`, d: `p50 · p90 ${e.p90} ms · p99 ${e.p99} ms · n = ${e.n}` },
      { k: 'New window → prompt', v: `${sec(win)} s`, d: `cached · ${sec(first?.ms)} s the first` },
      { k: 'Fork one box', v: `${sec(fork?.ms)} s` },
      { k: 'Scale', v: `${sec(scale?.ms)} s`, d: `per box ${(d(scale).per_box ?? []).join(', ')}` },
      { k: 'Resize', v: `${sec(resize?.ms)} s`, d: 'stop, resize, start' },
      { k: 'Start a stopped box', v: `${sec(start?.ms)} s`, d: 'cold boot of its root volume' },
      { k: 'Home write → visible on another box', v: `${sec(home?.ms)} s`, d: 'private mounts' },
    ],
  };
}

const stamp = STAMP, out = OUT;
mkdirSync(out, { recursive: true });
const meta = { at: new Date().toISOString(), ptxp: ver, api: API, api_sha: apiSha, home: HOMEVOL, box: BOX, size: `${a.cpu}c/${a.ram}`, only: a.only, repos: REPOS.map((p) => p.split('/').pop()), scale: Number(a.scale), run: ID, total_ms: Date.now() - T0 };
writeFileSync(join(out, `kortix-${stamp}.json`), JSON.stringify({ meta, rows }, null, 2));
const cell = (d: unknown) => (d === undefined ? '' : `\`${(typeof d === 'string' ? d : JSON.stringify(d)).replace(/\|/g, '\\|').slice(0, 240)}\``);
const md = [
  `# ptxp kortix benchmark — ${meta.at}`, '',
  `\`${ver}\` · API ${API}${apiSha ? ` at \`${apiSha}\`` : ''} · home \`${HOMEVOL}\` (${a.only}) · box \`${BOX}\` ${meta.size} · repos ${meta.repos.map((r) => `\`${r}\``).join(', ')} · scale ${a.scale} · run \`${ID}\` · ${fmtMs(meta.total_ms)} total`, '',
  '| Layer | Phase | Time | | Detail |', '|---|---|---:|---|---|',
  ...rows.map((r) => `| ${r.layer} | ${r.phase} | ${fmtMs(r.ms)} | ${r.ok ? '✓' : '✗'} | ${cell(r.detail)} |`),
].join('\n') + '\n';
writeFileSync(join(out, `kortix-${stamp}.md`), md);
// The public page's numbers (apps/web/app/ptxp/_public/content.ts reads
// numbers.json): rewritten from every all-green run, so they never go stale.
if (rows.length && rows.every((r) => r.ok)) {
  writeFileSync(join(out, 'numbers.json'), JSON.stringify(numbers(meta, rows, `reports/experience/kortix-${stamp}.md`), null, 2) + '\n');
}
process.stdout.write(md);
process.stdout.write(`BENCH ok=${rows.filter((r) => r.ok).length} failed=${rows.filter((r) => !r.ok).length} report=${join(a.out!, `kortix-${stamp}.md`)}\n`);
process.exit(0);
