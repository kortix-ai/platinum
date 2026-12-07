// A browser's files: what its pages download, and what its owner puts in for a page to upload.
//
// Downloads. The guest's CDP proxy points every download at DOWNLOAD_DIR before any client
// connects, and copies there the ones a client sent elsewhere (guest/cdp-proxy.cjs, part 4); a
// restricted browser's clients cannot point them anywhere else (guest/cdp-filter.cjs). The
// directory is on the sandbox's root disk beside the profile, so it survives a pause and a
// resume, and goes with the browser when it is deleted. The API lists it (name, size, type, time,
// sha256), streams one file whole, and removes one. Chromium's user writes that directory, so the
// guest steps (filesGuest.ts) read it as root without following anything that user put there.
//
// Uploads. POST /uploads writes a file into UPLOAD_DIR, root's (0755, files 0644) and outside
// Chromium's home, and answers with its path in the browser: give that to DOM.setFileInputFiles
// (Puppeteer's uploadFile, a CDP session's DOM.setFileInputFiles). A restricted browser's clients
// may name these files, and only these, in DOM.setFileInputFiles (cdp-filter.cjs uploadPath).
//
// Who may: the browser's own organization only, with browsers:write for anything of a download
// (its bytes, and its listing: a site picks the names) and for an upload or a removal; listing the
// uploads, the owner's own files, takes browsers:read. Never another organization's key, an admin's
// included, and never a live link (a live link is a CDP connection scoped to view or control, with no
// file method). A browser started from a sealed profile: its downloads are served only when its CDP
// is restricted. With full access a CDP client can send a tab to file:// and save the profile's
// cookie database as a download; a restricted browser's policy and filter keep every tab off file://.
//
// Caps. A download is kept up to DOWNLOAD_FILE_MAX bytes, and DOWNLOAD_TOTAL_MAX bytes and
// DOWNLOAD_FILES_MAX files in all, every running download counted (the proxy cancels one that would
// pass a cap, in whichever context, and keeps nothing of it); an upload is at most UPLOAD_FILE_MAX
// (and what the host transport carries in one write), UPLOAD_TOTAL_MAX in all.

import { ulid } from 'ulid';
import type { AuthCtx } from '../auth';
import { deletePath, execInvm, maxWriteFilePayloadBytes, readFileStream, writeFileStream, type ReadFileStreamResult } from '../invmAgent';
// One namespace, not named imports: route tests mock ./service with only the functions they use,
// and a named import of one they leave out would fail every module that loads this one.
import * as service from './service';
import { listFilesCmd, removeFileCmd, stageFileCmd } from './filesGuest';
import { CDP_FILTER_FILE, CHROMIUM_CDP_PORT } from './image';

/** Where a page's downloads land (guest/cdp-proxy.cjs DL, guest/cdp-filter.cjs DOWNLOAD_DIR). */
export const DOWNLOAD_DIR = '/var/lib/platinum-browser/downloads';
/** The downloads still running, as the guest's CDP proxy writes them (cdp-proxy.cjs DL_RUNNING). */
const RUNNING_FILE = '/var/lib/platinum-browser/.pt-running.json';
/** Root's directory of the guest steps and of uploads: outside Chromium's home, so its user cannot rename it. */
export const FILES_DIR = '/var/lib/pt-browser-files';
/** Where uploads go (guest/cdp-filter.cjs UPLOAD_DIR). */
export const UPLOAD_DIR = `${FILES_DIR}/uploads`;
/** The links a download's stream reads from, root's only. */
const STAGE_DIR = `${FILES_DIR}/.stage`;
/** Cached hashes, one directory per listing. */
const SUMS_DIR = `${FILES_DIR}/.sums`;
/** Chromium's user, whose files the downloads are; uploads are root's. */
const BROWSER_USER = 'kernel';

/** Kept per download, and in all (guest/cdp-proxy.cjs DL_FILE_MAX, DL_TOTAL_MAX). One download is
 *  read back whole, and the guest agent returns at most 256 MiB in one read. */
export const DOWNLOAD_FILE_MAX = 256 * 2 ** 20;
export const DOWNLOAD_TOTAL_MAX = 2 ** 30;
/** Files kept in all (guest/cdp-proxy.cjs DL_FILES_MAX): a listing shows them all. */
export const DOWNLOAD_FILES_MAX = 1000;
/** A download without progress for this long is cancelled, and counts toward the caps no more (DL_STALL_MS). */
export const DOWNLOAD_STALL_MS = 3 * 60_000;
/** One upload, and all of a browser's uploads together. */
export const UPLOAD_FILE_MAX = 100 * 2 ** 20;
export const UPLOAD_TOTAL_MAX = 2 ** 30;
/** Most files one listing returns, newest first. */
export const FILES_LIST_MAX = 1000;
/** A listing hashes what it has not hashed before: up to DOWNLOAD_TOTAL_MAX at a few hundred MB/s. */
const LIST_TIMEOUT_MS = 60_000;
const STEP_TIMEOUT_MS = 30_000;

// ── names ───────────────────────────────────────────────────────────────────

const NAME = /^[^/.\x00-\x1f\x7f][^/\x00-\x1f\x7f]*$/;
/** A file name as the API takes one: one path part (no slash), no leading dot (so never `.`,
 *  `..` or a hidden file), no control character, at most 255 bytes, and not a partial download
 *  (`*.crdownload`). Anything else is refused, never rewritten into a name. Null when refused. */
export function fileName(raw: unknown): string | null {
  if (typeof raw !== 'string' || !NAME.test(raw) || Buffer.byteLength(raw) > 255 || raw.endsWith('.crdownload')) return null;
  return raw;
}
const badName = () => new service.BrowserError(400, 'bad_name',
  'not a file name: one name of at most 255 bytes, without a slash, a leading dot or a control character');

/** The type a file's name says it is (its extension); application/octet-stream when none. */
export const mimeOf = (name: string): string => Bun.file(name).type || 'application/octet-stream';

// ── the guest steps ─────────────────────────────────────────────────────────

type GuestFile = { name: string; size: number; created_at: string; sha256: string };
export type BrowserFile = GuestFile & { mime: string };
export type BrowserUpload = BrowserFile & { path: string };

/** The script's one-line answer. A guest that could not run it says so without its output. */
async function step(sandboxId: string, argv: string[], timeoutMs = STEP_TIMEOUT_MS): Promise<any> {
  let r: Awaited<ReturnType<typeof execInvm>>;
  try { r = await execInvm(sandboxId, argv, timeoutMs); }
  catch (e) { throw new service.BrowserError(502, 'browser_files_failed', `the browser's files could not be reached: ${(e as Error).message}`); }
  const line = (r?.stdout ?? '').trim().split('\n').pop() ?? '';
  try {
    const a = JSON.parse(line);
    if (a && typeof a === 'object' && typeof a.ok === 'boolean') {
      if (a.ok) return a;
      if (a.code === 'not_found') throw new service.BrowserError(404, 'file_not_found', 'no such file in this browser');
      if (a.code === 'bad_request') throw badName();
      throw new service.BrowserError(502, 'browser_files_failed', `the browser's files could not be read: ${String(a.error ?? a.code).slice(0, 200)}`);
    }
  } catch (e) { if (e instanceof service.BrowserError) throw e; }
  throw new service.BrowserError(502, 'browser_files_failed', r?.error ? `the browser could not run the step (${r.error})` : `the step exited ${r?.exit_code ?? 'without a status'}`);
}

/** The browser's own organization only (an admin's key of another is refused), and running: its
 *  sandbox. One database read, nothing asked of the guest. */
export async function ownSandbox(auth: AuthCtx, id: string): Promise<string> {
  const { sandboxId, orgId } = await service.runningBrowserSandbox(auth, id,
    'a browser\'s files are read and written while it runs: resume it first (POST /v1/browsers/:id/resume); its files are kept');
  if (orgId !== auth.orgId) throw new service.BrowserError(403, 'forbidden', 'a browser\'s files are reached only with its own organization\'s keys');
  return sandboxId;
}

/** The guest step's newest FILES_LIST_MAX files (it hashes no more than those), with the bytes and count of all. */
const listing = (a: { files: GuestFile[]; count: number; total_bytes: number }) => ({
  files: a.files.slice(0, FILES_LIST_MAX).map((f) => ({ ...f, mime: mimeOf(f.name) })),
  total_bytes: a.total_bytes, truncated: a.count > FILES_LIST_MAX,
});

/**
 * A browser that holds a sealed profile's state and whose CDP is full access: a client of it can send a
 * tab to file:// and so save the profile's cookie database as a download, so its downloads are not
 * served (403 profile_sealed). A restricted browser's managed policy and filter keep every tab off
 * file:// (its filter file, written at create and never removed, says it is one). The seal is the
 * browser's (service.ts browserSealed): its own mark (a create from a sealed profile, load-profile, a
 * save into one), its profile sealed since, or deleted while sealed. Never only the profile as it is
 * now: a browser keeps what it loaded after its profile is deleted, and holds a sealed state it
 * loaded or saved whatever profile it started from.
 */
async function refuseSealedFullAccess(browserId: string, sid: string): Promise<void> {
  if (!await service.browserSealed(browserId)) return;
  let restricted = false;
  try { restricted = (await execInvm(sid, ['test', '-f', CDP_FILTER_FILE], STEP_TIMEOUT_MS))?.exit_code === 0; } catch { /* unknown: refused */ }
  if (!restricted) {
    throw new service.BrowserError(403, 'profile_sealed', 'this browser was started from a sealed profile and its CDP is full access: a CDP client '
      + 'can save the profile\'s cookie database as a download, so its downloads are not served. Create it with cdp_access "restricted".');
  }
}

/** GET /v1/browsers/:id/downloads */
export async function listDownloads(auth: AuthCtx, id: string) {
  const sid = await ownSandbox(auth, id);
  await refuseSealedFullAccess(id, sid);
  const a = await step(sid, listFilesCmd(DOWNLOAD_DIR, BROWSER_USER, `${SUMS_DIR}/downloads`, FILES_LIST_MAX, RUNNING_FILE), LIST_TIMEOUT_MS);
  const { files, total_bytes, truncated } = listing(a);
  // Still downloading: they count toward the caps, and DELETE of one's name cancels it.
  const running = (Array.isArray(a.running) ? a.running : []) as Array<{ name: string; received_bytes: number; total_bytes: number; started_at: string | null }>;
  return { downloads: files, running, total_bytes, max_file_bytes: DOWNLOAD_FILE_MAX, max_total_bytes: DOWNLOAD_TOTAL_MAX, max_files: DOWNLOAD_FILES_MAX, truncated };
}

/** GET /v1/browsers/:id/uploads */
export async function listUploads(auth: AuthCtx, id: string) {
  const sid = await ownSandbox(auth, id);
  return uploadsOf(sid);
}
async function uploadsOf(sid: string) {
  const { files, total_bytes, truncated } = listing(await step(sid, listFilesCmd(UPLOAD_DIR, 'root', `${SUMS_DIR}/uploads`, FILES_LIST_MAX), LIST_TIMEOUT_MS));
  return { uploads: files.map((f) => ({ ...f, path: `${UPLOAD_DIR}/${f.name}` })), total_bytes, max_file_bytes: uploadFileMax(), max_total_bytes: UPLOAD_TOTAL_MAX, truncated };
}

/** One download, whole: a link to it staged where only root reads, streamed, then removed. */
export async function openDownload(auth: AuthCtx, id: string, rawName: string, signal?: AbortSignal):
  Promise<{ name: string; mime: string; file: ReadFileStreamResult; done: () => void }> {
  const name = fileName(rawName);
  if (!name) throw badName();
  const sid = await ownSandbox(auth, id);
  await refuseSealedFullAccess(id, sid);
  const staged = await step(sid, stageFileCmd(DOWNLOAD_DIR, BROWSER_USER, name, STAGE_DIR, ulid()));
  const done = () => { void deletePath(sid, staged.path).catch(() => {}); };
  try {
    const file = await readFileStream(sid, staged.path, 120_000, undefined, undefined, signal);
    return { name, mime: mimeOf(name), file, done };
  } catch (e) { done(); throw e; }
}

/** DELETE /v1/browsers/:id/downloads/:name and /uploads/:name. With no download of that name, the running
 *  downloads of that name are cancelled ({ name, cancelled: n }). */
export async function removeFile(auth: AuthCtx, id: string, kind: 'downloads' | 'uploads', rawName: string) {
  const name = fileName(rawName);
  if (!name) throw badName();
  const sid = await ownSandbox(auth, id);
  if (kind === 'uploads') {
    await step(sid, removeFileCmd(UPLOAD_DIR, name));
    return { name, deleted: true as const };
  }
  const a = await step(sid, removeFileCmd(DOWNLOAD_DIR, name, { runningFile: RUNNING_FILE, owner: BROWSER_USER, port: CHROMIUM_CDP_PORT }));
  return typeof a.cancelled === 'number' ? { name, cancelled: a.cancelled as number } : { name, deleted: true as const };
}

/** The most one upload may be. A file over one write through the host transport goes up in parts (writeInParts). */
export const uploadFileMax = () => UPLOAD_FILE_MAX;

/** Where an upload's parts and its joined file wait: root's, beside UPLOAD_DIR (so the move into it is one rename), never listed. */
const PARTS_DIR = `${FILES_DIR}/parts`;
/** Parts written at a time. */
const PART_CONCURRENCY = 3;
/**
 * The part size of a raw upload written while its body still arrives: a part goes to the guest once the
 * spool holds this many bytes, whatever larger single write the transport allows. A deployment that raises
 * PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES (the load lane runs 128 MiB) would otherwise send every upload under
 * the 100 MiB cap as one write after its whole body.
 */
export const RECEIVING_PART_BYTES = 16 * 2 ** 20;
/** The part size for a body written while it arrives: RECEIVING_PART_BYTES, or one transport write if smaller. */
export function receivingPartBytes(): number {
  return Math.min(maxWriteFilePayloadBytes(), RECEIVING_PART_BYTES);
}
const JOIN_TIMEOUT_MS = 120_000;

/** The byte ranges `size` splits into, each at most `partBytes`. */
export function partRanges(size: number, partBytes: number): Array<{ start: number; end: number }> {
  if (!(partBytes > 0)) throw new Error('partBytes must be positive');
  const out: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < size; start += partBytes) out.push({ start, end: Math.min(size, start + partBytes) });
  return out;
}

/** The guest step that joins `parts` (in order) into `dest`: the first part becomes the temp file and each next part is
 *  appended to it and removed at once, so the disk holds at most the file plus one part (a join that copied every part
 *  first needed twice the file free, and a 100 MB upload failed in fresh browsers with ~150 MB free, Dev 12-06). Then
 *  mode 0644 and a rename over `dest`, so a reader sees the old file or the whole new one. Paths are arguments, never
 *  spliced into the script. `dest`'s directory is made first (root's, 0755): a browser's first upload larger than one
 *  write is a join, and only a one-write upload made UPLOAD_DIR before (Dev 2026-12-07: every such first upload
 *  answered 502). On failure the temp file and every part left are removed, and the answer names the step and the
 *  free space. Answers the step's one JSON line. */
export function joinPartsCmd(dest: string, joined: string, parts: string[]): string[] {
  const script = 'dest=$1; tmp=$2; shift 2; '
    + 'fail() { msg=$1; shift; rm -f -- "$tmp" "$@"; free=$(df -Pk -- "${tmp%/*}" 2>/dev/null | awk \'NR==2{print $4}\'); '
    + 'printf \'{"ok":false,"code":"join_failed","error":"%s (%s KB free)"}\\n\' "$msg" "${free:-?}"; exit 0; }; '
    + 'mkdir -p -m 0755 -- "$(dirname -- "$dest")" || fail "upload directory" "$@"; '
    + 'mv -f -- "$1" "$tmp" || fail "first part" "$@"; shift; '
    + 'n=1; for p in "$@"; do cat -- "$p" >> "$tmp" || fail "append part $n" "$@"; rm -f -- "$p"; n=$((n+1)); shift; done; '
    + 'chmod 0644 -- "$tmp" || fail "chmod"; mv -f -- "$tmp" "$dest" || fail "rename"; echo \'{"ok":true}\'';
  return ['sh', '-c', script, 'join', dest, joined, ...parts];
}

/** Write `size` bytes as parts no larger than one transport write, then join them into `dest` in the guest. */
async function writeInParts(
  sid: string, dest: string, size: number, partBytes: number,
  body: (start: number, end: number) => Promise<ReadableStream<Uint8Array>>, signal: AbortSignal | undefined,
  checked: string | Promise<string>,
): Promise<string> {
  const tag = ulid().toLowerCase();
  const ranges = partRanges(size, partBytes);
  const parts = ranges.map((_, i) => `${PARTS_DIR}/${tag}-${i}`);
  const joined = `${PARTS_DIR}/${tag}-all`;
  let sha256: string;
  try {
    // The parts and the joined file need the file plus one part on the guest's disk: refuse up front, with the numbers,
    // rather than fail at the join.
    const prep = await step(sid, ['sh', '-c', 'mkdir -p -m 0700 -- "$1" && printf \'{"ok":true,"free_kb":%s}\\n\' "$(df -Pk -- "$1" | awk \'NR==2{print $4}\')"', 'mkdir', PARTS_DIR]);
    const need = size + partBytes + 8 * 2 ** 20;
    if (typeof prep?.free_kb === 'number' && prep.free_kb * 1024 < need) {
      throw new service.BrowserError(507, 'browser_disk_full', `this browser has ${Math.floor(prep.free_kb / 1024)} MB free on its disk; a ${Math.ceil(size / 2 ** 20)} MB upload needs ${Math.ceil(need / 2 ** 20)} MB. `
        + 'Delete uploads or downloads first, or create the browser with a larger disk.');
    }
    let next = 0;
    let stopped = false;
    const worker = async () => {
      while (!stopped && next < ranges.length) {
        const i = next++;
        const { start, end } = ranges[i]!;
        try {
          const bytes = await body(start, end);
          // Another part failed while this one waited for its bytes: write nothing more.
          if (stopped) { await bytes.cancel().catch(() => {}); return; }
          await writeFileStream(sid, parts[i]!, bytes, end - start, 0o600, 120_000, signal);
        } catch (e) { stopped = true; throw e; }
      }
    };
    // Every worker settles before the parts are removed: a write still in flight would land after the rm.
    const done = await Promise.allSettled(Array.from({ length: Math.min(PART_CONCURRENCY, ranges.length) }, worker));
    const failed = done.find((r) => r.status === 'rejected');
    if (failed) throw (failed as PromiseRejectedResult).reason;
    // Joined only once the whole body is in and checked.
    sha256 = await checked;
  } catch (e) {
    await execInvm(sid, ['rm', '-f', '--', ...parts], STEP_TIMEOUT_MS).catch(() => {});
    throw e;
  }
  await step(sid, joinPartsCmd(dest, joined, parts), JOIN_TIMEOUT_MS);
  return sha256;
}

/**
 * Write `size` bytes from `body` into the browser as UPLOAD_DIR/<name> (a file of that name is
 * replaced). Refused before anything is written when it is over the file cap, or would take the
 * browser's uploads past UPLOAD_TOTAL_MAX (the file it replaces not counted).
 */
export async function putUpload(
  auth: AuthCtx, id: string, rawName: string, size: number, sha256: string | Promise<string>,
  body: (start: number, end: number) => Promise<ReadableStream<Uint8Array>>, signal?: AbortSignal,
  /** Parts of at most this size (a body written while it arrives: receivingPartBytes()); default one transport write. */
  partBytes?: number,
): Promise<BrowserUpload> {
  const name = fileName(rawName);
  if (!name) throw badName();
  if (size > uploadFileMax()) throw uploadTooLarge(size);
  const sid = await ownSandbox(auth, id);
  // A body that already failed (the route aborts `signal` with the spool's error) takes no lock and no guest step.
  signal?.throwIfAborted();
  // One at a time per browser in this process, so two uploads cannot both pass the total and write.
  return oneAtATime(sid, async () => {
    signal?.throwIfAborted();
    const { uploads } = await uploadsOf(sid);
    const others = uploads.reduce((n, f) => n + (f.name === name ? 0 : f.size), 0);
    if (others + size > UPLOAD_TOTAL_MAX) {
      throw new service.BrowserError(413, 'uploads_full', `this browser holds ${others} bytes of uploads; ${size} more is over its ${UPLOAD_TOTAL_MAX} bytes. `
        + 'Delete some first (DELETE /v1/browsers/:id/uploads/:name).');
    }
    const path = `${UPLOAD_DIR}/${name}`;
    const one = Math.min(maxWriteFilePayloadBytes(), partBytes ?? Infinity);
    // `sha256` settles once the whole body is in and checked: no file becomes the browser's before that.
    if (size <= one) {
      const checked = await sha256;
      await writeFileStream(sid, path, await body(0, size), size, 0o644, 120_000, signal);
      return { name, path, size, sha256: checked, mime: mimeOf(name), created_at: new Date().toISOString() };
    }
    const checked = await writeInParts(sid, path, size, one, body, signal, sha256);
    return { name, path, size, sha256: checked, mime: mimeOf(name), created_at: new Date().toISOString() };
  });
}

const queues = new Map<string, Promise<unknown>>();
/** `fn` after every earlier call of the same key has settled. */
async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const before = queues.get(key) ?? Promise.resolve();
  const mine = before.catch(() => {}).then(fn);
  const tail = mine.catch(() => {});
  queues.set(key, tail);
  try { return await mine; } finally { if (queues.get(key) === tail) queues.delete(key); }
}
export const uploadTooLarge = (size: number | null) => new service.BrowserError(413, 'payload_too_large',
  `${size === null ? 'the upload' : `${size} bytes`} is over the ${uploadFileMax()} bytes one upload may be`);

// ── multipart ───────────────────────────────────────────────────────────────

const CRLF = Buffer.from('\r\n');
const SCAN_CHUNK = 1 << 20;

/** The boundary of a multipart/form-data Content-Type, or null. */
export function multipartBoundary(contentType: string | undefined): string | null {
  if (!contentType || !/^multipart\/form-data\b/i.test(contentType)) return null;
  const m = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType);
  return m ? (m[1] ?? m[2])! : null;
}

/** A part's file name from its Content-Disposition (filename*=UTF-8'' first, then filename=). */
function partFilename(headers: string): string | null {
  const cd = headers.split('\r\n').find((l) => /^content-disposition:/i.test(l));
  if (!cd) return null;
  const star = /;\s*filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(cd);
  if (star) { try { return decodeURIComponent(star[1]!); } catch { return null; } }
  const q = /;\s*filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(cd);
  if (q) return q[1]!.replace(/\\(.)/g, '$1');
  const t = /;\s*filename\s*=\s*([^;\s]+)/i.exec(cd);
  return t ? t[1]! : null;
}

/**
 * The one file of a multipart/form-data body held in a file (the upload spool), as a byte range
 * of it: [start, end), and the file name its part carries. Exactly one part, which starts the
 * body (no preamble) and is closed by the final delimiter; the body is read in chunks, never
 * whole. An error string says what is wrong with it.
 */
export async function multipartFile(path: string, size: number, boundary: string):
  Promise<{ start: number; end: number; filename: string | null } | { error: string }> {
  const file = Bun.file(path);
  const open = Buffer.from(`--${boundary}\r\n`);
  const head = Buffer.from(await file.slice(0, Math.min(size, 64 * 1024)).arrayBuffer());
  if (!head.subarray(0, open.length).equals(open)) return { error: `the body must start with --${boundary}` };
  const headersEnd = head.indexOf('\r\n\r\n', open.length);
  if (headersEnd < 0) return { error: 'the part\'s headers do not end within 64 KiB' };
  const headers = head.subarray(open.length, headersEnd).toString('utf8');
  const start = headersEnd + 4;
  // Every delimiter after the headers (CRLF--boundary, then CRLF or "--": RFC 2046): there must be
  // exactly one, the closing one.
  const delim = Buffer.concat([CRLF, Buffer.from(`--${boundary}`)]);
  const found: number[] = [];
  for (let pos = start; pos < size && found.length < 2;) {
    const len = Math.min(SCAN_CHUNK + delim.length + 1, size - pos);
    const chunk = Buffer.from(await file.slice(pos, pos + len).arrayBuffer());
    for (let i = chunk.indexOf(delim); i >= 0 && found.length < 2; i = chunk.indexOf(delim, i + 1)) {
      const next = chunk.subarray(i + delim.length, i + delim.length + 2).toString('latin1');
      if ((next === '\r\n' || next === '--' || i + delim.length >= size - pos) && !found.includes(pos + i)) found.push(pos + i);
    }
    if (pos + len >= size) break;
    pos += len - (delim.length + 1);
  }
  if (found.length !== 1) return { error: found.length ? 'send one file per upload: the body has more than one part' : 'the body has no closing delimiter' };
  const end = found[0]!;
  const after = Buffer.from(await file.slice(end + delim.length, Math.min(size, end + delim.length + 2)).arrayBuffer());
  if (after.toString() !== '--') return { error: 'send one file per upload: the body has more than one part' };
  return { start, end, filename: partFilename(headers) };
}
