// Shared pieces of the bench runner: the record shape, RESULT parsing,
// flattening, the Platinum API client, and the two stores (local files and a
// Platinum volume). No harness logic lives here: the harnesses in
// verify/good-volumes/e2e are run as they are and only their RESULT is read.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const BENCH_DIR = import.meta.dir;
export const REPO_DIR = join(BENCH_DIR, '..', '..');
export const RESULTS_DIR = process.env.BENCH_RESULTS_DIR ?? join(BENCH_DIR, 'results');

/** Only Development. Staging and Production are never a bench target. */
export const ENVS: Record<string, string> = { dev: 'https://api-dev.platinum.dev' };

export type Gate = { value: number | null; limit: number | null; op: '<' | '<=' | '==' | '>=' | '>'; pass: boolean; advisory?: boolean; note?: string };
export type BenchRecord = {
  suite: string;
  run: string;
  at: string;
  git_sha: string;
  env: string;
  params: Record<string, string>;
  metrics: Record<string, number>;
  gates: Record<string, Gate>;
  ok: boolean;
  artifacts: string[];
  /** Wall time of the harness, its exit code, the harness's own ok, and its error if it died. */
  duration_s?: number;
  exit_code?: number | null;
  fatal?: string | null;
  cleanup?: { sandboxes: number; volumes: number; errors: string[] };
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The JSON after the LAST `RESULT ` in a harness's stdout. Some harnesses print
 * it on one line, some pretty-printed over many, so the object is cut out by
 * matching braces (strings and escapes respected), not by line.
 */
export function parseResult(stdout: string): any | null {
  const at = stdout.lastIndexOf('RESULT {');
  if (at < 0) return null;
  const s = stdout.slice(at + 'RESULT '.length);
  let depth = 0, inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try { return JSON.parse(s.slice(0, i + 1)); } catch { return null; }
    }
  }
  return null;
}

/** Every number (and boolean, as 1/0) in a result, at its dotted path. Arrays give `<path>.length`. */
export function flatten(o: unknown, prefix = '', out: Record<string, number> = {}): Record<string, number> {
  if (typeof o === 'number' && Number.isFinite(o)) out[prefix] = o;
  else if (typeof o === 'boolean') out[prefix] = o ? 1 : 0;
  else if (Array.isArray(o)) out[`${prefix}.length`] = o.length;
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  return out;
}

export function gitSha(): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  const r = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: REPO_DIR });
  return r.stdout.toString().trim() || 'unknown';
}

/** The day a record belongs to, for its path in the volume. */
export const day = (iso: string) => iso.slice(0, 10);

// ─── API ────────────────────────────────────────────────────────────────────

export class Api {
  constructor(readonly base: string, private readonly token: string) {}
  async raw(method: string, path: string, init: { body?: BodyInit; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let r: Response;
      try {
        r = await fetch(this.base + path, { method, body: init.body, headers: { Authorization: `Bearer ${this.token}`, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(init.timeoutMs ?? 120_000) });
      } catch (e) { if (attempt < 5) { await sleep(1000 * (attempt + 1)); continue; } throw e; }
      if ((r.status === 429 || r.status === 503) && attempt < 20) { await r.body?.cancel(); await sleep(Math.min(10_000, 1000 * (attempt + 1))); continue; }
      return r;
    }
  }
  async json(method: string, path: string, body?: unknown): Promise<any> {
    const r = await this.raw(method, path, { body: body === undefined ? undefined : JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    const text = await r.text();
    if (!r.ok) { const e: any = new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 200)}`); e.status = r.status; throw e; }
    return text ? JSON.parse(text) : null;
  }
}

/** The bench token: PT_BENCH_TOKEN (CI) or PT_TOKEN (local). Never printed. */
export function benchToken(): string {
  const t = process.env.PT_BENCH_TOKEN || process.env.PT_TOKEN || '';
  if (!t) throw new Error('set PT_BENCH_TOKEN (or PT_TOKEN) to a Development admin API key; see verify/bench/README.md');
  return t;
}

// ─── stores ────────────────────────────────────────────────────────────────

export interface Store {
  readonly where: string;
  /** Saves the record, its artifacts, and appends it to the suite's history. */
  save(rec: BenchRecord, artifacts: Array<{ name: string; path: string }>): Promise<string[]>;
  /** Every record of a suite, oldest first. */
  history(suite: string): Promise<BenchRecord[]>;
  suites(): Promise<string[]>;
  /** An artifact's bytes by the path save() returned. */
  artifact(path: string): Promise<Uint8Array | null>;
}

/** The files API takes absolute paths inside the volume. */
const abs = (p: string) => '/' + p.replace(/^\/+/, '');
const parseJsonl = (s: string): BenchRecord[] => s.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });

/** verify/bench/results/<suite>/<run>.json, <suite>/history.jsonl, artifacts in <suite>/<run>/. */
export class LocalStore implements Store {
  readonly where: string;
  constructor(readonly dir = RESULTS_DIR) { this.where = dir; }
  async save(rec: BenchRecord, artifacts: Array<{ name: string; path: string }>) {
    const sd = join(this.dir, rec.suite);
    mkdirSync(join(sd, rec.run), { recursive: true });
    const paths: string[] = [];
    for (const a of artifacts) {
      const dest = join(sd, rec.run, a.name);
      if (a.path !== dest) writeFileSync(dest, readFileSync(a.path));
      paths.push(`${rec.suite}/${rec.run}/${a.name}`);
    }
    const stored = { ...rec, artifacts: paths };
    writeFileSync(join(sd, `${rec.run}.json`), JSON.stringify(stored, null, 2));
    appendFileSync(join(sd, 'history.jsonl'), JSON.stringify(stored) + '\n');
    return paths;
  }
  async history(suite: string) {
    const p = join(this.dir, suite, 'history.jsonl');
    return existsSync(p) ? parseJsonl(readFileSync(p, 'utf8')) : [];
  }
  async suites() {
    return existsSync(this.dir) ? readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(this.dir, d.name, 'history.jsonl'))).map((d) => d.name) : [];
  }
  async artifact(path: string) {
    const p = join(this.dir, path);
    return existsSync(p) ? new Uint8Array(readFileSync(p)) : null;
  }
}

/**
 * A Platinum volume, through the public files API only:
 *   runs/<suite>/<YYYY-MM-DD>/<run>.json      the record
 *   runs/<suite>/<YYYY-MM-DD>/<run>/<file>    its artifacts (the city render, the log)
 *   index/<suite>.jsonl                       one line per record, appended under If-Match
 * history() reads the index; when it is missing it lists runs/<suite> and reads each record.
 */
export class VolumeStore implements Store {
  readonly where: string;
  private opened = false;
  constructor(private readonly api: Api, readonly volume: string) { this.where = `volume ${volume} on ${api.base}`; }
  private enc = (p: string) => `/v1/volumes/${encodeURIComponent(this.volume)}/files/content?path=${encodeURIComponent(abs(p))}`;
  async open() {
    if (this.opened) return;
    await this.api.json('PUT', `/v1/volumes/${encodeURIComponent(this.volume)}`, {});
    this.opened = true;
  }
  async put(path: string, body: Uint8Array | string, ifMatch?: string | null): Promise<Response> {
    await this.open();
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.byteLength) };
    if (ifMatch) headers['If-Match'] = ifMatch;
    return this.api.raw('PUT', this.enc(path), { body: bytes, headers, timeoutMs: 300_000 });
  }
  async putOk(path: string, body: Uint8Array | string) {
    const r = await this.put(path, body);
    if (!r.ok) throw new Error(`PUT ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
    await r.body?.cancel();
  }
  async get(path: string): Promise<{ bytes: Uint8Array; etag: string | null } | null> {
    await this.open();
    const r = await this.api.raw('GET', this.enc(path), { timeoutMs: 120_000 });
    if (r.status === 404) { await r.body?.cancel(); return null; }
    if (!r.ok) throw new Error(`GET ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
    return { bytes: new Uint8Array(await r.arrayBuffer()), etag: r.headers.get('etag') };
  }
  async list(path: string, recursive = true): Promise<Array<{ path: string; type: string; size: number }>> {
    await this.open();
    const out: any[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const q = new URLSearchParams({ path: abs(path), recursive: recursive ? '1' : '0', limit: '10000', ...(cursor ? { cursor } : {}) });
      const r = await this.api.raw('GET', `/v1/volumes/${encodeURIComponent(this.volume)}/files?${q}`);
      if (r.status === 404) { await r.body?.cancel(); return out; }
      if (!r.ok) throw new Error(`list ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
      const j: any = await r.json();
      out.push(...(j.entries ?? []));
      cursor = j.next_cursor; if (!cursor) break;
    }
    return out;
  }
  /** Appends one line to index/<suite>.jsonl; a concurrent append loses the If-Match race and retries. */
  private async append(suite: string, line: string) {
    const p = `index/${suite}.jsonl`;
    for (let k = 0; k < 8; k++) {
      const cur = await this.get(p);
      const body = (cur ? new TextDecoder().decode(cur.bytes) : '') + line + '\n';
      const r = await this.put(p, body, cur?.etag ?? null);
      if (r.ok) { await r.body?.cancel(); return; }
      const text = await r.text();
      if (r.status !== 412) throw new Error(`append ${p} -> ${r.status} ${text.slice(0, 200)}`);
      await sleep(500 * (k + 1));
    }
    throw new Error(`append ${p}: lost the If-Match race 8 times`);
  }
  async save(rec: BenchRecord, artifacts: Array<{ name: string; path: string }>) {
    const base = `runs/${rec.suite}/${day(rec.at)}`;
    const paths: string[] = [];
    for (const a of artifacts) {
      const p = `${base}/${rec.run}/${a.name}`;
      await this.putOk(p, new Uint8Array(readFileSync(a.path)));
      paths.push(p);
    }
    const stored = { ...rec, artifacts: paths };
    await this.putOk(`${base}/${rec.run}.json`, JSON.stringify(stored, null, 2));
    await this.append(rec.suite, JSON.stringify(stored));
    return paths;
  }
  async history(suite: string) {
    const idx = await this.get(`index/${suite}.jsonl`);
    if (idx) return parseJsonl(new TextDecoder().decode(idx.bytes));
    const files = (await this.list(`runs/${suite}`)).filter((e) => e.type === 'file' && /^\/?runs\/[^/]+\/\d{4}-\d{2}-\d{2}\/[^/]+\.json$/.test(e.path));
    const recs: BenchRecord[] = [];
    for (const f of files) { const g = await this.get(f.path.replace(/^\//, '')); if (g) try { recs.push(JSON.parse(new TextDecoder().decode(g.bytes))); } catch { /* not a record */ } }
    return recs.sort((a, b) => a.at.localeCompare(b.at));
  }
  async suites() {
    const fromIndex = (await this.list('index', false)).filter((e) => e.path.endsWith('.jsonl')).map((e) => basename(e.path, '.jsonl'));
    const fromRuns = (await this.list('runs', false)).filter((e) => e.type === 'dir').map((e) => basename(e.path));
    return [...new Set([...fromIndex, ...fromRuns])].sort();
  }
  async artifact(path: string) { return (await this.get(path))?.bytes ?? null; }
}

export function ensureDir(p: string) { mkdirSync(dirname(p), { recursive: true }); }
