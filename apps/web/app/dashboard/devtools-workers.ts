// Dev tools fake data for the Workers page (WorkersTab.tsx). LOCAL ONLY: devtools.tsx calls mockWorkers for every
// GET under /v1/workers while the Workers route is in Mock mode. Shapes follow apps/api/src/api/workers.ts and the
// fields WorkersTab reads. Everything is derived from the row index or the worker name, so a refetch shows the same rows.

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const pick = <T,>(xs: T[], i: number) => xs[i % xs.length];

/** A stable 16-hex version id (the API's VERSION shape), from a seed string. */
function hex16(seed: string): string {
  let a = 0x811c9dc5, b = 0x01000193;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    a = Math.imul(a ^ ch, 16777619) >>> 0;
    b = Math.imul(b ^ (ch + i), 2246822519) >>> 0;
  }
  const fmix = (h: number) => {   // murmur3's finalizer: neighbouring seeds land far apart
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
  };
  a = fmix(a ^ b); b = fmix(b + a);
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

type Spec = { name: string; script: string | null; versions: number; activeIdx: number | null; cells: string[]; regions: string[]; kb: number; ageMin: number };

// activeIdx: which version (0 = newest) is active; null = uploaded but never activated, or a deploy-less name.
const SPECS: Spec[] = [
  { name: 'email-agent',   script: 'email-agent',   versions: 6, activeIdx: 0,    cells: ['running', 'running', 'starting', 'stopped'], regions: ['eu-west', 'us-east'], kb: 412, ageMin: 60 * 24 * 21 },
  { name: 'scraper',       script: 'scraper',       versions: 4, activeIdx: 1,    cells: ['running', 'stopped'],                        regions: ['us-east'],            kb: 1_870, ageMin: 60 * 24 * 12 },
  { name: 'pr-reviewer',   script: 'pr-reviewer',   versions: 3, activeIdx: 0,    cells: ['running'],                                   regions: ['eu-west'],            kb: 268, ageMin: 60 * 24 * 6 },
  { name: 'nightly-evals', script: 'nightly-evals', versions: 2, activeIdx: null, cells: [],                                            regions: ['us-east'],            kb: 954, ageMin: 60 * 24 * 2 },
  // Cells created for a name nobody deployed: the list still shows it (script and version null), as the API does.
  { name: 'support-triage', script: null,           versions: 0, activeIdx: null, cells: ['stopped', 'starting'],                       regions: ['eu-west'],            kb: 0, ageMin: 60 * 9 },
];

function specs(count: number): Spec[] {
  return SPECS.slice(0, Math.max(1, Math.min(count, SPECS.length)));
}

function versionsOf(s: Spec, wi: number) {
  // Newest first, spaced out back to the worker's first upload; sizes drift a little between deploys.
  return Array.from({ length: s.versions }, (_, i) => {
    const step = s.versions > 1 ? Math.floor(s.ageMin / s.versions) : s.ageMin;
    return {
      version: hex16(`${s.name}:${i}`),
      script_name: s.script,
      // An old version celld deployed straight to the bucket has no index, so no size (bytes: null) — the oldest one here.
      bytes: i === s.versions - 1 && s.versions > 3 ? null : Math.round((s.kb + ((i * 37 + wi * 11) % 90) - 45) * 1024),
      uploaded_at: ago(45 + i * step + wi * 17),
      active: s.activeIdx === i,
    };
  });
}

function activeVersion(s: Spec): string | null {
  return s.activeIdx == null ? null : hex16(`${s.name}:${s.activeIdx}`);
}

function cellsOf(s: Spec, wi: number) {
  // The API returns { id, state } per cell; name, region and created_at ride along for anyone who renders them.
  return s.cells.map((state, i) => ({
    id: `sbx_cell${wi + 1}${String(i + 1).padStart(3, '0')}`,
    state,
    name: `${s.name}-${i + 1}`,
    runtime: 'cell',
    worker: s.name,
    region: pick(s.regions, i),
    created_at: ago(state === 'starting' ? 1 + i : 60 * (i + 1) * (wi + 2)),
  }));
}

function list(count: number) {
  return specs(count).map((s, wi) => ({ name: s.name, script_name: s.script, version: activeVersion(s), cells: cellsOf(s, wi).length }));
}

function find(name: string, count: number): [Spec, number] | null {
  const all = specs(count);
  const wi = all.findIndex((s) => s.name === name);
  return wi < 0 ? null : [all[wi], wi];
}

function detail(name: string, count: number) {
  const hit = find(name, count);
  if (!hit) return null;
  const [s, wi] = hit;
  const version = activeVersion(s);
  return {
    name,
    script_name: version ? s.script : null,
    version,
    prefix: version ? `deploy/${s.script}/${version}` : null,
    cells: cellsOf(s, wi).map(({ id, state }) => ({ id, state })),
  };
}

function versions(name: string, count: number) {
  const hit = find(name, count);
  if (!hit) return null;
  const [s, wi] = hit;
  return { name, active: activeVersion(s), versions: versionsOf(s, wi) };
}

/**
 * The fake body for a GET under /v1/workers, or undefined for a path this does not mock (the live body passes through).
 *   /v1/workers                 → { workers: [{ name, script_name, version, cells }] }
 *   /v1/workers/:name           → { name, script_name, version, prefix, cells: [{ id, state }] }
 *   /v1/workers/:name/versions  → { name, active, versions: [{ version, script_name, bytes, uploaded_at, active }] }
 */
export function mockWorkers(path: string, _url: URL, _live: any, count: number): any | undefined {
  const parts = path.replace(/\/+$/, '').split('/').slice(3).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  if (parts.length === 0) return { workers: list(count) };
  if (parts.length === 1) return detail(parts[0], count) ?? undefined;
  if (parts.length === 2 && parts[1] === 'versions') return versions(parts[0], count) ?? undefined;
  return undefined;
}

/**
 * The Workers drawer also reads each cell by id (GET /v1/sandboxes/:id) and its logs (/v1/sandboxes/:id/logs):
 * answers those for the fake cell ids (sbx_cell…) so the drawer shows names, times and a log, not 404s.
 */
export function mockWorkerCell(path: string, count: number): any | undefined {
  const m = path.match(/^\/v1\/sandboxes\/(sbx_cell[0-9]+)(\/logs)?\/?$/);
  if (!m) return undefined;
  const cell = specs(count).flatMap((s, wi) => cellsOf(s, wi)).find((x) => x.id === m[1]);
  if (!cell) return undefined;
  if (m[2]) {
    const t = (min: number) => ago(min).slice(11, 19);
    return {
      source: 'stdout', path: '/var/log/cell/stdout.log', sources: ['stdout', 'stderr'], exists: true, truncated: false,
      lines: cell.state === 'running'
        ? [`${t(12)} boot ${cell.worker} on ${cell.region}`, `${t(11)} listening on :8080`, `${t(6)} job accepted`, `${t(5)} job done in 1.8 s`, `${t(1)} idle`]
        : [`${t(30)} boot ${cell.worker} on ${cell.region}`, `${t(20)} stopped`],
    };
  }
  return { ...cell, createdAt: cell.created_at, template: null, templateName: cell.worker, metadata: {} };
}
