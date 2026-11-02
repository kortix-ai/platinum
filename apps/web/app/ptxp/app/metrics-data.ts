// PTXP metrics — the pure half of the Metrics view (R16, docs/internal/ptxp.md
// "Metrics and the hill-climb loop"). Every ptxp client appends one JSON line per
// timed operation to the org's `ptxp-metrics` volume at
// /events/<yyyy-mm-dd>/<client-id>.jsonl; this reads them back through the volume
// files API and folds them into per-op percentiles, daily trends and per-box
// spawn/start history. Lines that are not events are skipped, never fatal: the
// store is append-only from many client versions.

import { volPath, volQuery } from '@/lib/volumes';
import { METRICS_VOLUME } from './lib';

export type Ev = {
  ts: number; op: string; ms: number; ok: boolean;
  error_code?: string; bytes?: number; box?: string; sandbox_id?: string;
  region?: string; host_id?: string; lane?: string; ptxp_version?: string;
  phases?: Record<string, number>; client: string;
};

export function parseEvents(text: string, client: string): Ev[] {
  const out: Ev[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let j: any;
    try { j = JSON.parse(line); } catch { continue; }
    if (!j || typeof j !== 'object' || typeof j.op !== 'string') continue;
    const ts = typeof j.ts === 'number' ? (j.ts < 1e12 ? j.ts * 1000 : j.ts) : Date.parse(j.ts);
    const ms = Number(j.ms);
    if (!Number.isFinite(ts) || !Number.isFinite(ms) || ms < 0) continue;
    const phases: Record<string, number> = {};
    if (j.phases && typeof j.phases === 'object') for (const [k, v] of Object.entries(j.phases)) if (Number.isFinite(Number(v))) phases[k] = Number(v);
    const str = (v: any) => (typeof v === 'string' && v ? v : undefined);
    out.push({
      ts, op: j.op, ms, ok: j.ok !== false,
      error_code: str(j.error_code), bytes: Number.isFinite(Number(j.bytes)) ? Number(j.bytes) : undefined,
      box: str(j.box), sandbox_id: str(j.sandbox_id), region: str(j.region), host_id: str(j.host_id),
      lane: str(j.lane), ptxp_version: str(j.ptxp_version),
      phases: Object.keys(phases).length ? phases : undefined, client,
    });
  }
  return out;
}

/** Nearest-rank percentile of an ascending array: always an observed value. */
export function pct(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}
const asc = (xs: number[]) => [...xs].sort((a, b) => a - b);
const median = (xs: number[]) => pct(asc(xs), 0.5);

export const DAY = 86_400_000;
export const dayOf = (ts: number) => new Date(ts).toISOString().slice(0, 10);

export type DayPoint = { day: string; n: number; p50: number; p90: number; p99: number };
export function daily(evs: Ev[]): DayPoint[] {
  const by = new Map<string, number[]>();
  for (const e of evs) if (e.ok) { const d = dayOf(e.ts); (by.get(d) || by.set(d, []).get(d)!).push(e.ms); }
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([day, xs]) => {
    const s = asc(xs);
    return { day, n: s.length, p50: pct(s, 0.5), p90: pct(s, 0.9), p99: pct(s, 0.99) };
  });
}

export type OpStat = {
  op: string; n: number; fails: number; p50: number; p90: number; p99: number; last: number;
  days: DayPoint[];
  /** The latest day's p50 against the median of the days before it, as the loop flags (> 20 %). */
  drift: number | null;
};
export function opStats(evs: Ev[]): OpStat[] {
  const by = new Map<string, Ev[]>();
  for (const e of evs) (by.get(e.op) || by.set(e.op, []).get(e.op)!).push(e);
  return [...by].map(([op, es]) => {
    const s = asc(es.filter((e) => e.ok).map((e) => e.ms));
    const days = daily(es);
    const prior = days.slice(-8, -1).map((d) => d.p50);
    const last = days[days.length - 1];
    const base = prior.length ? median(prior) : NaN;
    return {
      op, n: es.length, fails: es.filter((e) => !e.ok).length,
      p50: pct(s, 0.5), p90: pct(s, 0.9), p99: pct(s, 0.99),
      last: Math.max(...es.map((e) => e.ts)), days,
      drift: last && Number.isFinite(base) && base > 0 ? last.p50 / base - 1 : null,
    };
  }).sort((a, b) => b.n - a.n || a.op.localeCompare(b.op));
}

/** The median of each phase over an op's successful events, in first-seen order. */
export function phaseMedians(evs: Ev[]): { phase: string; ms: number; n: number }[] {
  const by = new Map<string, number[]>();
  for (const e of evs) if (e.ok && e.phases) for (const [k, v] of Object.entries(e.phases)) (by.get(k) || by.set(k, []).get(k)!).push(v);
  return [...by].map(([phase, xs]) => ({ phase, ms: median(xs), n: xs.length }));
}

// A box coming up: what "spawn/start history" means. Bench spawns count too.
export const SPAWN_OPS = ['box.create', 'box.fork', 'box.start', 'bench.spawn', 'bench.fork', 'bench.start'];
export const spawnKind = (op: string): 'create' | 'fork' | 'start' =>
  op.endsWith('.fork') ? 'fork' : op.endsWith('.start') ? 'start' : 'create';
export type BoxHistory = { box: string; events: Ev[]; p50: number; last: Ev };
export function boxHistory(evs: Ev[]): BoxHistory[] {
  const by = new Map<string, Ev[]>();
  for (const e of evs) {
    if (!SPAWN_OPS.includes(e.op)) continue;
    const k = e.box || e.sandbox_id || '(unnamed)';
    (by.get(k) || by.set(k, []).get(k)!).push(e);
  }
  return [...by].map(([box, es]) => {
    es.sort((a, b) => a.ts - b.ts);
    return { box, events: es, p50: median(es.filter((e) => e.ok).map((e) => e.ms)), last: es[es.length - 1] };
  }).sort((a, b) => (a.box === 'main' ? -1 : b.box === 'main' ? 1 : b.last.ts - a.last.ts));
}

// ── reading the store ───────────────────────────────────────────────────────
export type Store = { missing: boolean; events: Ev[]; files: number; skipped: number };
type Get = (path: string) => Promise<any>;
type Read = (vol: string, path: string) => Promise<string | null>;

async function pool<T, R>(xs: T[], width: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(width, xs.length) }, async () => {
    while (i < xs.length) { const k = i++; out[k] = await fn(xs[k]); }
  }));
  return out;
}

async function list(get: Get, vol: string, dir: string): Promise<{ path: string; type: string }[]> {
  const out: { path: string; type: string }[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 5; page++) {
    const r: any = await get(volPath(vol, '/files') + volQuery({ path: dir, limit: 1000, cursor }));
    out.push(...(r?.entries || []));
    cursor = r?.next_cursor || null;
    if (!cursor) break;
  }
  return out;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_FILES = 600;
/**
 * Every event from the last `days` days. Day folders outside the window are never
 * listed; files are read 8 at a time, newest day first, up to MAX_FILES. A missing
 * volume or /events folder is an empty store, not an error.
 */
export async function loadStore(get: Get, read: Read, days: number, now = Date.now(), vol = METRICS_VOLUME): Promise<Store> {
  let dirs: { path: string; type: string }[];
  try { dirs = await list(get, vol, '/events'); } catch (e: any) {
    const code = e?.body?.code;
    if (e?.status === 404 || code === 'volume_not_found' || code === 'path_not_found' || code === 'not_found') return { missing: true, events: [], files: 0, skipped: 0 };
    throw e;
  }
  const from = dayOf(now - (days - 1) * DAY);
  const want = dirs.filter((d) => d.type === 'dir').map((d) => d.path.split('/').pop() || '')
    .filter((d) => DAY_RE.test(d) && d >= from).sort().reverse();
  const perDay = await pool(want, 6, (d) => list(get, vol, `/events/${d}`).catch(() => []));
  const files = perDay.flat().filter((f) => f.type === 'file' && f.path.endsWith('.jsonl'));
  const take = files.slice(0, MAX_FILES);
  const texts = await pool(take, 8, async (f) => {
    const t = await read(vol, f.path).catch(() => null);
    return t ? parseEvents(t, (f.path.split('/').pop() || '').replace(/\.jsonl$/, '')) : [];
  });
  const cut = now - days * DAY;
  return { missing: false, events: texts.flat().filter((e) => e.ts >= cut), files: take.length, skipped: files.length - take.length };
}

// ── display ─────────────────────────────────────────────────────────────────
export function fmtMs(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1) return '<1 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}
