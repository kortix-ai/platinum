// Which workflows an event starts, read from each workflow's own `on:` block,
// so the YAML in .github/workflows stays the single definition of CI.
//
// Covers the filters this repo uses: branches / branches-ignore, tags /
// tags-ignore, paths / paths-ignore (with `!` negation, evaluated in order like
// GitHub does), pull_request types, and schedule crons.
import { Glob } from 'bun';

export type CiEvent =
  // changed: null = unknown (compare failed or truncated): paths filters pass,
  // so a workflow runs rather than silently skipping.
  | { name: 'push'; branch: string; changed: string[] | null }
  // A tag created or moved. GitHub evaluates no paths filter for tags.
  | { name: 'push'; tag: string }
  | { name: 'pull_request'; action: 'opened' | 'synchronize' | 'reopened'; base: string; changed: string[] | null }
  | { name: 'schedule'; at: Date }
  | { name: 'workflow_dispatch' };

type OnBlock = Record<string, Record<string, unknown> | null>;

export function normalizeOn(on: unknown): OnBlock {
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map(e => [String(e), null]));
  if (on && typeof on === 'object') return on as OnBlock;
  return {};
}

const list = (v: unknown): string[] | undefined =>
  v === undefined || v === null ? undefined : (Array.isArray(v) ? v : [v]).map(String);

// GitHub filter-pattern semantics: patterns apply in order, a `!pattern`
// removes what earlier patterns matched, and a list that starts with `!`
// can only exclude.
function matchesPatterns(value: string, patterns: string[]): boolean {
  let hit = false;
  for (const p of patterns) {
    if (p.startsWith('!')) { if (hit && new Glob(p.slice(1)).match(value)) hit = false; }
    else if (!hit && new Glob(p).match(value)) hit = true;
  }
  return hit;
}

function refFilterPasses(cfg: Record<string, unknown> | null, key: 'branches' | 'tags', ref: string): boolean {
  const inc = list(cfg?.[key]);
  const exc = list(cfg?.[`${key}-ignore`]);
  if (inc) return matchesPatterns(ref, inc);
  if (exc) return !matchesPatterns(ref, exc);
  return true;
}

function pathFilterPasses(cfg: Record<string, unknown> | null, changed: string[] | null): boolean {
  const inc = list(cfg?.paths);
  const exc = list(cfg?.['paths-ignore']);
  if (!inc && !exc) return true;
  if (changed === null) return true;
  if (inc) return changed.some(f => matchesPatterns(f, inc));
  return changed.some(f => !matchesPatterns(f, exc!));
}

export function workflowTriggered(on: unknown, ev: CiEvent): boolean {
  const o = normalizeOn(on);
  if (!(ev.name in o)) return false;
  const cfg = o[ev.name] ?? null;
  switch (ev.name) {
    case 'push': {
      const namesTags = Boolean(cfg?.tags || cfg?.['tags-ignore']);
      // A tag runs only the workflows that name tags. GitHub would also fire a
      // bare `push:` block (or one with only paths) for a tag; here a branch
      // workflow never deploys whatever commit somebody tagged.
      if ('tag' in ev) return namesTags && refFilterPasses(cfg, 'tags', ev.tag);
      // A push block that only filters tags never fires for a branch push.
      if (namesTags && !cfg?.branches && !cfg?.['branches-ignore']) return false;
      return refFilterPasses(cfg, 'branches', ev.branch) && pathFilterPasses(cfg, ev.changed);
    }
    case 'pull_request': {
      const types = list(cfg?.types) ?? ['opened', 'synchronize', 'reopened'];
      return types.includes(ev.action) && refFilterPasses(cfg, 'branches', ev.base) && pathFilterPasses(cfg, ev.changed);
    }
    case 'schedule':
      return (Array.isArray(o.schedule) ? o.schedule : []).some(
        (s: { cron?: string }) => typeof s?.cron === 'string' && cronMatches(s.cron, ev.at));
    case 'workflow_dispatch':
      return true;
  }
}

// Five-field cron in UTC, as GitHub evaluates it. Supports *, lists, ranges
// and steps; that is all any schedule here uses.
export function cronMatches(expr: string, at: Date): boolean {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return false;
  const vals = [at.getUTCMinutes(), at.getUTCHours(), at.getUTCDate(), at.getUTCMonth() + 1, at.getUTCDay()];
  const bounds: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  return f.every((field, i) => field.split(',').some(part => {
    const [range, stepS] = part.split('/');
    const step = stepS ? Number(stepS) : 1;
    let [lo, hi] = bounds[i];
    if (range !== '*') {
      const [a, b] = range.split('-').map(Number);
      lo = a; hi = b ?? (stepS ? bounds[i][1] : a);
    }
    const v = i === 4 && vals[i] === 0 && hi === 7 ? 7 : vals[i];
    return v >= lo && v <= hi && (v - lo) % step === 0;
  }));
}
