// PTXP — the pure half of /ptxp/app: the API client, what a box is, its ports, and
// the box operations the page drives. Contract (names, metadata keys, disk layout,
// manifest, link): docs/internal/ptxp.md. The `ptxp` CLI (ptxp/) builds against the
// same contract, so a box made by `ptxp` and one shown here are the same object.

import { volPath, volQuery, volFileUrl, attachMountUrl } from '@/lib/volumes';

// ── contract ────────────────────────────────────────────────────────────────
export const META = { kind: 'pt.experience', box: 'pt.box', home: 'pt.home' } as const;
export const BOX_PREFIX = 'box-';
export const HOME_MOUNT = '/home/dev';
export const BOX_USER = 'dev';
export const DEFAULT_HOME = 'home';
export const MANIFEST_PATH = '/.pt/manifest.json';
export const LINK_PORT = 47000;
/** The installer (served by apps/web from ptxp/install.sh), then bare `ptxp`, which onboards.
 *  PTXP is private: the installer and the releases it fetches answer only a key
 *  of an org with PTXP, so the command sends PLATINUM_API_KEY (exported). */
export const INSTALL_CMD = 'curl -fsSL -H "Authorization: Bearer $PLATINUM_API_KEY" https://www.platinum.dev/ptxp/install.sh | sh && ptxp';
/** The org volume every client appends its timed events to (R16). */
export const METRICS_VOLUME = 'ptxp-metrics';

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
  /** A `box-*` sandbox without the `pt.experience` label (see boxesOf). */
  unlabelled: boolean;
  raw: Sbx;
};

const pick = (s: Sbx, ...keys: string[]) => { for (const k of keys) if (s[k] != null) return s[k]; return undefined; };
/**
 * A box's name: the sandbox name without `box-` first (a rename changes it; the
 * API cannot change `pt.box`, which keeps the name the box was made with), then
 * `pt.box`, then the sandbox name or id. The CLI's rule (ptxp-api DevBox::parse).
 */
export function boxName(s: Sbx): string {
  const sn = String(s.name || '');
  const own = sn.startsWith(BOX_PREFIX) ? sn.slice(BOX_PREFIX.length) : '';
  return own || String(s.metadata?.[META.box] || '') || sn || s.id;
}
function toBox(s: Sbx): Box {
  const md = s.metadata || {};
  return {
    id: s.id,
    name: boxName(s),
    sandboxName: String(s.name || s.id),
    state: s.state,
    cpu: Number(s.cpu ?? 0), ramMb: Number(pick(s, 'ramMb', 'ram_mb') ?? 0), diskGb: Number(pick(s, 'diskGb', 'disk_gb') ?? 0),
    region: s.region || undefined,
    startedAt: pick(s, 'startedAt', 'started_at'), createdAt: pick(s, 'createdAt', 'created_at'),
    home: String(md[META.home] || DEFAULT_HOME),
    unlabelled: md[META.kind] !== 'box', raw: s,
  };
}

/**
 * The boxes among an org's sandboxes: `metadata["pt.experience"] === "box"`, or a
 * sandbox named `box-*` that carries no other `pt.experience` label. A root-volume
 * fork drops the copy's metadata until the API fix ships (Known issues), and the
 * CLI renames it `box-<name>` — the same rule `ptxp` lists by.
 */
export const isBoxRow = (s: Sbx) => {
  const kind = s.metadata?.[META.kind];
  return kind === 'box' || (kind == null && String(s.name || '').startsWith(BOX_PREFIX));
};
export function boxesOf(rows: Sbx[]): Box[] {
  return rows.filter((s) => s && s.state !== 'deleted' && s.runtime !== 'cell' && isBoxRow(s)).map(toBox)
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

/**
 * A machine name: letters, digits, `-` and `_`, starting with a letter or digit,
 * up to 48 (it keys files on every linked computer and rides in shell commands).
 * `retired-…` is what `ptxp retire` gives and `auto` is what `ptxp use auto`
 * means. Taken is compared without case (a Mac's disk ignores it). The CLI's
 * rule: ptxp-api renamed::problem.
 */
export const NAME_MAX = 48;
const BOX_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export function boxNameError(raw: string, taken: string[], self = ''): string | null {
  const n = raw.trim();
  if (!n) return 'Enter a name.';
  if (n.length > NAME_MAX) return `At most ${NAME_MAX} characters.`;
  if (!BOX_NAME_RE.test(n)) return 'Letters, digits, - and _, starting with a letter or digit.';
  if (n.toLowerCase().startsWith('retired-')) return 'retired-… names are for retired machines.';
  if (n.toLowerCase() === 'auto') return 'auto is reserved.';
  const clash = taken.find((t) => t !== self && t.toLowerCase() === n.toLowerCase());
  if (clash) return `A machine named ${clash} already exists.`;
  return null;
}

/**
 * Rename a box: the sandbox becomes `box-<name>` (PATCH /v1/sandboxes/:id, the
 * path `ptxp rename` takes). A linked computer's link, pin and windows follow by
 * themselves (the link daemon looks up its machine's name). A 409 is a name
 * another sandbox of the org has.
 */
export async function renameBox(b: Box, name: string): Promise<Box> {
  const n = name.trim();
  try {
    const row = await api.patch<Sbx>(`/v1/sandboxes/${encodeURIComponent(b.id)}`, { name: BOX_PREFIX + n });
    const next = row && typeof row === 'object' && row.id ? toBox({ ...b.raw, ...row }) : null;
    return next && next.name === n ? next : { ...b, name: n, sandboxName: BOX_PREFIX + n };
  } catch (e: any) {
    if (e?.status === 409) throw Object.assign(new Error(`A machine (or sandbox) named ${n} already exists.`), { status: 409 });
    throw e;
  }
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
 * request (what `ptxp fork` sends); a root-volume fork ignores them today, so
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
    // share_fallback "private": run private when node share is unavailable
    // instead of a 409 (an API without the field ignores it).
    await api.post(attachMountUrl(id), { volume: b.home, mount_path: HOME_MOUNT, read_only: false, share: 'node', share_fallback: 'private' });
  }
  return id;
}

// ── ports ───────────────────────────────────────────────────────────────────
// What listens on a box, read over exec from /proc/net/tcp{,6} — the same source
// the link agent reads, so this list is what `ptxp link` forwards. Ports below 1024
// and the link agent's own 47000 are not the user's app.
// After the marker: the linked computer's table as the box's link agent holds it
// (`ptxp local ports -o json`), so the panel says where each port is on that computer.
export const PORTS_MARK = '@@ptxp-local-ports';
export const PORTS_CMD = `cat /proc/net/tcp /proc/net/tcp6 2>/dev/null; echo ${PORTS_MARK}; timeout 3 /usr/local/bin/ptxp local ports -o json 2>/dev/null`;
/** Where the linked computer reaches a box port: `localhost:5433`, shifted when the number was taken there. */
export type Here = { local: number; url?: string; shifted: boolean; why?: string; computer?: string };
export type Port = { port: number; proc?: string; loopback: boolean; here?: Here };
/** Box port → where the linked computer has it, from `ptxp local ports -o json`. */
export function parseHere(json: string): Map<number, Here & { process?: string }> {
  const out = new Map<number, Here & { process?: string }>();
  let v: any;
  try { v = JSON.parse(json); } catch { return out; }
  const t = v?.computers?.[0];
  for (const r of t?.ports ?? []) {
    if (typeof r?.box_port !== 'number' || typeof r?.local_port !== 'number') continue;
    out.set(r.box_port, { local: r.local_port, url: r.url || undefined, shifted: r.local_port !== r.box_port, why: r.why || undefined, computer: t.computer || undefined, process: r.process || undefined });
  }
  return out;
}
export function parsePorts(all: string): Port[] {
  const [out, rest] = all.split(PORTS_MARK);
  const here = parseHere((rest ?? '').trim());
  const by = new Map<number, Port>();
  const add = (port: number, addr: string, proc?: string) => {
    if (!(port >= 1024 && port < 65536) || port === LINK_PORT) return;
    // /proc writes the address little-endian per 32-bit word: 127.x.x.x ends in 7F
    const loopback = /^(127\.|\[?::1\]?$|[0-9A-F]{6}7F$|00000000000000000000000001000000$)/i.test(addr);
    const had = by.get(port);
    by.set(port, { port, proc: had?.proc || proc, loopback: had ? had.loopback && loopback : loopback });
  };
  for (const line of out.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (/^\d+:$/.test(f[0] || '')) {
      // /proc/net/tcp: "sl local rem st …", local = HEXADDR:HEXPORT, st 0A = LISTEN
      if (f[3] !== '0A') continue;
      const [addr, hex] = (f[1] || '').split(':');
      add(parseInt(hex, 16), addr || '');
    } else if (f.length >= 4) {
      // ss: "State Recv-Q Send-Q Local:Port Peer:Port [Process]" (state LISTEN with -l)
      const local = f[3], i = local.lastIndexOf(':');
      if (i < 0) continue;
      const proc = /users:\(\("([^"]+)"/.exec(line)?.[1];
      add(parseInt(local.slice(i + 1), 10), local.slice(0, i), proc);
    }
  }
  for (const p of by.values()) {
    const h = here.get(p.port);
    if (h) { p.here = { local: h.local, url: h.url, shifted: h.shifted, why: h.why, computer: h.computer }; p.proc = p.proc || h.process; }
  }
  return [...by.values()].sort((a, b) => a.port - b.port);
}
export async function listPorts(b: Box): Promise<Port[]> {
  const r = await api.post<any>(`/v1/sandboxes/${encodeURIComponent(b.id)}/exec`, { cmd: PORTS_CMD, timeout_ms: 15000 });
  const res = r?.result ?? r ?? {};
  return parsePorts(String(res.stdout ?? ''));
}

/**
 * A private preview of a port (docs/networking.md): the API answers the `url` and,
 * for a private exposure, its `token`. The URL normally carries it as `?t=`; when
 * only the field does, it is added, so the link opens without a header.
 */
export function previewUrl(r: { url?: string; token?: string } | null | undefined): string | null {
  if (!r?.url) return null;
  try {
    const u = new URL(r.url);
    if (r.token && !u.searchParams.has('t')) u.searchParams.set('t', r.token);
    return u.toString();
  } catch { return null; }
}
export async function exposePort(b: Box, port: number): Promise<string> {
  const r = await api.post<{ url?: string; token?: string }>(`/v1/sandboxes/${encodeURIComponent(b.id)}/expose`, { port, public: false });
  const url = previewUrl(r);
  if (!url) throw new Error(`No preview URL for port ${port}.`);
  return url;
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
// The CLI's palette: running is the one accent, at rest is faint, warn and error
// colour only the glyph (ptxp/DESIGN.md "Palette").
export const stateTone = (s?: string) =>
  s === 'running' ? 'bg-[var(--x-accent)]' : s === 'stopped' || s === 'archived' ? 'bg-[var(--x-faint)]' : TRANSIENT.includes(s || '') ? 'bg-[var(--x-warn)] animate-pulse' : 'bg-[var(--x-err)]';

// ── the link policy (what a box may do on this computer) ────────────────────
// Stored only on the computer (~/.config/platinum/link.json), set with `ptxp link`;
// the defaults are ptxp-link's LinkPolicy::default.
export const LINK_POLICY: { key: string; what: string; dflt: string; on: string; off?: string }[] = [
  { key: 'files', what: 'Read files in your home (symlinks resolved; logins, keys and held-back secrets never).', dflt: '~', on: 'ptxp link --allow-files ~/code,~/Downloads', off: 'ptxp link --allow-files none' },
  { key: 'write', what: 'Write anywhere in those folders, e.g. ptxp local cp build.zip mac:~/Projects (never files that run code).', dflt: 'on', on: 'ptxp link --allow-write', off: 'ptxp link --deny-write' },
  { key: 'open', what: 'Open links in your browser: BROWSER on the box, gh auth login, OAuth callbacks.', dflt: 'on', on: 'ptxp local open <url>' },
  { key: 'clipboard', what: 'Copy and paste through your clipboard, images too (each read shows a notification).', dflt: 'on', on: 'ptxp local copy · paste', off: 'ptxp link --deny-paste' },
  { key: 'exec', what: 'Run a command on this computer (each one is in the link log).', dflt: 'on', on: 'ptxp link --allow-exec', off: 'ptxp link --deny-exec' },
];
