// The Platinum Experience — the pure half of /experience: the API client, what a box
// is, and the box operations the page drives. Contract (names, metadata keys, disk
// layout, manifest): docs/internal/ptxp.md. The CLI
// (packages/cli/src/commands/box/) builds against the same contract, so a box made
// by `pt` and one shown here are the same object.

import { volPath, volQuery, volFileUrl, attachMountUrl } from '@/lib/volumes';

// ── contract ────────────────────────────────────────────────────────────────
export const META = { kind: 'pt.experience', box: 'pt.box', home: 'pt.home' } as const;
export const BOX_PREFIX = 'box-';
export const HOME_MOUNT = '/home/dev';
export const BOX_USER = 'dev';
export const DEFAULT_HOME = 'home';
export const MANIFEST_PATH = '/.pt/manifest.json';
/** The real CLI install (docs/cli.md), then bare `pt`, which onboards. */
export const INSTALL_CMD = 'npm install -g @platinum-dev/cli && pt';

// ── API ─────────────────────────────────────────────────────────────────────
// Same client the dashboard uses: same-origin /v1 (next.config rewrites it to the
// lane's API origin), the session cookie, no client-held token. A 401 fires the
// auth-lost callback so the page can send the user to sign in.
export type ApiError = Error & { status?: number; body?: any };
let onAuthLost: (() => void) | null = null;
export const setAuthLost = (fn: (() => void) | null) => { onAuthLost = fn; };

async function call<T>(method: string, path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(path, { method, credentials: 'include', ...init });
  if (r.status === 401) { onAuthLost?.(); throw Object.assign(new Error('Your session ended. Sign in again.'), { status: 401 }); }
  const txt = await r.text();
  let body: any = null;
  try { body = txt ? JSON.parse(txt) : null; } catch { body = txt; }
  if (!r.ok) {
    const msg = typeof body === 'string' && body ? body : body?.error || body?.message || `HTTP ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status, body }) as ApiError;
  }
  return body as T;
}
const json = (b: unknown): RequestInit => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(b ?? {}) });
export const api = {
  get: <T = any>(p: string) => call<T>('GET', p),
  post: <T = any>(p: string, b?: unknown) => call<T>('POST', p, json(b)),
  patch: <T = any>(p: string, b?: unknown) => call<T>('PATCH', p, json(b)),
  put: <T = any>(p: string, raw: BodyInit, o: RequestInit = {}) => call<T>('PUT', p, { body: raw, ...o }),
  del: <T = any>(p: string) => call<T>('DELETE', p),
};
/** The volume upload protocol (lib/volumes uploadPlan) takes this shape. */
export const volApi = {
  post: (p: string, b: any) => api.post(p, b),
  put: (p: string, raw: any, o?: any) => api.put(p, raw, { headers: o?.headers }),
};

export const errText = (e: any): string => {
  const b = e?.body && typeof e.body === 'object' ? e.body : null;
  return (b?.error || e?.message || String(e)) + (b?.code ? ` [${b.code}]` : '');
};

// ── boxes ───────────────────────────────────────────────────────────────────
export type Sbx = Record<string, any> & { id: string; name?: string; state: string; metadata?: Record<string, any> };
export type Box = {
  id: string; name: string; sandboxName: string; state: string;
  cpu: number; ramMb: number; diskGb: number; region?: string;
  startedAt?: string; createdAt?: string; home: string;
  /** A fork the API could not label (see isBoxRow): it is a box by lineage. */
  byLineage: boolean;
  raw: Sbx;
};

const pick = (s: Sbx, ...keys: string[]) => { for (const k of keys) if (s[k] != null) return s[k]; return undefined; };
function toBox(s: Sbx, byLineage: boolean): Box {
  const md = s.metadata || {};
  return {
    id: s.id,
    name: String(md[META.box] || String(s.name || s.id).replace(BOX_PREFIX, '')),
    sandboxName: String(s.name || s.id),
    state: s.state,
    cpu: Number(s.cpu ?? 0), ramMb: Number(pick(s, 'ramMb', 'ram_mb') ?? 0), diskGb: Number(pick(s, 'diskGb', 'disk_gb') ?? 0),
    region: s.region || undefined,
    startedAt: pick(s, 'startedAt', 'started_at'), createdAt: pick(s, 'createdAt', 'created_at'),
    home: String(md[META.home] || DEFAULT_HOME),
    byLineage, raw: s,
  };
}

/**
 * The boxes among an org's sandboxes. A box is `metadata["pt.experience"] ===
 * "box"`. One exception: POST /fork of a root-volume sandbox creates the copy
 * with only `metadata.forkedFrom` (the API cannot set metadata after create), so
 * a `box-*` sandbox forked from a box counts too — otherwise a fork made here or
 * by `pt box fork` would vanish from the list.
 */
export function boxesOf(rows: Sbx[]): Box[] {
  const live = rows.filter((s) => s && s.state !== 'deleted' && s.runtime !== 'cell');
  const ids = new Set(live.filter((s) => s.metadata?.[META.kind] === 'box').map((s) => s.id));
  const lineage = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const s of live) {
      if (ids.has(s.id)) continue;
      const from = s.metadata?.forkedFrom;
      if (typeof from === 'string' && ids.has(from) && String(s.name || '').startsWith(BOX_PREFIX)) { ids.add(s.id); lineage.add(s.id); grew = true; }
    }
  }
  return live.filter((s) => ids.has(s.id)).map((s) => toBox(s, lineage.has(s.id)))
    .sort((a, b) => (a.name === 'main' ? -1 : b.name === 'main' ? 1 : a.name.localeCompare(b.name)));
}

export async function listBoxes(): Promise<Box[]> {
  const rows: Sbx[] = [];
  for (let offset = 0, page = 0; page < 10; page++) {
    const r = await api.get<any>('/v1/sandboxes' + volQuery({ paginated: 'true', limit: 200, offset }));
    const batch: Sbx[] = Array.isArray(r) ? r : r?.rows || [];
    rows.push(...batch);
    if (Array.isArray(r) || !r?.has_more || !batch.length) break;
    offset += batch.length;
  }
  return boxesOf(rows);
}

/** The home volume's name: any box's `pt.home`, else `home`. */
export const homeOf = (boxes: Box[]) => boxes.find((b) => b.raw.metadata?.[META.home])?.home || DEFAULT_HOME;

const BOX_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export function boxNameError(raw: string, taken: string[]): string | null {
  const n = raw.trim();
  if (!n) return 'Enter a name.';
  if (!BOX_NAME_RE.test(n)) return 'Lowercase letters, digits and dashes, starting with a letter or digit.';
  if (taken.includes(n)) return `A box named ${n} already exists.`;
  return null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitState(id: string, want: string[], timeoutMs: number): Promise<Sbx> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = await api.get<Sbx>(`/v1/sandboxes/${encodeURIComponent(id)}`);
    if (want.includes(s.state)) return s;
    if (['failed', 'failed-start', 'error'].includes(s.state)) throw new Error(`The box is ${s.state}${s.errorMessage ? ': ' + s.errorMessage : ''}.`);
    if (Date.now() > end) throw new Error(`Still ${s.state} after ${Math.round(timeoutMs / 1000)}s. It may finish on its own; refresh in a moment.`);
    await sleep(1500);
  }
}

export const startBox = (b: Box) => api.post(`/v1/sandboxes/${b.id}/start`);
export const stopBox = (b: Box) => api.post(`/v1/sandboxes/${b.id}/stop`);
export const deleteBox = (b: Box) => api.del(`/v1/sandboxes/${b.id}`);

/**
 * Resize = stop, resize, (the resize cold-boots it). cpu and ram only: a root-volume
 * box cannot change disk_gb (the API answers 409 root_volume).
 */
export async function resizeBox(b: Box, cpu: number, ramMb: number, onStep: (s: string) => void): Promise<void> {
  if (b.state === 'running') {
    onStep('Stopping');
    await stopBox(b);
    await waitState(b.id, ['stopped'], 120_000);
  }
  onStep('Resizing');
  await api.post(`/v1/sandboxes/${b.id}/resize`, { cpu, ram_mb: ramMb });
}

/**
 * Fork a box into a new box on the same home. The name and labels ride on the
 * request (what `pt box fork` sends); a root-volume fork ignores them today, so
 * the copy is renamed afterwards and gets its home attached once it runs.
 */
export async function forkBox(b: Box, name: string, onStep: (s: string) => void): Promise<string> {
  onStep('Saving the disk and forking');
  const out = await api.post<Sbx>(`/v1/sandboxes/${b.id}/fork`, {
    name: BOX_PREFIX + name,
    metadata: { [META.kind]: 'box', [META.box]: name, [META.home]: b.home },
  });
  const id = out.id;
  if (out.name !== BOX_PREFIX + name) {
    onStep('Naming it');
    await api.patch(`/v1/sandboxes/${id}`, { name: BOX_PREFIX + name });
  }
  onStep('Booting');
  await waitState(id, ['running'], 180_000);
  const m = await api.get<any>(`/v1/sandboxes/${id}/volumes`).catch(() => null);
  const mounts: any[] = m?.mounts || [];
  if (!mounts.some((x) => x.mount_path === HOME_MOUNT)) {
    onStep('Attaching your home');
    await api.post(attachMountUrl(id), { volume: b.home, mount_path: HOME_MOUNT, read_only: false, share: 'node' });
  }
  return id;
}

// ── home volume ─────────────────────────────────────────────────────────────
export type Entry = { path: string; type: 'file' | 'dir' | 'symlink' | string; size?: number; mtime?: string };
export async function listDir(vol: string, dir: string): Promise<Entry[]> {
  const out: Entry[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 5; page++) {
    const r: any = await api.get(volPath(vol, '/files') + volQuery({ path: dir, limit: 1000, cursor }));
    out.push(...(r?.entries || []));
    cursor = r?.next_cursor || null;
    if (!cursor) break;
  }
  return out;
}
export async function readText(vol: string, path: string): Promise<string | null> {
  const r = await fetch(volFileUrl(vol, path), { credentials: 'include' });
  if (r.status === 404) return null;
  if (r.status === 401) { onAuthLost?.(); throw Object.assign(new Error('auth'), { status: 401 }); }
  if (!r.ok) {
    const t = await r.text(); let body: any = t; try { body = JSON.parse(t); } catch {}
    // a missing path inside an existing volume is an absent file, not a failure
    if (body?.code === 'path_not_found' || body?.code === 'not_found') return null;
    throw Object.assign(new Error(body?.error || `HTTP ${r.status}`), { status: r.status, body });
  }
  return r.text();
}

// ── manifest ────────────────────────────────────────────────────────────────
export type Manifest = {
  version?: number; created_at?: string; updated_at?: string;
  source?: { hostname?: string; os?: string; user?: string };
  imported?: { kind: string; paths?: string[]; at?: string }[];
  repos?: { name: string; remote?: string; branch?: string; box?: string; dirty_files?: number }[];
  default_agent?: string;
};
export function parseManifest(text: string): Manifest | null {
  try {
    const j = JSON.parse(text);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    return {
      ...j,
      imported: Array.isArray(j.imported) ? j.imported.filter((x: any) => x && typeof x.kind === 'string') : [],
      repos: Array.isArray(j.repos) ? j.repos.filter((x: any) => x && typeof x.name === 'string') : [],
    };
  } catch { return null; }
}

// ── display ─────────────────────────────────────────────────────────────────
export const fmtRam = (mb: number) => (mb >= 1024 ? `${+(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB` : `${mb} MB`);
export function fmtSince(iso?: string, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
export function fmtWhen(iso?: string): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '';
  try { return new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); } catch { return String(iso); }
}
export const TRANSIENT = ['starting', 'stopping', 'resuming', 'restoring', 'creating', 'archiving', 'migrating', 'pending'];
export const stateTone = (s?: string) =>
  s === 'running' ? 'bg-emerald-400' : s === 'stopped' ? 'bg-zinc-500' : TRANSIENT.includes(s || '') ? 'bg-amber-400 animate-pulse' : s === 'archived' ? 'bg-sky-400/70' : 'bg-red-500';
