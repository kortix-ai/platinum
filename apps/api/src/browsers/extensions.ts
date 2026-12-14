// Chrome extensions: an organization's extension store (POST/GET/DELETE
// /v1/browsers/extensions) and what a browser created with `extensions: [id]`
// gets. The guest half (writing the files, the policy, the launch switch) is
// extensionsGuest.ts.
//
// ── Upload ──────────────────────────────────────────────────────────────────
// A CRX (2 or 3) or a zip of an unpacked extension, at most EXTENSION_MAX_BYTES.
// The zip is read here (no dependency: the central directory, stored and deflate
// entries only), with hard limits on files, sizes and names: no absolute path,
// no `..`, no backslash, no symlink, no encrypted or zip64 entry, no duplicate.
// A zip whose files all sit in one top folder is read from inside it. The
// manifest must be manifest_version 3 (Chrome no longer runs 2), with a name and
// a version, and every file its background and content scripts name.
//
// A CRX's signature is not checked: the extension is the organization's own
// choice, run in its own browsers only. Its public key is: it is put in the
// manifest as `key` (when the manifest has none), so the extension keeps the ID
// it has in the Chrome Web Store. Without a key, Chromium derives the ID from
// the folder it loads from, EXTENSION_ROOT/<bex id>: stable per stored
// extension, the same in every browser. `chrome_id` says which.
//
// ── Permissions ─────────────────────────────────────────────────────────────
// DANGEROUS permissions are refused at upload unless the upload names them in
// `allow_permissions`: debugger (drives any tab over DevTools, cookies included,
// past restricted CDP), nativeMessaging (talks to programs outside the
// browser), proxy (sends the browser's traffic around its managed or custom
// proxy) and privacy (can turn WebRTC's address handling back on, which leaks
// the real address around a proxy).
//
// A browser with restricted CDP promises that its cookies cannot be exported through CDP; a
// sealed profile, that its state never leaves Platinum. An extension can break both: its own
// code talks to the internet, and a restricted client can reach what it holds (the guest closes
// the paths it found: extensionsGuest.ts blocks chrome-extension:// pages by policy, and
// guest/cdp-filter.cjs hides the extensions' content-script worlds). So such a browser takes an
// extension only if every permission it asks for, optional ones included, is on
// RESTRICTED_PERMISSIONS: an ALLOWLIST of permissions that read no cookie, header, request,
// stored site data or file and change no network route (a blocklist missed
// declarativeNetRequest, whose rules match Set-Cookie values and leak them a character at a
// time). A host pattern that reaches file:// (<all_urls>, file:///...) is refused too: an
// unpacked extension is allowed file access by default. And it runs no code of its own in a
// page's isolated world: a content script without `world: "MAIN"`, or the scripting,
// userScripts or declarativeContent permission (each injects into pages), is refused. Such a
// world holds the extension's powers inside the page, where a restricted client acts: the CDP
// filter hides it, but the third review of #4055 reached it anyway, with context ids named while
// a cross-site navigation committed (a new renderer numbers its contexts from 1 again). So the
// guarantee is this refusal; the filter is defence in depth. A MAIN-world content script runs in
// the page's own world, which the client drives already, with no extension API. Checked at
// every create from the stored permissions and content-script worlds, so the reasons follow
// these rules, not the ones at upload.
//
// The archive is stored as a gzip of the normalized files (PTX1 below), in
// browser_extensions (a global table, like browser_profiles: an org's store is
// usable in every region).

import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzipSync, gzip, inflateRaw } from 'node:zlib';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { dbGlobal } from '../db/global';
import { browserExtensions, browserProfiles } from '../db/schema';
import type { AuthCtx } from '../auth';
import { orgScope } from '../api/_helpers';
import { BrowserError } from './service';

// ── limits ──────────────────────────────────────────────────────────────────

/** The upload, CRX header included. */
export const EXTENSION_MAX_BYTES = 10 * 1024 * 1024;
/** Every file of the extension, unpacked. */
export const EXTENSION_MAX_UNPACKED_BYTES = 40 * 1024 * 1024;
export const EXTENSION_MAX_FILES = 3000;
export const EXTENSIONS_PER_ORG = 50;
export const EXTENSIONS_PER_BROWSER = 5;
const MANIFEST_MAX_BYTES = 256 * 1024;
const NAME_MAX = 200;
/** A CRX3 header: two proofs and the signed crx_id are about 1 KiB; the Web Store's adds the
 *  gzipped verified_contents (field 4: a hash per file, about 100 bytes each, so ~300 KiB at
 *  EXTENSION_MAX_FILES). Past this it is refused before a field is read. */
export const CRX_HEADER_MAX_BYTES = 512 * 1024;
/** Length-delimited fields one CRX protobuf message may hold (the header has proofs, verified
 *  contents and the signed data), and key proofs in a header (Chrome writes one or two). */
const CRX_MAX_FIELDS = 64;
export const CRX_MAX_PROOFS = 16;
/** _locales/<default_locale>/messages.json larger than this is not read for the manifest's
 *  name and description (they keep their __MSG_x__ form): JSON.parse runs on the API's thread,
 *  35 MiB of it stalled it 2.6 s (review of #4055). Real ones are a few KiB. */
export const LOCALE_MESSAGES_MAX_BYTES = 1024 * 1024;

/** Where a browser's guest keeps its extensions: EXTENSION_ROOT/<bex id>/. */
export const EXTENSION_ROOT = '/var/lib/pt-browser-ext';

// A function, not a subclass: service.ts imports this module, so BrowserError may not exist yet
// while this module is first evaluated.
const refuse = (status: number, code: string, message: string) => new BrowserError(status, code, message);
const invalid = (why: string) => refuse(400, 'extension_invalid', `extension: ${why}`);

// ── Chrome's extension ID ───────────────────────────────────────────────────

/** Chromium's ID form: the first 16 bytes of a SHA-256, each nibble as a..p. */
const idOfHash = (h: Buffer) => [...h.subarray(0, 16)].map((b) => String.fromCharCode(97 + (b >> 4), 97 + (b & 15))).join('');
/** The ID Chromium gives an unpacked extension loaded from `dir` (absolute) without a manifest key. */
export const chromeIdForPath = (dir: string) => idOfHash(createHash('sha256').update(dir, 'utf8').digest());
/** The ID of an extension whose manifest `key` is this public key (DER, SubjectPublicKeyInfo). */
export const chromeIdForKey = (der: Buffer) => idOfHash(createHash('sha256').update(der).digest());
export const extensionDir = (id: string) => `${EXTENSION_ROOT}/${id}`;

// ── CRX ─────────────────────────────────────────────────────────────────────

/** Protobuf length-delimited fields of `buf`, by field number (enough for CrxFileHeader); more
 *  than CRX_MAX_FIELDS of them is refused. Linear: each field is pushed onto its list (a copy of
 *  the list per field stalled the API's thread 42 s on a 313 KiB header, review of #4055). */
function protoFields(buf: Buffer): Map<number, Buffer[]> {
  const out = new Map<number, Buffer[]>();
  let i = 0, fields = 0;
  const varint = () => {
    let v = 0, s = 0;
    for (;;) {
      if (i >= buf.length || s > 49) throw invalid('the CRX header is malformed');
      const b = buf[i++]!;
      v += (b & 0x7f) * 2 ** s; s += 7;
      if (!(b & 0x80)) return v;
    }
  };
  while (i < buf.length) {
    const tag = varint(), field = Math.floor(tag / 8), wire = tag % 8;
    if (wire === 2) {
      const n = varint();
      if (i + n > buf.length) throw invalid('the CRX header is malformed');
      if (++fields > CRX_MAX_FIELDS) throw invalid(`the CRX header has more than ${CRX_MAX_FIELDS} fields`);
      const list = out.get(field);
      if (list) list.push(buf.subarray(i, i + n)); else out.set(field, [buf.subarray(i, i + n)]);
      i += n;
    } else if (wire === 0) varint();
    else if (wire === 5) i += 4;
    else if (wire === 1) i += 8;
    else throw invalid('the CRX header is malformed');
  }
  return out;
}

/** The zip inside a CRX, and the public key whose hash is its ID (CRX3: the signed crx_id's key). */
export function unwrapCrx(buf: Buffer): { zip: Buffer; key: Buffer | null } {
  if (buf.length < 16 || buf.toString('latin1', 0, 4) !== 'Cr24') return { zip: buf, key: null };
  const version = buf.readUInt32LE(4);
  if (version === 3) {
    const headerLen = buf.readUInt32LE(8);
    if (12 + headerLen > buf.length) throw invalid('the CRX header runs past the file');
    if (headerLen > CRX_HEADER_MAX_BYTES) throw invalid(`the CRX header is over ${CRX_HEADER_MAX_BYTES / 1024} KiB`);
    const header = protoFields(buf.subarray(12, 12 + headerLen));
    const signed = header.get(10000)?.[0];
    const crxId = signed ? protoFields(signed).get(1)?.[0] : undefined;
    const proofs = [...(header.get(2) ?? []), ...(header.get(3) ?? [])];
    if (proofs.length > CRX_MAX_PROOFS) throw invalid(`the CRX header has more than ${CRX_MAX_PROOFS} key proofs`);
    const keys = proofs.map((proof) => protoFields(proof).get(1)?.[0]).filter((k): k is Buffer => !!k);
    const key = crxId ? keys.find((k) => createHash('sha256').update(k).digest().subarray(0, 16).equals(crxId)) ?? null : null;
    return { zip: buf.subarray(12 + headerLen), key };
  }
  if (version === 2) {
    const keyLen = buf.readUInt32LE(8), sigLen = buf.readUInt32LE(12);
    if (16 + keyLen + sigLen > buf.length) throw invalid('the CRX header runs past the file');
    return { zip: buf.subarray(16 + keyLen + sigLen), key: buf.subarray(16, 16 + keyLen) };
  }
  throw invalid(`CRX version ${version} is not one Chrome reads (2 or 3)`);
}

// ── zip ─────────────────────────────────────────────────────────────────────

const SAFE_NAME = /^[^\u0000-\u001f\u007f\\:*?"<>|]+$/;

/** A relative path inside the extension, or why not. */
function checkPath(name: string): string | null {
  if (!name || name.length > 512) return 'a file name is empty or over 512 characters';
  if (!SAFE_NAME.test(name)) return `the file name ${JSON.stringify(name.slice(0, 80))} has a control character, a backslash or a character Chrome refuses`;
  if (name.startsWith('/')) return `the file ${JSON.stringify(name.slice(0, 80))} has an absolute path`;
  const parts = name.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return `the file ${JSON.stringify(name.slice(0, 80))} has an empty, . or .. path segment`;
  return null;
}

const gzipAsync = promisify(gzip);
const inflateRawAsync = promisify(inflateRaw) as (b: Buffer, o: { maxOutputLength: number }) => Promise<Buffer>;

/** Every file of a zip: name -> bytes, read with the limits above. Directories are left out.
 *  Each entry inflates on zlib's thread pool, so a big upload never stalls the API's thread. */
export async function readZip(zip: Buffer): Promise<Map<string, Buffer>> {
  // The end of central directory record: within the last 64 KiB + 22 bytes (its comment).
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw invalid('not a zip file or CRX (no zip directory found)');
  const count = zip.readUInt16LE(eocd + 10), cdSize = zip.readUInt32LE(eocd + 12), cdOffset = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw invalid('zip64 archives are not taken; zip it again without zip64');
  if (count > EXTENSION_MAX_FILES) throw invalid(`more than ${EXTENSION_MAX_FILES} files`);
  if (cdOffset + cdSize > eocd) throw invalid('the zip directory is malformed');
  const out = new Map<string, Buffer>();
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || zip.readUInt32LE(p) !== 0x02014b50) throw invalid('the zip directory is malformed');
    const flags = zip.readUInt16LE(p + 8), method = zip.readUInt16LE(p + 10), crc = zip.readUInt32LE(p + 16);
    const csize = zip.readUInt32LE(p + 20), usize = zip.readUInt32LE(p + 24);
    const nameLen = zip.readUInt16LE(p + 28), extraLen = zip.readUInt16LE(p + 30), commentLen = zip.readUInt16LE(p + 32);
    const madeBy = zip.readUInt16LE(p + 4) >> 8, attrs = zip.readUInt32LE(p + 38), local = zip.readUInt32LE(p + 42);
    const name = zip.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) throw invalid(`the file ${JSON.stringify(name.slice(0, 80))} is encrypted`);
    // Unix symlink (S_IFLNK in the high half of the external attributes, made on Unix).
    if (madeBy === 3 && ((attrs >>> 16) & 0o170000) === 0o120000) throw invalid(`the file ${JSON.stringify(name.slice(0, 80))} is a symbolic link`);
    if (name.endsWith('/')) continue;
    const rel = name.replace(/^\.\//, '');
    const why = checkPath(rel);
    if (why) throw invalid(why);
    if (out.has(rel)) throw invalid(`the file ${JSON.stringify(rel.slice(0, 80))} is in the zip twice`);
    if (usize > EXTENSION_MAX_UNPACKED_BYTES || (total += usize) > EXTENSION_MAX_UNPACKED_BYTES) {
      throw invalid(`over ${EXTENSION_MAX_UNPACKED_BYTES / 1024 / 1024} MiB unpacked`);
    }
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw invalid('a zip entry is malformed');
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + csize > zip.length) throw invalid('a zip entry runs past the file');
    const raw = zip.subarray(start, start + csize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = await inflateRawAsync(raw, { maxOutputLength: Math.max(usize, 1) }); }
      catch { throw invalid(`the file ${JSON.stringify(rel.slice(0, 80))} does not inflate to its stated size`); }
    } else throw invalid(`the file ${JSON.stringify(rel.slice(0, 80))} uses compression method ${method}; only stored and deflate are taken`);
    if (data.length !== usize || (Bun.hash.crc32(data) >>> 0) !== crc) throw invalid(`the file ${JSON.stringify(rel.slice(0, 80))} fails its size or CRC check`);
    out.set(rel, data);
  }
  return out;
}

// ── the normalized form (stored, and what the guest unpacks) ────────────────

/** PTX1: "PTX1", then per file u16 name length, the UTF-8 name, u32 size, the bytes; gzipped at
 *  level 1 on zlib's thread pool (level 9 on the API's thread stalled it 30 s for a 34 MiB
 *  extension, review of #4055). */
export async function packFiles(files: Map<string, Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [Buffer.from('PTX1')];
  for (const [name, data] of files) {
    const n = Buffer.from(name, 'utf8');
    const h = Buffer.alloc(6);
    h.writeUInt16LE(n.length, 0); h.writeUInt32LE(data.length, 2);
    parts.push(h.subarray(0, 2), n, h.subarray(2), data);
  }
  return gzipAsync(Buffer.concat(parts), { level: 1 });
}

export function unpackFiles(packed: Buffer): Map<string, Buffer> {
  const b = gunzipSync(packed, { maxOutputLength: EXTENSION_MAX_UNPACKED_BYTES + EXTENSION_MAX_FILES * 520 + 4 });
  if (b.toString('latin1', 0, 4) !== 'PTX1') throw new Error('not a PTX1 bundle');
  const out = new Map<string, Buffer>();
  let i = 4;
  while (i < b.length) {
    const n = b.readUInt16LE(i); i += 2;
    const name = b.toString('utf8', i, i + n); i += n;
    const size = b.readUInt32LE(i); i += 4;
    out.set(name, b.subarray(i, i + size)); i += size;
  }
  return out;
}

// ── manifest and permissions ────────────────────────────────────────────────

/** Refused at upload unless allowed by name (see the top). */
export const DANGEROUS_PERMISSIONS: Readonly<Record<string, string>> = {
  debugger: 'drives any tab over the DevTools protocol, cookies and requests included, past restricted CDP',
  nativeMessaging: 'talks to programs outside the browser',
  proxy: 'sends the browser\'s traffic around its managed or custom proxy',
  privacy: 'can turn WebRTC\'s address handling back on, which shows the real address around a proxy',
};

/**
 * The permissions a browser with restricted CDP or a sealed profile allows: none reads a cookie,
 * a header, a request or response, stored site data, history or a file, captures the screen, or
 * changes where traffic goes. Anything else is refused there, so a permission Chrome adds later
 * is refused until it is listed here.
 */
export const RESTRICTED_PERMISSIONS: ReadonlySet<string> = new Set([
  'activeTab', 'alarms', 'contextMenus', 'fontSettings', 'i18n', 'idle', 'notifications', 'offscreen',
  'power', 'search', 'sidePanel', 'storage', 'system.cpu', 'system.display', 'system.memory', 'tabGroups', 'tabs',
  'tts', 'unlimitedStorage', 'webNavigation',
]);
/** Why some refused permissions are refused, for the 400. */
const REFUSED_BECAUSE: Readonly<Record<string, string>> = {
  cookies: 'reads every cookie, httpOnly ones included',
  debugger: 'drives any tab over DevTools, cookies included',
  webRequest: 'reads Cookie and Set-Cookie headers',
  webRequestBlocking: 'reads Cookie and Set-Cookie headers',
  webRequestAuthProvider: 'sees every request it answers',
  declarativeNetRequest: 'its rules can match Set-Cookie values, and the headers they add show them a character at a time',
  declarativeNetRequestWithHostAccess: 'its rules can match Set-Cookie values, and the headers they add show them a character at a time',
  declarativeNetRequestFeedback: 'reports which rules matched which requests',
  downloads: 'can fetch file:// URLs, the browser profile on disk included',
  proxy: 'sends traffic around the browser\'s proxy, so a client can intercept it',
  privacy: 'can turn WebRTC\'s address handling back on',
  nativeMessaging: 'talks to programs outside the browser',
  history: 'reads the browsing history', management: 'controls the other extensions', browsingData: 'clears site data',
  contentSettings: 'changes site permissions', pageCapture: 'saves whole pages', tabCapture: 'captures the screen',
  desktopCapture: 'captures the screen', identity: 'gets OAuth tokens', clipboardRead: 'reads the clipboard',
  userScripts: 'runs code it fetches into pages, in a world of its own a restricted client could reach',
  scripting: 'injects its code into pages in an isolated world, with its powers, where a restricted client could reach it',
  declarativeContent: 'its RequestContentScript action injects content scripts into pages',
  topSites: 'reads the most visited sites', bookmarks: 'reads bookmarks',
  readingList: 'reads the reading list', sessions: 'reads recently closed tabs and other devices',
};

export interface ManifestSummary {
  name: string;
  version: string;
  description: string | null;
  /** API permissions, required and optional, deduplicated. */
  permissions: string[];
  /** Host patterns: host_permissions, optional ones, content script matches. */
  hostPermissions: string[];
  /** Each content_scripts entry's world, in order: "MAIN" (the page's own) or "ISOLATED" (the default). */
  contentScriptWorlds: string[];
}

const strings = (v: unknown, where: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x.length <= 2048) || v.length > 500) throw invalid(`${where} must be a list of strings`);
  return v as string[];
};
const VERSION = /^(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){0,3}$/;

const MSG = /^__MSG_([A-Za-z0-9_@]+)__$/;
/** The default locale's messages (_locales/<default_locale>/messages.json), read once for every
 *  localized field: {} when there is none, it is over LOCALE_MESSAGES_MAX_BYTES, or it is not a
 *  JSON object. Read only when a field names a message. */
function localeMessages(manifest: Record<string, unknown>, files: Map<string, Buffer>): Record<string, unknown> {
  if (typeof manifest.default_locale !== 'string') return {};
  const raw = files.get(`_locales/${manifest.default_locale}/messages.json`);
  if (!raw || raw.length > LOCALE_MESSAGES_MAX_BYTES) return {};
  try {
    const v = JSON.parse(raw.toString('utf8').replace(/^\ufeff/, ''));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
/** The `__MSG_name__` of a localized manifest field, from the default locale's messages. */
function localized(value: string, msgs: () => Record<string, unknown>): string {
  const m = MSG.exec(value);
  if (!m) return value;
  const want = m[1]!.toLowerCase();
  const hit = Object.entries(msgs()).find(([k]) => k.toLowerCase() === want)?.[1] as { message?: unknown } | undefined;
  return hit && typeof hit === 'object' && typeof hit.message === 'string' && hit.message ? hit.message : value;
}

export function checkManifest(manifest: unknown, files: Map<string, Buffer>): ManifestSummary {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw invalid('manifest.json is not a JSON object');
  const m = manifest as Record<string, unknown>;
  if (m.manifest_version !== 3) {
    throw invalid(`manifest_version must be 3 (got ${JSON.stringify(m.manifest_version ?? null)}): Chrome no longer runs manifest_version 2 extensions`);
  }
  if (typeof m.name !== 'string' || !m.name.trim() || m.name.length > NAME_MAX) throw invalid(`manifest name must be a string of 1 to ${NAME_MAX} characters`);
  if (typeof m.version !== 'string' || !VERSION.test(m.version) || m.version.split('.').some((x) => Number(x) > 65535)) {
    throw invalid('manifest version must be 1 to 4 dot-separated numbers of 0 to 65535, e.g. "1.2.3"');
  }
  const need = (path: unknown, what: string) => {
    if (typeof path !== 'string') throw invalid(`${what} must be a file name`);
    const rel = path.replace(/^\//, '');
    if (!files.has(rel)) throw invalid(`${what} names ${JSON.stringify(rel.slice(0, 80))}, which is not in the extension`);
  };
  const bg = m.background as Record<string, unknown> | undefined;
  if (bg !== undefined) {
    if (!bg || typeof bg !== 'object') throw invalid('background must be an object');
    if (bg.scripts !== undefined || bg.page !== undefined) throw invalid('background.scripts and background.page are manifest_version 2; use background.service_worker');
    if (bg.service_worker !== undefined) need(bg.service_worker, 'background.service_worker');
  }
  const matches: string[] = [], worlds: string[] = [];
  if (m.content_scripts !== undefined) {
    if (!Array.isArray(m.content_scripts) || m.content_scripts.length > 100) throw invalid('content_scripts must be a list');
    for (const [i, cs] of (m.content_scripts as unknown[]).entries()) {
      if (!cs || typeof cs !== 'object') throw invalid(`content_scripts[${i}] must be an object`);
      const c = cs as Record<string, unknown>;
      matches.push(...strings(c.matches, `content_scripts[${i}].matches`));
      for (const f of strings(c.js, `content_scripts[${i}].js`)) need(f, `content_scripts[${i}].js`);
      for (const f of strings(c.css, `content_scripts[${i}].css`)) need(f, `content_scripts[${i}].css`);
      if (c.world !== undefined && c.world !== 'ISOLATED' && c.world !== 'MAIN') throw invalid(`content_scripts[${i}].world must be "ISOLATED" or "MAIN"`);
      worlds.push(c.world === 'MAIN' ? 'MAIN' : 'ISOLATED');
    }
  }
  const perms = [...strings(m.permissions, 'permissions'), ...strings(m.optional_permissions, 'optional_permissions')];
  // A host pattern in `permissions` is manifest_version 2's place for it; read it as one anyway.
  const isHost = (p: string) => p === '<all_urls>' || p.includes('://');
  const hosts = [
    ...strings(m.host_permissions, 'host_permissions'), ...strings(m.optional_host_permissions, 'optional_host_permissions'),
    ...matches, ...perms.filter(isHost),
  ];
  let msgs: Record<string, unknown> | undefined;
  const messages = () => (msgs ??= localeMessages(m, files));
  const description = typeof m.description === 'string' ? localized(m.description, messages).slice(0, 300) : null;
  return {
    name: localized(m.name, messages).slice(0, NAME_MAX), version: m.version, description,
    permissions: [...new Set(perms.filter((p) => !isHost(p)))].sort(),
    hostPermissions: [...new Set(hosts)].sort(),
    contentScriptWorlds: worlds,
  };
}

/** The dangerous permissions `perms` asks for that `allowed` does not name. */
export function dangerousRefused(perms: readonly string[], allowed: readonly string[]): string[] {
  return perms.filter((p) => Object.hasOwn(DANGEROUS_PERMISSIONS, p) && !allowed.includes(p));
}

/** A host or match pattern that reaches file:// URLs (`*://` is http and https only). */
const reachesFile = (pattern: string) => pattern === '<all_urls>' || pattern.startsWith('file:');

/** Why the extension cannot run in a browser with restricted CDP or a sealed profile ([] = it can):
 *  every permission not on RESTRICTED_PERMISSIONS, file-reaching host patterns, and content
 *  scripts in an isolated world (see the top). */
export function restrictedBlockers(s: Pick<ManifestSummary, 'permissions' | 'hostPermissions' | 'contentScriptWorlds'>): string[] {
  const out = s.permissions.filter((p) => !RESTRICTED_PERMISSIONS.has(p))
    .map((p) => `the ${p} permission ${REFUSED_BECAUSE[p] ?? 'is not one a restricted or sealed browser allows'}`);
  const fileHosts = s.hostPermissions.filter(reachesFile);
  if (fileHosts.length) {
    out.push(`the host pattern ${fileHosts.map((h) => JSON.stringify(h)).join(', ')} reaches file:// URLs, the browser profile on disk included (use "*://*/*" for every web site)`);
  }
  const isolated = s.contentScriptWorlds.flatMap((w, i) => (w === 'MAIN' ? [] : [`content_scripts[${i}]`]));
  if (isolated.length) {
    out.push(`${isolated.join(', ')} ${isolated.length > 1 ? 'run' : 'runs'} in an isolated world with the extension's powers, which a restricted client could reach through CDP (with "world": "MAIN" a content script runs in the page's own world, without extension APIs)`);
  }
  return out;
}

// ── parsing an upload ───────────────────────────────────────────────────────

export interface ParsedExtension extends ManifestSummary {
  /** The files as the guest writes them: one top folder taken off, manifest.json with its key. */
  files: Map<string, Buffer>;
  /** The manifest's public key (base64 DER), the CRX's when the manifest had none; null: none. */
  key: string | null;
  unpackedBytes: number;
}

/** A CRX or zip, read, checked and normalized. Throws BrowserError (400 extension_invalid). */
export async function parseExtension(upload: Buffer): Promise<ParsedExtension> {
  if (upload.length > EXTENSION_MAX_BYTES) throw refuse(413, 'payload_too_large', `extension: over ${EXTENSION_MAX_BYTES / 1024 / 1024} MiB`);
  const { zip, key: crxKey } = unwrapCrx(upload);
  let files = await readZip(zip);
  if (!files.has('manifest.json')) {
    // One top folder holding manifest.json (a zip of the folder rather than of its contents).
    const tops = new Set([...files.keys()].map((k) => k.split('/')[0]));
    const [top] = tops;
    if (tops.size === 1 && files.has(`${top}/manifest.json`)) {
      // Every name must sit inside that folder, and still be a name once it is taken off: a file
      // named like the folder ("ext" beside "ext/manifest.json") would become "".
      const inside = [...files.keys()].filter((k) => !k.startsWith(`${top}/`));
      if (inside.length) throw invalid(`the file ${JSON.stringify(inside[0]!.slice(0, 80))} is beside the folder that holds manifest.json`);
      files = new Map([...files].map(([k, v]) => [k.slice(top!.length + 1), v]));
      for (const k of files.keys()) { const why = checkPath(k); if (why) throw invalid(why); }
    } else throw invalid('no manifest.json at the top of the extension');
  }
  const raw = files.get('manifest.json')!;
  if (raw.length > MANIFEST_MAX_BYTES) throw invalid(`manifest.json is over ${MANIFEST_MAX_BYTES / 1024} KiB`);
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(raw.toString('utf8').replace(/^﻿/, '')); }
  catch (e) { throw invalid(`manifest.json is not valid JSON (${(e as Error).message.slice(0, 120)})`); }
  const summary = checkManifest(manifest, files);
  let key: string | null = null;
  // A store CRX names the Web Store as its update_url, which the browser's policy blocks
  // (extensionsGuest.ts): it is loaded unpacked and never updated, so the field goes.
  let rewrite = false;
  if (manifest.update_url !== undefined) { delete manifest.update_url; rewrite = true; }
  if (manifest.key !== undefined) {
    if (typeof manifest.key !== 'string' || !/^[A-Za-z0-9+/=\s]{40,4096}$/.test(manifest.key)) throw invalid('manifest key must be a base64 public key');
    key = manifest.key.replace(/\s/g, '');
  } else if (crxKey) {
    key = crxKey.toString('base64');
    manifest.key = key; rewrite = true;
  }
  if (rewrite) files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2)));
  let unpacked = 0;
  for (const v of files.values()) unpacked += v.length;
  return { ...summary, files, key, unpackedBytes: unpacked };
}

/** The ID Chromium gives this extension in a browser: its key's, else its folder's. */
export const chromeIdOf = (id: string, key: string | null) => (key ? chromeIdForKey(Buffer.from(key, 'base64')) : chromeIdForPath(extensionDir(id)));

// ── the store ───────────────────────────────────────────────────────────────

type Row = typeof browserExtensions.$inferSelect;

export function extensionView(r: Omit<Row, 'bundle'>) {
  return {
    id: r.id, name: r.name, version: r.version, description: r.description,
    chrome_id: r.chromeId, permissions: r.permissions, host_permissions: r.hostPermissions,
    allowed_permissions: r.allowedPermissions,
    // Empty: it may be attached to any browser. Otherwise why a browser with restricted CDP or a
    // sealed profile refuses it, from today's list (never stored).
    restricted_blockers: restrictedBlockers(r),
    size_bytes: r.sizeBytes, unpacked_bytes: r.unpackedBytes, files: r.files, sha256: r.sha256,
    created_at: r.createdAt.toISOString(),
  };
}
export type ExtensionView = ReturnType<typeof extensionView>;

const COLS = {
  id: browserExtensions.id, orgId: browserExtensions.orgId, name: browserExtensions.name, version: browserExtensions.version,
  description: browserExtensions.description, chromeId: browserExtensions.chromeId, permissions: browserExtensions.permissions,
  hostPermissions: browserExtensions.hostPermissions, allowedPermissions: browserExtensions.allowedPermissions,
  contentScriptWorlds: browserExtensions.contentScriptWorlds,
  sizeBytes: browserExtensions.sizeBytes,
  unpackedBytes: browserExtensions.unpackedBytes, files: browserExtensions.files, sha256: browserExtensions.sha256,
  createdBy: browserExtensions.createdBy, createdAt: browserExtensions.createdAt,
};

export async function createExtension(auth: AuthCtx, upload: Buffer, opts: { name?: string; allowPermissions?: string[] } = {}): Promise<ExtensionView> {
  const allow = [...new Set(opts.allowPermissions ?? [])];
  const unknown = allow.filter((p) => !Object.hasOwn(DANGEROUS_PERMISSIONS, p));
  if (unknown.length) {
    throw refuse(400, 'bad_request', `allow_permissions takes only ${Object.keys(DANGEROUS_PERMISSIONS).join(', ')}; got ${unknown.join(', ')}`);
  }
  const ext = await parseExtension(upload);
  const refused = dangerousRefused(ext.permissions, allow);
  if (refused.length) {
    throw refuse(400, 'extension_permission_refused',
      `extension: it asks for ${refused.map((p) => `${p} (${DANGEROUS_PERMISSIONS[p]})`).join('; ')}. Upload it again with allow_permissions=${refused.join(',')} if you mean it`);
  }
  const [{ n }] = await dbGlobal.select({ n: sql<number>`count(*)::int` }).from(browserExtensions).where(eq(browserExtensions.orgId, auth.orgId));
  if (n >= EXTENSIONS_PER_ORG) throw refuse(409, 'extension_limit', `your organization holds ${EXTENSIONS_PER_ORG} extensions; delete one first`);
  const id = `bex_${ulid()}`;
  const [row] = await dbGlobal.insert(browserExtensions).values({
    id, orgId: auth.orgId, name: (opts.name?.trim() || ext.name).slice(0, NAME_MAX), version: ext.version, description: ext.description,
    chromeId: chromeIdOf(id, ext.key), permissions: ext.permissions, hostPermissions: ext.hostPermissions,
    contentScriptWorlds: ext.contentScriptWorlds,
    allowedPermissions: allow.filter((p) => ext.permissions.includes(p)),
    bundle: await packFiles(ext.files), sizeBytes: upload.length, unpackedBytes: ext.unpackedBytes, files: ext.files.size,
    sha256: createHash('sha256').update(upload).digest('hex'), createdBy: auth.userId ?? null,
  }).returning(COLS);
  return extensionView(row!);
}

export async function listExtensions(auth: AuthCtx, limit: number, offset: number) {
  const where = orgScope(auth, browserExtensions);
  const rows = await dbGlobal.select(COLS).from(browserExtensions).where(where)
    .orderBy(desc(browserExtensions.createdAt), desc(browserExtensions.id)).limit(limit + 1).offset(offset);
  const [{ n }] = await dbGlobal.select({ n: sql<number>`count(*)::int` }).from(browserExtensions).where(where);
  return { rows: rows.slice(0, limit).map(extensionView), total: n, has_more: rows.length > limit };
}

const notFound = () => refuse(404, 'extension_not_found', 'no such extension in your organization');

export async function getExtension(auth: AuthCtx, id: string): Promise<ExtensionView> {
  const [r] = await dbGlobal.select(COLS).from(browserExtensions).where(and(eq(browserExtensions.id, id), orgScope(auth, browserExtensions))).limit(1);
  if (!r) throw notFound();
  return extensionView(r);
}

/** Deleted from the store. A running browser keeps the copy it was created with. */
export async function deleteExtension(auth: AuthCtx, id: string): Promise<{ id: string; deleted: true }> {
  const r = await dbGlobal.delete(browserExtensions).where(and(eq(browserExtensions.id, id), orgScope(auth, browserExtensions))).returning({ id: browserExtensions.id });
  if (!r.length) throw notFound();
  return { id, deleted: true };
}

/** What a browser create carries of each extension it attaches. */
export interface AttachedExtension { id: string; name: string; version: string; chrome_id: string; bundle: Buffer }

/**
 * The extensions a create names, checked before anything is made: each the org's (404
 * extension_not_found), at most EXTENSIONS_PER_BROWSER, none twice, and none with a
 * RESTRICTED_BLOCKERS reason on a browser with restricted CDP or a sealed profile (400
 * extension_not_allowed, naming the reasons).
 */
export async function extensionsForCreate(
  auth: AuthCtx, ids: readonly string[], browser: { restricted: boolean; profileId?: string; sealed?: boolean },
): Promise<AttachedExtension[]> {
  if (!ids.length) return [];
  if (new Set(ids).size !== ids.length) throw refuse(400, 'bad_request', 'extensions: an extension is named twice');
  if (ids.length > EXTENSIONS_PER_BROWSER) throw refuse(400, 'bad_request', `extensions: at most ${EXTENSIONS_PER_BROWSER} per browser`);
  const rows = await dbGlobal.select({ ...COLS, bundle: browserExtensions.bundle }).from(browserExtensions)
    .where(and(inArray(browserExtensions.id, [...ids]), eq(browserExtensions.orgId, auth.orgId)));
  const missing = ids.filter((id) => !rows.some((r) => r.id === id));
  if (missing.length) throw refuse(404, 'extension_not_found', `no such extension in your organization: ${missing.join(', ')}`);
  // `browser.sealed`: the profile's seal as the create's own read of it saw it (profileLoader), so the
  // check and the mark the browser gets agree; else read here.
  const sealed = browser.sealed !== undefined ? browser.sealed : browser.profileId
    ? (await dbGlobal.select({ exportable: browserProfiles.exportable }).from(browserProfiles)
      .where(and(eq(browserProfiles.id, browser.profileId), eq(browserProfiles.orgId, auth.orgId))).limit(1))[0]?.exportable === false
    : false;
  if (browser.restricted || sealed) {
    // From the stored permissions and today's list, not a verdict kept from the upload.
    const why = rows.map((r) => [r, restrictedBlockers(r)] as const)
      .filter(([, b]) => b.length).map(([r, b]) => `${r.id} (${r.name}): ${b.join('; ')}`);
    if (why.length) {
      const what = browser.restricted
        ? 'a browser with restricted CDP promises that its cookies cannot be exported through CDP'
        : 'a browser started from a sealed profile keeps the profile\'s state inside Platinum';
      throw refuse(400, 'extension_not_allowed',
        `extensions: ${what}, and these extensions ask for more than it allows (the permissions ${[...RESTRICTED_PERMISSIONS].join(', ')}; content scripts in the page's own world only): ${why.join(' | ')}`);
    }
  }
  return ids.map((id) => {
    const r = rows.find((x) => x.id === id)!;
    return { id, name: r.name, version: r.version, chrome_id: r.chromeId, bundle: Buffer.from(r.bundle) };
  });
}

/** What a browser's reads show of its extensions. */
export const attachedView = (e: Pick<AttachedExtension, 'id' | 'name' | 'version' | 'chrome_id'>) =>
  ({ id: e.id, name: e.name, version: e.version, chrome_id: e.chrome_id });

/**
 * Why a browser that carries these extensions (a row's `extensions`) may not hold a sealed profile's
 * state, or null when it may. The create-time rule (extensionsForCreate) kept for the later ways a
 * browser comes to hold one: load-profile into it, a save from it into a sealed profile, a persist
 * browser's save at a stop, and a create whose profile was sealed after the route checked. From the
 * stored permissions and today's list; an extension no longer in the store cannot be checked and counts
 * as one that fails.
 */
export async function sealedExtensionRefusal(orgId: string, attached: ReadonlyArray<{ id: string }> | null | undefined): Promise<string | null> {
  if (!attached?.length) return null;
  const ids = attached.map((e) => e.id);
  const rows = await dbGlobal.select(COLS).from(browserExtensions)
    .where(and(inArray(browserExtensions.id, ids), eq(browserExtensions.orgId, orgId)));
  const why = ids.map((id) => {
    const r = rows.find((x) => x.id === id);
    if (!r) return `${id}: no longer in your store, so its permissions cannot be checked`;
    const b = restrictedBlockers(r);
    return b.length ? `${r.id} (${r.name}): ${b.join('; ')}` : '';
  }).filter(Boolean);
  return why.length
    ? `a browser that holds a sealed profile's state keeps it inside Platinum, and these extensions ask for more than that allows (the permissions ${[...RESTRICTED_PERMISSIONS].join(', ')}; content scripts in the page's own world only): ${why.join(' | ')}`
    : null;
}
