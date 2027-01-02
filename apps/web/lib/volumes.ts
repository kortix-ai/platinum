// Volumes: the pure half of the dashboard's volume pages. Paths, names, the
// sandbox-create mount map, and the missing-blocks upload protocol
// (POST /files/upload → PUT each missing block → POST /commit). Nothing here
// renders; VolumesTab.tsx and the spawn modal consume it.

/** One image block and one upload chunk: file bytes [i MiB, (i+1) MiB). */
export const VOL_BLOCK_SIZE = 1_048_576;
/** Block PUTs in flight per upload. */
export const VOL_UPLOAD_WIDTH = 16;
/** POST /v1/sandboxes refuses a ninth mount. */
export const VOL_MAX_MOUNTS = 8;
/** Server bounds for one upload plan. A bigger drop is split into several plans (and commits). */
export const VOL_PLAN_MAX_FILES = 10_000;
export const VOL_PLAN_MAX_BLOCKS = 1_000_000;
/** Inline preview bounds. Anything bigger is a download. */
export const VOL_PREVIEW_TEXT_BYTES = 256 * 1024;
export const VOL_PREVIEW_IMAGE_BYTES = 16 * 1024 * 1024;

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const ID_RE = /^vol_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Why a volume name is refused, or null. Mirrors the API's own rule. */
export function volumeNameError(raw: string): string | null {
  const name = String(raw ?? '').trim();
  if (!name) return 'Enter a name.';
  if (!NAME_RE.test(name)) return 'Use up to 63 letters, numbers, dots, dashes or underscores, starting with a letter or number.';
  if (/^vol_/i.test(name)) return 'Names starting with vol_ are volume ids.';
  if (/^tmp-/i.test(name)) return 'Names starting with tmp- are reserved for temporary volumes.';
  if (name.toLowerCase() === 'limits') return '"limits" is reserved.';
  return null;
}

export const isVolumeId = (s: string) => ID_RE.test(s);

/** The route prefix for one volume. A name and an id both address it. */
export const volPath = (v: string, suffix = '') => `/v1/volumes/${encodeURIComponent(v)}${suffix}`;

/** `?path=…&at=…` with `at` omitted for head. */
export function volQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const q = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
  return q.length ? '?' + q.join('&') : '';
}

/** The GET that streams a file. Used as a plain link so the browser writes it to disk as it arrives. */
export const volFileUrl = (v: string, path: string, at?: string | null) =>
  volPath(v, '/files/content') + volQuery({ path, at: at || undefined });

/** Collapse `//`, `.` and `..` (clamped at the root) into an absolute POSIX path. */
export function normalizeVolPath(raw: string): string {
  const out: string[] = [];
  for (const part of String(raw ?? '').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { out.pop(); continue; }
    out.push(part);
  }
  return '/' + out.join('/');
}
export const joinVolPath = (dir: string, name: string) => normalizeVolPath(`${dir}/${name}`);
export const volParent = (p: string) => normalizeVolPath(p + '/..');
export const volBase = (p: string) => normalizeVolPath(p).split('/').pop() || '/';

/** Breadcrumb segments for a directory: [{label, path}] starting at the root. */
export function volCrumbs(dir: string): { label: string; path: string }[] {
  const parts = normalizeVolPath(dir).split('/').filter(Boolean);
  const out = [{ label: '/', path: '/' }];
  let acc = '';
  for (const p of parts) { acc += '/' + p; out.push({ label: p, path: acc }); }
  return out;
}

/** True when one mount path contains the other (or they are equal). */
export function mountPathsOverlap(a: string, b: string): boolean {
  const x = normalizeVolPath(a), y = normalizeVolPath(b);
  if (x === y) return true;
  return x.startsWith(y === '/' ? '/' : y + '/') || y.startsWith(x === '/' ? '/' : x + '/');
}

export type MountRow = { volume: string; mountPath: string; readOnly: boolean; subdir: string };
export type MountSpec = { volume: string; read_only: boolean; subdir?: string };

/**
 * The `volumes` map POST /v1/sandboxes takes, or the first reason it would be
 * refused. Rows with no volume picked are ignored, so an empty row never blocks
 * a create. The server re-validates the guest-side blocked prefixes.
 */
export function buildMountMap(rows: MountRow[]): { map: Record<string, MountSpec> | null; error: string | null } {
  const live = (rows || []).filter(r => r && r.volume);
  if (!live.length) return { map: null, error: null };
  if (live.length > VOL_MAX_MOUNTS) return { map: null, error: `A sandbox takes at most ${VOL_MAX_MOUNTS} volume mounts.` };
  const map: Record<string, MountSpec> = {};
  const paths: string[] = [];
  for (const r of live) {
    const raw = String(r.mountPath ?? '').trim();
    if (!raw.startsWith('/')) return { map: null, error: `Mount path "${raw || '(empty)'}" must be absolute, like /data.` };
    const p = normalizeVolPath(raw);
    if (p === '/') return { map: null, error: 'A volume cannot be mounted at /.' };
    const clash = paths.find(q => mountPathsOverlap(p, q));
    if (clash) return { map: null, error: clash === p ? `Two volumes use ${p}.` : `${p} and ${clash} overlap. Use separate paths.` };
    paths.push(p);
    const sub = String(r.subdir ?? '').trim();
    const subdir = sub ? normalizeVolPath(sub) : '';
    map[p] = { volume: r.volume, read_only: !!r.readOnly, ...(subdir && subdir !== '/' ? { subdir } : {}) };
  }
  return { map, error: null };
}

// ── live attach / detach ─────────────────────────────────────────────────────

/** The guest directories no volume may cover. Mirrors the API's rule. */
const BLOCKED_GUEST_PREFIXES = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var'];

/**
 * POST target for a live attach. The mount path travels in the body
 * (`mount_path`), so the URL carries no encoded slashes for a proxy to mangle.
 */
export const attachMountUrl = (sandboxId: string) => `/v1/sandboxes/${encodeURIComponent(sandboxId)}/volumes/attach`;

/** DELETE target for a detach. A read-only mount has nothing to commit. */
export const detachMountUrl = (sandboxId: string, mountId: string, readOnly: boolean) =>
  `/v1/sandboxes/${encodeURIComponent(sandboxId)}/volumes/${encodeURIComponent(mountId)}?commit=${readOnly ? 'false' : 'true'}`;

/**
 * The attach body for one live mount, or the first reason it would be refused.
 * `taken` is the sandbox's current mount paths, when known.
 */
export function buildAttach(
  f: { volume: string; mountPath: string; readOnly: boolean; subdir: string },
  taken: string[] = [],
): { body: { volume: string; mount_path: string; read_only: boolean; subdir: string } | null; error: string | null } {
  if (!f.volume) return { body: null, error: 'Pick a volume.' };
  const raw = String(f.mountPath ?? '').trim();
  if (!raw.startsWith('/')) return { body: null, error: `Mount path "${raw || '(empty)'}" must be absolute, like /data.` };
  const p = normalizeVolPath(raw);
  if (p === '/') return { body: null, error: 'A volume cannot be mounted at /.' };
  const blocked = BLOCKED_GUEST_PREFIXES.find(b => p === b || p.startsWith(b + '/'));
  if (blocked) return { body: null, error: `${blocked} is a system folder. Pick another path, like /data.` };
  const clash = taken.find(t => mountPathsOverlap(p, t));
  if (clash) return { body: null, error: clash === normalizeVolPath(p) ? `${p} already has a volume mounted.` : `${p} overlaps the mount at ${clash}.` };
  const sub = String(f.subdir ?? '').trim();
  const subdir = sub ? normalizeVolPath(sub) : '';
  return { body: { volume: f.volume, mount_path: p, read_only: !!f.readOnly, subdir: subdir === '/' ? '' : subdir }, error: null };
}

/** Human text for a failed attach or detach. Falls back to the server message. */
export function mountErrorText(e: any): string {
  const body = e?.body && typeof e.body === 'object' ? e.body : null;
  const msg = String(body?.error || e?.message || e);
  if (body?.requires_volume_host) return 'No host with room can mount this volume right now. Try again shortly.';
  switch (body?.code) {
    case 'quota_exceeded': return `This sandbox already has ${body.max ?? 'the most'} volume mounts. Unmount one first.`;
    case 'volume_busy': return 'Files under the mount are still open in the sandbox. Close them and try again' + (holdersText(body) || '.');
    case 'read_only_mount': return 'This mount is read-only, so there is nothing to commit.';
    case 'template_lacks_volume_support': return "This sandbox's template was built before volumes were available. Build a new template from any image, then create the sandbox from it.";
    case 'template_lacks_shared_volume_support': return "This sandbox's template is too old for Drives. Build a new template from any image, then create the sandbox from it.";
    case 'sandbox_not_running': return 'The sandbox is not running. Start it, then try again.';
    case 'path_exists': return `${body.path ?? 'That path'} already has a volume mounted. Pick another mount path.`;
    case 'volume_not_found': return 'That volume no longer exists.';
    case 'sub_path_too_large': return 'That subdir is too large to mount on its own. Mount the whole volume, or a smaller folder.';
    case 'insufficient_scope': return 'You do not have permission to mount volumes here.';
    case 'commit_failed': return 'The changes could not be committed. Nothing was lost; try again.';
    case 'unavailable': return 'The volume could not be mounted right now. Try again in a few seconds.';
    case 'conflict': return /host cannot mount/.test(msg)
      ? "This sandbox's host cannot reach this volume's storage. Stop and start the sandbox to move it, then try again."
      : msg;
    case 'bad_request': return msg.replace(/^mount_path/, 'Mount path').replace(/^subdir/, 'Subdir');
  }
  return volErrorText(e);
}

/** A first free mount path for a volume name: /mnt/<name>, then /mnt/<name>-2… */
export function suggestMountPath(name: string, taken: string[]): string {
  const base = '/mnt/' + (String(name || 'data').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'data');
  let p = base, i = 2;
  while (taken.some(t => normalizeVolPath(t) === p)) p = `${base}-${i++}`;
  return p;
}

// ── display ──────────────────────────────────────────────────────────────

export function fmtVolBytes(n: any): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 ** 2) return (n / 1024).toFixed(1) + ' KiB';
  if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(1) + ' MiB';
  return (n / 1024 ** 3).toFixed(n < 10 * 1024 ** 3 ? 2 : 1) + ' GiB';
}

/** `vc_01J…XYZ` → `vc_…XYZ12`: enough to tell commits apart in a timeline. */
export const shortCommit = (id: any) => typeof id === 'string' && id.length > 12 ? `${id.slice(0, 3)}…${id.slice(-6).toLowerCase()}` : String(id ?? '');

/** Who wrote a commit, as the tail of its title: "in the dashboard", "from sandbox …". */
export function commitAuthor(author: any): { via: string; detail: string | null; kind: 'sandbox' | 'api' | 'system' } {
  const k = author?.kind;
  if (k === 'sandbox') return { via: 'from sandbox', detail: author?.id ?? null, kind: 'sandbox' };
  if (k === 'api_key') return { via: 'with an API key', detail: author?.id ?? null, kind: 'api' };
  if (k === 'user') return { via: 'in the dashboard', detail: author?.email ?? null, kind: 'api' };
  return { via: 'by the platform', detail: null, kind: 'system' };
}

const KIND_LABEL: Record<string, string> = {
  init: 'Created', fork: 'Forked', fast: 'Committed', merge: 'Merged', side: 'Side commit', api: 'Edited',
  restore: 'Restored', import: 'Imported', orphan: 'Recovered',
};
export const commitKindLabel = (kind: any) => KIND_LABEL[String(kind)] ?? 'Committed';

/** Toast line for a CommitResult. Names overwritten paths when a merge replaced newer work. */
export function commitResultLine(verb: string, r: any): string {
  const id = r?.commit_id ? ` · ${shortCommit(r.commit_id)}` : '';
  if (r?.outcome === 'noop') return `${verb}: nothing changed`;
  if (r?.outcome === 'queued') return `${verb}: queued behind another commit${id}`;
  const n = Number(r?.overwritten_count ?? 0);
  return n > 0 ? `${verb}${id} · replaced ${n} newer path${n === 1 ? '' : 's'}` : `${verb}${id}`;
}

/** ` · held by bash (pid 12, cwd /data)…` for a volume_busy body, or ''. */
function holdersText(body: any): string {
  const hs = Array.isArray(body?.holders) ? body.holders : [];
  return hs.length
    ? ' · held by ' + hs.slice(0, 4).map((x: any) => `${x.comm ?? '?'} (pid ${x.pid}, ${x.kind}${x.path ? ' ' + x.path : ''})`).join(', ') + (hs.length > 4 ? ` +${hs.length - 4}` : '')
    : '';
}

/**
 * One readable line for a failed volume call: the server message, its code in
 * brackets, and the holders or mounts a volume_busy carries.
 */
export function volErrorText(e: any): string {
  const body = e?.body && typeof e.body === 'object' ? e.body : null;
  const msg = body?.error || e?.message || String(e);
  const code = body?.code ? ` [${body.code}]` : '';
  const holders = holdersText(body);
  const mounts = Array.isArray(body?.mounts) && body.mounts.length
    ? ' · mounted by ' + body.mounts.slice(0, 4).map((m: any) => `${m.sandbox_id} at ${m.mount_path}`).join(', ') + (body.mounts.length > 4 ? ` +${body.mounts.length - 4}` : '')
    : '';
  return msg + code + holders + mounts;
}

const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|ndjson|ya?ml|toml|ini|cfg|conf|env|csv|tsv|log|xml|html?|css|scss|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|graphql|proto|lock|gitignore|dockerfile|makefile|tf|lua|r|swift|scala|vue|svelte)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;

/** What the inline preview can show for this entry, or null (download only). */
export function previewKind(name: string, size: number): 'text' | 'image' | 'maybe-text' | null {
  if (IMAGE_EXT.test(name)) return size <= VOL_PREVIEW_IMAGE_BYTES ? 'image' : null;
  if (TEXT_EXT.test(name) || /^(Dockerfile|Makefile|README|LICENSE)$/i.test(name)) return 'text';
  // No extension or an unknown one: read the head and sniff for binary.
  return 'maybe-text';
}

/** A NUL in the first bytes means binary. */
export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

// ── upload protocol ─────────────────────────────────────────────────────────

export type UploadItem = { file: Blob & { lastModified?: number }; path: string };
export type HashedItem = UploadItem & { blocks: string[] };
/** `bytes` counts file bytes sent; `wire`, what went over the network after compression. */
export type UploadPhase = { phase: 'hashing' | 'planning' | 'uploading' | 'committing'; done: number; total: number; bytes?: number; wire?: number; unit?: 'file' };

const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');

/** SHA-256 of each 1 MiB chunk of a file. An empty file has no chunks. */
export async function hashChunks(file: Blob): Promise<string[]> {
  const out: string[] = [];
  for (let off = 0; off < file.size; off += VOL_BLOCK_SIZE) {
    const buf = await file.slice(off, Math.min(file.size, off + VOL_BLOCK_SIZE)).arrayBuffer();
    out.push(hex(await crypto.subtle.digest('SHA-256', buf)));
  }
  return out;
}

// Reads the bytes first: Bun's stream() of a sliced Blob runs past the slice's end.
async function deflate(b: Blob): Promise<Blob> {
  const src = new Response(await b.arrayBuffer()).body!;
  return new Response(src.pipeThrough(new CompressionStream('deflate-raw' as CompressionFormat))).blob();
}

/**
 * The block as a raw DEFLATE stream when that saves at least 10%, else null.
 * A 64 KiB sample from the middle is tried first, so media, archives and
 * model weights cost one small compression per block, not a whole one.
 */
export async function deflateIfSmaller(chunk: Blob): Promise<Blob | null> {
  if (chunk.size < 4096 || typeof CompressionStream === 'undefined') return null;
  try {
    const at = Math.max(0, Math.floor(chunk.size / 2) - (32 << 10));
    const sample = chunk.slice(at, at + (64 << 10));
    if ((await deflate(sample)).size > sample.size * 0.9) return null;
    const packed = await deflate(chunk);
    return packed.size <= chunk.size * 0.9 ? packed : null;
  } catch {
    return null; // a browser without deflate-raw sends raw
  }
}

/** Splits hashed files into plans the server accepts (≤10k files, ≤1M blocks each). */
export function planBatches<T extends { blocks: string[] }>(items: T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [], blocks = 0;
  for (const it of items) {
    if (cur.length && (cur.length >= VOL_PLAN_MAX_FILES || blocks + it.blocks.length > VOL_PLAN_MAX_BLOCKS)) {
      out.push(cur); cur = []; blocks = 0;
    }
    cur.push(it); blocks += it.blocks.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** The minimal slice of the dashboard's api wrapper the upload needs. */
export type VolApi = {
  post: (p: string, body: any, o?: any) => Promise<any>;
  put: (p: string, raw: any, o?: any) => Promise<any>;
};

/**
 * Runs fn over items, width at a time. After a failure no new item starts, and
 * the ones in flight finish before the first error is thrown, so a caller that
 * plans again sees every block that did land.
 */
async function pool<T>(items: T[], width: number, fn: (it: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failed: unknown[] = [];
  const run = async () => {
    while (next < items.length && !failed.length) {
      const i = next++;
      try { await fn(items[i]); } catch (e) { failed.push(e); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, run));
  if (failed.length) throw failed[0];
}

/** The gateway no longer has the plan: it restarted, or the plan lapsed. Not one that another call committed. */
const planLost = (e: any) => e?.status === 404 && e?.body?.code === 'not_found' && e.body.committed !== true;

/**
 * Plan → blocks → commit. Only the blocks the server says it is missing are
 * sent; a re-upload of known bytes sends none. The gateway keeps a plan in its
 * memory, so a restart loses it with the upload under way: that one is planned
 * again, and the blocks already stored are not sent twice. As often as a plan
 * has less left to send than the one before, and three times without that, as
 * the SDKs do. Throws the API error (err.body carries `code`, `paths`,
 * `missing`).
 */
export async function uploadPlan(
  api: VolApi, vol: string, items: HashedItem[], dirs: string[], overwrite: boolean,
  onProgress?: (p: UploadPhase) => void,
): Promise<any> {
  let left = Infinity;
  for (let stale = 0; ;) {
    const plan = await planUpload(api, vol, items, dirs, overwrite, onProgress);
    const missing = plan?.missing?.length ?? 0;
    stale = missing < left ? 0 : stale + 1;
    left = missing;
    try {
      return await sendPlan(api, vol, plan, items, onProgress);
    } catch (e) {
      if (!planLost(e) || stale >= 3) throw e;
    }
  }
}

async function planUpload(api: VolApi, vol: string, items: HashedItem[], dirs: string[], overwrite: boolean, onProgress?: (p: UploadPhase) => void): Promise<any> {
  onProgress?.({ phase: 'planning', done: 0, total: items.length });
  return api.post(volPath(vol, '/files/upload'), {
    overwrite,
    files: items.map(it => ({
      path: it.path, size: it.file.size, mode: 420,
      mtime: Math.floor(Number(it.file.lastModified ?? Date.now())),
      blocks: it.blocks,
    })),
    dirs,
  }, { quiet: true });
}

/** The missing blocks of one plan, then its commit. */
async function sendPlan(api: VolApi, vol: string, plan: any, items: HashedItem[], onProgress?: (p: UploadPhase) => void): Promise<any> {
  // First location of each sha; the same bytes in two files upload once.
  const where = new Map<string, { file: Blob; index: number }>();
  for (const it of items) it.blocks.forEach((sha, index) => { if (!where.has(sha)) where.set(sha, { file: it.file, index }); });
  const missing: string[] = Array.from(new Set<string>(plan?.missing || [])).filter(sha => where.has(sha));
  let done = 0, bytes = 0, wire = 0;
  // Each block holds its slot for a whole round trip to durable storage, so
  // the width, not the link, set the speed at 6. 16 matches the SDKs.
  // The link, not the server, is the limit for most uploads: a block that
  // deflates well goes compressed when the plan's gateway accepts it.
  const codec = Array.isArray(plan?.codecs) && plan.codecs.includes('deflate-raw') ? 'deflate-raw' : null;
  const putBlocks = (shas: string[]) => pool(shas, VOL_UPLOAD_WIDTH, async (sha) => {
    const loc = where.get(sha)!;
    const chunk = loc.file.slice(loc.index * VOL_BLOCK_SIZE, Math.min(loc.file.size, (loc.index + 1) * VOL_BLOCK_SIZE));
    let body: Blob = chunk, packed = codec ? await deflateIfSmaller(chunk) : null;
    // A block PUT is idempotent (content-addressed), so a dropped connection
    // or a busy proxy/gateway is retried instead of failing the whole upload.
    for (let attempt = 0; ; attempt++) {
      body = packed ?? chunk;
      try {
        await api.put(volPath(vol, `/files/upload/${encodeURIComponent(plan.upload_id)}/blocks/${sha}`), body, {
          quiet: true,
          headers: { 'content-type': 'application/octet-stream', ...(packed ? { 'x-pt-block-codec': codec } : {}) },
        });
        break;
      } catch (e: any) {
        // A control plane mid-deploy may predate the codec and forward the
        // compressed bytes as raw: send that block raw instead.
        if (packed && e?.status === 400) { packed = null; continue; }
        const transient = e instanceof TypeError || [429, 502, 503, 504].includes(e?.status);
        if (!transient || attempt >= 3) throw e;
        const after = Number(e?.body?.retry_after ?? e?.body?.retryAfterSeconds);
        await new Promise(r => setTimeout(r, after > 0 ? after * 1000 : 500 * 2 ** attempt));
      }
    }
    done++; bytes += chunk.size; wire += body.size;
    onProgress?.({ phase: 'uploading', done, total: missing.length, bytes, wire });
  });
  onProgress?.({ phase: 'uploading', done, total: missing.length, bytes });
  await putBlocks(missing);
  onProgress?.({ phase: 'committing', done: 0, total: 1 });
  // A block that went missing between plan and commit comes back as a
  // bad_request naming `missing`; send those and commit again.
  for (let attempt = 0; ; attempt++) {
    try {
      return await api.post(volPath(vol, `/files/upload/${encodeURIComponent(plan.upload_id)}/commit`), {}, { quiet: true });
    } catch (e: any) {
      const again: string[] = Array.isArray(e?.body?.missing) ? e.body.missing.filter((sha: string) => where.has(sha)) : [];
      if (!again.length || attempt >= 2) throw e;
      await putBlocks(Array.from(new Set(again)));
    }
  }
}

// ── drag and drop ────────────────────────────────────────────────────────────

/**
 * Everything a drop carries: files with their paths relative to the drop, and
 * the empty folders (a folder with files is created by its files). Folders are
 * walked through the entries API; a browser without it falls back to the flat
 * file list.
 */
export async function collectDrop(dt: DataTransfer): Promise<{ files: { file: File; rel: string }[]; dirs: string[] }> {
  const files: { file: File; rel: string }[] = [];
  const dirs: string[] = [];
  const entries = Array.from(dt.items || [])
    .filter(i => i.kind === 'file')
    .map(i => (i as any).webkitGetAsEntry?.())
    .filter(Boolean);
  if (!entries.length) {
    for (const f of Array.from(dt.files || [])) files.push({ file: f, rel: f.name });
    return { files, dirs };
  }
  const walk = async (entry: any, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const f: File = await new Promise((res, rej) => entry.file(res, rej));
      files.push({ file: f, rel: prefix + entry.name });
      return;
    }
    if (!entry.isDirectory) return;
    const reader = entry.createReader();
    const kids: any[] = [];
    // readEntries answers in batches (100 in Chromium) until it returns none.
    for (;;) {
      const batch: any[] = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      kids.push(...batch);
    }
    if (!kids.length) dirs.push(prefix + entry.name);
    for (const k of kids) await walk(k, prefix + entry.name + '/');
  };
  for (const e of entries) await walk(e, '');
  return { files, dirs };
}

// ── a connected bucket ───────────────────────────────────────────────────

export type SourceProviderId = 'aws' | 'r2' | 'gcs' | 'tigris' | 'custom';

/** The providers a volume can connect to, with what each preset fills in. */
export const SOURCE_PROVIDERS: Array<{ id: SourceProviderId; label: string; region: string | null; endpoint: string | null; endpointHint?: string }> = [
  { id: 'aws', label: 'Amazon S3', region: 'us-east-1', endpoint: null },
  { id: 'r2', label: 'Cloudflare R2', region: null, endpoint: '', endpointHint: 'https://<account id>.r2.cloudflarestorage.com' },
  { id: 'gcs', label: 'Google Cloud Storage', region: null, endpoint: 'https://storage.googleapis.com' },
  { id: 'tigris', label: 'Tigris', region: null, endpoint: 'https://t3.storage.dev' },
  { id: 'custom', label: 'Other S3-compatible', region: 'us-east-1', endpoint: '', endpointHint: 'https://s3.example.com' },
];

export type SourceForm = { provider: SourceProviderId; bucket: string; prefix: string; region: string; endpoint: string; accessKeyId: string; secretAccessKey: string };

export function emptySourceForm(provider: SourceProviderId = 'aws'): SourceForm {
  const p = SOURCE_PROVIDERS.find((x) => x.id === provider)!;
  return { provider, bucket: '', prefix: '', region: p.region ?? '', endpoint: p.endpoint ?? '', accessKeyId: '', secretAccessKey: '' };
}

/** Switch provider, keeping what the user typed that still applies. */
export function withProvider(f: SourceForm, provider: SourceProviderId): SourceForm {
  const p = SOURCE_PROVIDERS.find((x) => x.id === provider)!;
  return { ...f, provider, region: p.region ?? '', endpoint: p.endpoint ?? '' };
}

/** The first thing missing, or null when the form can be sent. */
export function sourceFormError(f: SourceForm): string | null {
  if (!f.bucket.trim()) return 'Enter the bucket name.';
  const p = SOURCE_PROVIDERS.find((x) => x.id === f.provider)!;
  if (p.endpoint === '' && !/^https:\/\/[^\s/]+\/?$/.test(f.endpoint.trim())) return 'Enter the https endpoint.';
  if (!f.accessKeyId.trim()) return 'Enter the access key.';
  if (!f.secretAccessKey) return 'Enter the secret.';
  return null;
}

/** The API's `source` object for a form. */
export function sourceBody(f: SourceForm): Record<string, string> {
  const p = SOURCE_PROVIDERS.find((x) => x.id === f.provider)!;
  return {
    provider: f.provider, bucket: f.bucket.trim(),
    ...(f.prefix.trim() ? { prefix: f.prefix.trim() } : {}),
    ...(p.region !== null && f.region.trim() ? { region: f.region.trim() } : {}),
    ...(p.endpoint === '' ? { endpoint: f.endpoint.trim().replace(/\/+$/, '') } : {}),
    access_key_id: f.accessKeyId.trim(), secret_access_key: f.secretAccessKey,
  };
}

export const sourceProviderLabel = (id: string) => SOURCE_PROVIDERS.find((p) => p.id === id)?.label ?? id;
/** `bucket/prefix` as the user named it. */
export const sourceLabel = (s: { bucket: string; prefix?: string }) => `${s.bucket}${s.prefix ? '/' + s.prefix.replace(/\/$/, '') : ''}`;

/** A run's outcome in a few words: what moved and what needs a look. */
export function runSummary(r: { copied?: number; conflicts?: number; failed?: number; skipped?: number } | null | undefined): string {
  if (!r) return '';
  const parts = [`${Number(r.copied ?? 0).toLocaleString()} copied`];
  if (r.conflicts) parts.push(`${r.conflicts.toLocaleString()} ${r.conflicts === 1 ? 'conflict' : 'conflicts'}`);
  if (r.failed) parts.push(`${r.failed.toLocaleString()} failed`);
  if (r.skipped) parts.push(`${r.skipped.toLocaleString()} skipped`);
  return parts.join(' · ');
}

// ── list and detail display ─────────────────────────────────────────────────

/** Where the dashboard suggests mounting a volume, in the snippet and the empty folder. */
export const VOL_SUGGESTED_MOUNT = '/mnt/data';

/** The sandbox-create field that mounts a volume, as the TypeScript SDK takes it. */
export const mountSnippet = (name: string, path = VOL_SUGGESTED_MOUNT) => `volumes: { ${JSON.stringify(path)}: ${JSON.stringify(name || 'my-volume')} }`;

export type MountPerson = { id: string; name: string | null; email: string | null; image: string | null; sandboxes: number };
export type MountsView = { sandboxes: number; readOnly: number; userCount: number; users: MountPerson[]; title: string };

const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/**
 * What the list's Mounts cell shows for a volume: the sandboxes with it
 * mounted now, the people who made them (most sandboxes first) and the hover
 * text. Reads `mount_summary` (GET /v1/volumes), else falls back to the
 * `live_mounts` count from an API that does not send it yet.
 */
export function mountsView(v: any): MountsView {
  const s = v?.mount_summary;
  const sandboxes = Number(s?.sandboxes ?? v?.live_mounts ?? 0) || 0;
  const readOnly = Number(s?.read_only ?? 0) || 0;
  const users: MountPerson[] = Array.isArray(s?.users) ? s.users : [];
  const userCount = Math.max(Number(s?.user_count ?? 0) || 0, users.length);
  if (!sandboxes) return { sandboxes: 0, readOnly: 0, userCount: 0, users: [], title: 'Not mounted' };
  const head = [count(sandboxes, 'sandbox', 'sandboxes')];
  if (userCount) head.push(count(userCount, 'person', 'people'));
  if (readOnly) head.push(`${readOnly.toLocaleString()} read-only`);
  const lines = users.map((u) => `${u.name || u.email || 'Former member'}: ${count(Number(u.sandboxes) || 0, 'sandbox', 'sandboxes')}`);
  if (userCount > users.length) lines.push(`and ${count(userCount - users.length, 'other', 'others')}`);
  return { sandboxes, readOnly, userCount, users, title: [head.join(' · '), ...lines].join('\n') };
}

/** The folders on the way to `dir`, root first. The tree keeps them open so the folder in view shows in it. */
export function volAncestors(dir: string): string[] {
  return volCrumbs(dir).map((c) => c.path);
}
