// `pt browser extension …`: the organization's Chrome extensions (POST/GET/DELETE
// /v1/browsers/extensions). Its lines are read strictly (browserStrict.ts).
import { defineCommand } from 'citty';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { GLOBAL_ARGS, handler, note } from '../util';
import { ApiError } from '../client';
import { CliError } from '../context';
import { render, paint, termSafe, type Column } from '../output';
import { bytes, canAsk, morePages, pageQuery, sure } from './browser';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name' },
  { key: 'version' },
  { key: 'restricted', header: 'restricted browsers', get: (r) => (r.restricted_blockers?.length ? 'refuse it' : 'take it') },
  { key: 'size', get: (r) => bytes(Number(r.size_bytes) || 0) },
  { key: 'created_at' },
];
const EXTENSION_ID = { type: 'positional', required: true, description: 'Extension id (bex_…)' } as const;
const MAX_BYTES = 10 * 1024 * 1024;   // the API's EXTENSION_MAX_BYTES
const CRX_HEADER_MAX = 512 * 1024;   // CRX_HEADER_MAX_BYTES

/** Whether these bytes have the outline of a zip: its first entry at the start, and a directory's end record where the
 *  API looks for one. The API reads the rest. */
function zipShaped(b: Buffer): boolean {
  if (b.length < 26 || b.readUInt32LE(0) !== 0x04034b50) return false;
  for (let i = b.length - 22; i >= Math.max(4, b.length - 22 - 0xffff); i--) if (b.readUInt32LE(i) === 0x06054b50) return true;
  return false;
}
/** A CRX is a header (version 2: a key and a signature, 3: one block of at most 512 KiB) with a zip after it. */
function extensionShaped(b: Buffer): boolean {
  if (b.length < 16 || b.toString('latin1', 0, 4) !== 'Cr24') return zipShaped(b);
  const version = b.readUInt32LE(4), len = b.readUInt32LE(8);
  const at = version === 2 ? 16 + len + b.readUInt32LE(12) : version === 3 && len <= CRX_HEADER_MAX ? 12 + len : b.length;
  return zipShaped(b.subarray(at));
}

/** The extension's bytes. The path is checked before it is opened (opening a pipe would wait for its writer), and the
 *  file again once it is: only a file is read, and never more of it than the API takes. */
function readExtension(path: string): Uint8Array {
  const no = (why: string, hint?: string) => new CliError(`cannot upload ${termSafe(path)}: ${why}`, hint);
  const check = (s: ReturnType<typeof fstatSync>) => {
    if (s.isSymbolicLink()) throw no('it is a symbolic link', 'give the file itself');
    if (s.isDirectory()) throw no('it is a folder', 'zip the folder and upload the zip');
    if (!s.isFile()) throw no('it is not a file');
    if (s.size > MAX_BYTES) throw no('it is over 10 MiB, the most an extension may be');
  };
  let fd: number | undefined;
  try {
    check(lstatSync(path));
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    check(fstatSync(fd));
    const buf = Buffer.alloc(MAX_BYTES + 1);
    let n = 0;
    for (let got; n < buf.length && (got = readSync(fd, buf, n, buf.length - n, null)); ) n += got;
    if (n > MAX_BYTES) throw no('it is over 10 MiB, the most an extension may be');
    const file = buf.subarray(0, n);
    if (!extensionShaped(file)) throw no('it is not a CRX or a zip');
    return file;
  } catch (e) {
    throw e instanceof CliError ? e : no((e as Error).message);
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** `--allow-permissions` as plain names, so that a hint made of them can be pasted. */
function permissions(v: unknown): string[] {
  const names = v === undefined ? [] : String(v).split(',').map((p) => p.trim());
  if (names.some((p) => !/^[A-Za-z][A-Za-z.]*$/.test(p))) throw new CliError('--allow-permissions takes permission names with a comma between them', 'for example: --allow-permissions debugger,proxy');
  return [...new Set(names)];
}

/** The API's refusal of a permission, with the flag that allows it: what it refused, and what was allowed already. */
function withFlag(e: unknown, allowed: string[]): unknown {
  const refused = e instanceof ApiError && e.code === 'extension_permission_refused' ? /allow_permissions=([A-Za-z,]+)/.exec(e.message)?.[1] : undefined;
  if (!refused) return e;
  const { status, message, code } = e as ApiError;
  return new CliError(`(${status}) ${termSafe(message)} [${code}]`, `to allow it: --allow-permissions ${[...new Set([...allowed, ...refused.split(',').filter(Boolean)])].join(',')}`);
}

const upload = defineCommand({
  meta: { name: 'upload', description: 'Upload a Chrome extension: a CRX, or a zip of its folder (manifest_version 3, at most 10 MiB).' },
  args: {
    ...GLOBAL_ARGS,
    file: { type: 'positional', required: true, description: 'The .crx or .zip file' },
    name: { type: 'string', description: 'A name of your own (default: the manifest\'s)' },
    'allow-permissions': { type: 'string', description: 'Comma-separated dangerous permissions you allow it: debugger, nativeMessaging, proxy, privacy. It is refused when it asks for one you do not name' },
  },
  run: handler(async (ctx, args) => {
    const allowed = permissions(args['allow-permissions']);
    const query = { name: args.name, allow_permissions: allowed.length ? allowed.join(',') : undefined };
    render(await ctx.client.post('/v1/browsers/extensions', readExtension(String(args.file)), query).catch((e) => { throw withFlag(e, allowed); }), ctx.output);
  }),
});
const list = defineCommand({
  meta: { name: 'list', description: 'List extensions, newest first.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', empty: true, description: 'Page size (1-200, default 50)' }, offset: { type: 'string', empty: true, description: 'Rows to skip' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers/extensions', pageQuery(args));
    render(ctx.output === 'table' ? r.rows : r, ctx.output, COLS);
    morePages(ctx, r, args.offset);
  }),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one extension: its permissions, and why a restricted browser would refuse it.' },
  args: { ...GLOBAL_ARGS, id: EXTENSION_ID },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/browsers/extensions/${args.id}`), ctx.output)),
});
/** What a delete does to the browsers that have it (apps/api/src/browsers/extensions.ts sealedExtensionRefusal). */
const RM_EFFECT = 'Browsers created with it keep their copy, but can no longer load a sealed profile or save into one, and one that persists into a sealed profile stops without saving.';
const rm = defineCommand({
  meta: { name: 'rm', description: `Delete an extension. ${RM_EFFECT} Asks first.` },
  args: { ...GLOBAL_ARGS, id: EXTENSION_ID, yes: { type: 'boolean', alias: 'y', description: 'Do not ask' } },
  run: handler(async (ctx, args) => {
    canAsk(ctx, args.yes);
    await sure(args.yes, `Delete extension ${args.id}? ${RM_EFFECT} This cannot be undone.`);
    const r = await ctx.client.del(`/v1/browsers/extensions/${args.id}`);
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` deleted ${args.id}`);
  }),
});

export const browserExtensionCommand = defineCommand({
  meta: { name: 'extension', description: 'Manage your organization\'s Chrome extensions, which a browser loads at create.' },
  subCommands: { upload, list, ls: list, get, rm, delete: rm },
});
