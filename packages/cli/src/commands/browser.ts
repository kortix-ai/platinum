import { defineCommand } from 'citty';
import { readFileSync, openSync, fchmodSync, writeSync, closeSync } from 'node:fs';
import { GLOBAL_ARGS, handler, note, resourceIdSegment } from '../util';
import { CliError, type Ctx } from '../context';
import { render, paint, termSafe, type Column } from '../output';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name ?? '-' },
  { key: 'status', get: (r) => (r.status === 'running' ? paint.green(r.status) : r.status === 'failed' ? paint.red(r.status) : String(r.status)) },
  { key: 'region', get: (r) => r.region ?? '-' },
];

const ID = { type: 'positional', required: true, description: 'Browser id (brw_…)' } as const;
const METADATA = { type: 'string', description: 'A tag key=value. Repeatable' } as const;
const METADATA_FILTER = { type: 'string', description: 'Only rows tagged key=value. Repeatable (all must match)' } as const;

/** `--metadata k=v`, repeatable: citty gives a string for one and an array for several. */
export function metadataPairs(v: unknown): Record<string, string> | undefined {
  const items = v === undefined ? [] : (Array.isArray(v) ? v : [v]);
  if (!items.length) return undefined;
  const out: Record<string, string> = {};
  for (const item of items) {
    const s = String(item);
    const i = s.indexOf('=');
    if (i < 1 || i === s.length - 1) throw new CliError(`--metadata ${s}: expected key=value`);
    out[s.slice(0, i)] = s.slice(i + 1);
  }
  return out;
}
/** The metadata[key]=value query both browser lists filter on. */
export const metadataQuery = (v: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(metadataPairs(v) ?? {}).map(([k, val]) => [`metadata[${k}]`, val]));

/** Print the CDP URL alone on stdout in table mode so it pipes; it is a credential. */
function printCdp(ctx: { output: string }, r: any): void {
  if (ctx.output !== 'table') return render(r, ctx.output);
  process.stdout.write(String(r.cdp_url) + '\n');
}

/** A table is one page: say on stderr when there are more rows, and the flag that shows them.
 *  JSON output carries `total` and `has_more` itself. */
function morePages(ctx: Ctx, r: any, offset: string | undefined): void {
  if (ctx.output !== 'table' || !r?.has_more || !Array.isArray(r.rows)) return;
  const next = (Number.parseInt(offset ?? '0', 10) || 0) + r.rows.length;
  note(ctx, `showing ${r.rows.length} of ${r.total}; next page: --offset ${next}`);
}

const list = defineCommand({
  meta: { name: 'list', description: 'List browsers.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Page size' }, offset: { type: 'string', description: 'Rows to skip' }, metadata: METADATA_FILTER },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers', { limit: args.limit, offset: args.offset, ...metadataQuery(args.metadata) });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, COLS);
    morePages(ctx, r, args.offset);
  }),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Create a browser and print its CDP URL (a credential).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', description: 'Browser name' },
    'idle-timeout': { type: 'string', description: 'Minutes idle before auto-pause (0 = never)' },
    'web-bot-auth': { type: 'boolean', description: 'Sign every request (Web Bot Auth) under the platform key' },
    'web-bot-auth-key': { type: 'string', description: 'Sign every request under one of your signing keys (its id)' },
    region: { type: 'string', description: 'Region' },
    'cdp-access': { type: 'string', description: 'restricted: CDP clients drive pages but cannot read cookies (default full)' },
    'console-events': { type: 'boolean', description: 'CDP clients get the page\'s console calls and uncaught errors; pages can then tell a client is attached (default off)' },
    // Not --profile: that is the global flag naming the CLI config profile.
    'browser-profile': { type: 'string', description: 'Start with a saved profile (bpf_…)' },
    'max-duration': { type: 'string', description: 'Pause it once it has run this many minutes in one go (1-10080)' },
    'on-expire': { type: 'string', description: 'At --max-duration: pause (default) or delete' },
    headful: { type: 'boolean', description: 'A real Chromium window on a virtual 1920x1080 display instead of headless' },
    metadata: METADATA,
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args['web-bot-auth-key']) body.web_bot_auth = { key_id: resourceIdSegment(args['web-bot-auth-key'], 'signing key id') };
    else if (args['web-bot-auth']) body.web_bot_auth = true;
    if (args.headful) body.headful = true;
    const metadata = metadataPairs(args.metadata);
    if (metadata) body.metadata = metadata;
    if (args.name) body.name = args.name;
    if (args['browser-profile']) body.profile_id = resourceIdSegment(args['browser-profile'], 'browser profile id');
    if (args['idle-timeout'] !== undefined) body.idle_timeout_minutes = Number(args['idle-timeout']);
    if (args['max-duration'] !== undefined) body.max_duration_minutes = Number(args['max-duration']);
    if (args['on-expire'] !== undefined) body.on_expire = args['on-expire'];
    if (args.region) body.region = args.region;
    if (args['cdp-access'] !== undefined) {
      if (args['cdp-access'] !== 'full' && args['cdp-access'] !== 'restricted') throw new CliError('--cdp-access must be full or restricted');
      body.cdp_access = args['cdp-access'];
    }
    if (args['console-events']) body.console_events = true;
    printCdp(ctx, await ctx.client.post('/v1/browsers', body));
  }),
});
/** A byte count for people: 1536 MiB reads as 1.5 GiB. */
const bytes = (n: number) => {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i ? v.toFixed(1) : v} ${units[i]}`;
};
/** The usage estimate and expiry `pt browser get` prints under its table (JSON carries them as they are). */
export function usageLines(r: any): string[] {
  const u = r?.usage;
  const out: string[] = [];
  if (u) {
    const s = Number(u.running_seconds) || 0;
    out.push(`usage (estimate since ${termSafe(u.since)}): ran ${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m, `
      + `egress ${bytes(Number(u.egress_bytes) || 0)}, residential ${bytes(Number(u.residential_bytes) || 0)}, about $${Number(u.estimated_cost_usd).toFixed(4)}`);
  }
  if (r?.expires_at) out.push(`expires ${termSafe(r.expires_at)}: ${r.on_expire === 'delete' ? 'deleted' : 'paused'} then (max ${Number(r.max_duration_minutes)} min in one go)`);
  return out;
}
const get = defineCommand({
  meta: { name: 'get', description: 'Show one browser, with its usage and cost so far (an estimate).' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/browsers/${args.id}`);
    render(r, ctx.output);
    if (ctx.output === 'table') for (const line of usageLines(r)) note(ctx, line);
  }),
});
const pause = defineCommand({
  meta: { name: 'pause', description: 'Pause a browser. Closes every CDP connection.' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => { await ctx.client.post(`/v1/browsers/${args.id}/pause`, {}); note(ctx, paint.green('✓') + ` paused ${args.id}`); }),
});
const resume = defineCommand({
  meta: { name: 'resume', description: 'Resume a browser and print a fresh CDP URL.' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => printCdp(ctx, await ctx.client.post(`/v1/browsers/${args.id}/resume`, {}))),
});
const cdpUrl = defineCommand({
  meta: { name: 'cdp-url', description: 'Mint a CDP URL. --rotate invalidates every earlier URL.' },
  args: {
    ...GLOBAL_ARGS,
    id: ID,
    ttl: { type: 'string', description: 'Lifetime in seconds (60-86400, default 3600)' },
    rotate: { type: 'boolean', description: 'Invalidate every earlier CDP URL (browser must be running)' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.ttl) body.ttl_seconds = Number(args.ttl);
    if (args.rotate) body.rotate = true;
    printCdp(ctx, await ctx.client.post(`/v1/browsers/${args.id}/cdp-url`, body));
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a browser and its profile permanently.' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/browsers/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

// ── live links and the handoff: the browser's screen for someone without its CDP URL ──

const oneOf = (flag: string, v: unknown, allowed: string[]) => {
  if (v === undefined) return undefined;
  if (!allowed.includes(String(v))) throw new CliError(`--${flag} must be ${allowed.join(' or ')}`);
  return String(v);
};
/** In table mode, the page URL alone on stdout (or the CDP URL with --cdp), so it pipes; it is a credential. */
function printLive(ctx: { output: string }, r: any, cdp: boolean): void {
  if (ctx.output !== 'table') return render(r, ctx.output);
  process.stdout.write(String(cdp ? r.cdp_url : r.url) + '\n');
}
const liveUrl = defineCommand({
  meta: { name: 'live-url', description: 'A link to the browser\'s screen: view (watch) or control (watch and type). Prints the page to embed.' },
  args: {
    ...GLOBAL_ARGS,
    id: ID,
    mode: { type: 'string', description: 'view (default), control, or drive (also opens, closes and moves tabs)' },
    ttl: { type: 'string', description: 'Seconds the link opens new connections (60-86400, default 3600)' },
    cdp: { type: 'boolean', description: 'Print the scoped CDP WebSocket URL instead of the page' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    const mode = oneOf('mode', args.mode, ['view', 'control', 'drive']);
    if (mode) body.mode = mode;
    if (args.ttl) body.ttl_seconds = Number(args.ttl);
    printLive(ctx, await ctx.client.post(`/v1/browsers/${args.id}/live-url`, body), !!args.cdp);
  }),
});
const revokeLiveUrl = defineCommand({
  meta: { name: 'revoke-live-url', description: 'Cut off one live link: new connections are refused and open ones close.' },
  args: { ...GLOBAL_ARGS, id: ID, link: { type: 'positional', required: true, description: 'Live link id (lvl_…)' } },
  run: handler(async (ctx, args) => {
    const link = resourceIdSegment(args.link, 'live link id');
    await ctx.client.del(`/v1/browsers/${args.id}/live-url/${link}`);
    note(ctx, paint.green('✓') + ` revoked ${link}`);
  }),
});
const handoffStart = defineCommand({
  meta: { name: 'start', description: 'Hand the browser to a person: prints their control link; the agent\'s input is refused until it ends.' },
  args: {
    ...GLOBAL_ARGS,
    id: ID,
    instructions: { type: 'string', description: 'What the person should do (shown on the page)' },
    timeout: { type: 'string', description: 'Seconds until it ends by itself (30-3600, default 600)' },
    block: { type: 'string', description: 'input (default): the agent loses input and navigation; all: every command' },
    cdp: { type: 'boolean', description: 'Print the scoped CDP WebSocket URL instead of the page' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.instructions) body.instructions = args.instructions;
    if (args.timeout) body.timeout_seconds = Number(args.timeout);
    const block = oneOf('block', args.block, ['input', 'all']);
    if (block) body.block = block;
    printLive(ctx, await ctx.client.post(`/v1/browsers/${args.id}/handoff`, body), !!args.cdp);
  }),
});
const handoffStatus = defineCommand({
  meta: { name: 'status', description: 'The active handoff, or the last one to end.' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => {
    const b = await ctx.client.get(`/v1/browsers/${args.id}`);
    const r = { handoff: b.handoff ?? null };
    if (ctx.output !== 'table') return render(r, ctx.output);
    const h = r.handoff;
    process.stdout.write(h ? `${h.id}  ${h.status}  block=${h.block}  until ${h.ended_at ?? h.expires_at}\n` : 'no handoff\n');
  }),
});
const handoffComplete = defineCommand({
  meta: { name: 'complete', description: 'End the active handoff and let the agent go.' },
  args: {
    ...GLOBAL_ARGS,
    id: ID,
    failed: { type: 'boolean', description: 'The person could not do it (result failed)' },
    note: { type: 'string', description: 'What happened (at most 500 characters)' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { result: args.failed ? 'failed' : 'done' };
    if (args.note) body.note = args.note;
    const r = await ctx.client.post(`/v1/browsers/${args.id}/handoff/complete`, body);
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` ${r.handoff.id} ${r.handoff.status}`);
  }),
});
const handoff = defineCommand({
  meta: { name: 'handoff', description: 'Hand the browser to a person (2FA, a CAPTCHA) and back.' },
  subCommands: { start: handoffStart, status: handoffStatus, complete: handoffComplete },
});

// ── saved profiles: a browser's cookies + localStorage (Playwright storageState) ──

const PROFILE_COLS: Column[] = [
  { key: 'id' },
  { key: 'name' },
  { key: 'cookies', get: (r) => r.cookie_count },
  { key: 'origins', get: (r) => (r.origins?.length ?? 0) },
  { key: 'saved_at', get: (r) => r.saved_at ?? '-' },
  { key: 'sealed', get: (r) => (r.exportable === false ? 'yes' : '-') },
];

const PROFILE_ID = { type: 'positional', required: true, description: 'Profile id (bpf_…)' } as const;

/** What a save or upload stored: counts and origins, never a cookie value. */
function printStored(ctx: { output: string }, p: any): void {
  if (ctx.output !== 'table') return render(p, ctx.output);
  const origins = (p.origins ?? []).map(termSafe);
  process.stdout.write(`${p.id}: ${p.cookie_count} cookies, ${origins.length} origins${origins.length ? ' (' + origins.join(', ') + ')' : ''}\n`);
}

const profileCreate = defineCommand({
  meta: { name: 'create', description: 'Create an empty saved profile.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Profile name' },
    sealed: { type: 'boolean', description: 'Never downloadable: it loads into browsers and takes saves, and `download` is refused for every key. Permanent' },
    metadata: METADATA,
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { name: args.name };
    if (args.sealed) body.exportable = false;
    const metadata = metadataPairs(args.metadata);
    if (metadata) body.metadata = metadata;
    render(await ctx.client.post('/v1/browsers/profiles', body), ctx.output);
  }),
});
const profileSeal = defineCommand({
  meta: { name: 'seal', description: 'Seal a saved profile: it keeps loading and saving, and is never downloaded again, by any key. Permanent.' },
  args: { ...GLOBAL_ARGS, id: PROFILE_ID },
  run: handler(async (ctx, args) => {
    const p = await ctx.client.patch(`/v1/browsers/profiles/${resourceIdSegment(args.id, 'profile id')}`, { exportable: false });
    if (ctx.output !== 'table') return render(p, ctx.output);
    note(ctx, paint.green('✓') + ` sealed ${args.id}`);
  }),
});
const profileList = defineCommand({
  meta: { name: 'list', description: 'List saved profiles.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Page size' }, offset: { type: 'string', description: 'Rows to skip' }, metadata: METADATA_FILTER },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers/profiles', { limit: args.limit, offset: args.offset, ...metadataQuery(args.metadata) });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, PROFILE_COLS);
    morePages(ctx, r, args.offset);
  }),
});
const profileGet = defineCommand({
  meta: { name: 'get', description: 'Show one saved profile.' },
  args: { ...GLOBAL_ARGS, id: PROFILE_ID },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/browsers/profiles/${args.id}`), ctx.output)),
});
const profileRm = defineCommand({
  meta: { name: 'rm', description: 'Delete a saved profile permanently.' },
  args: { ...GLOBAL_ARGS, id: PROFILE_ID },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/browsers/profiles/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});
const profileUpload = defineCommand({
  meta: { name: 'upload', description: 'Replace a profile with a Playwright storageState JSON file.' },
  args: { ...GLOBAL_ARGS, id: PROFILE_ID, file: { type: 'positional', required: true, description: 'storageState JSON file' } },
  run: handler(async (ctx, args) => {
    const file = String(args.file);
    let state: unknown;
    try { state = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new CliError(`cannot read ${file}: ${(e as Error).message}`); }
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new CliError(`${file} is not a storageState object ({cookies, origins})`);
    printStored(ctx, await ctx.client.put(`/v1/browsers/profiles/${args.id}/state`, state));
  }),
});
const profileDownload = defineCommand({
  meta: { name: 'download', description: 'Write a profile\'s storageState JSON (a credential: live session cookies) to a file (mode 0600), or stdout.' },
  args: { ...GLOBAL_ARGS, id: PROFILE_ID, file: { type: 'positional', required: false, description: 'Output file (default: stdout)' } },
  run: handler(async (ctx, args) => {
    const text = JSON.stringify(await ctx.client.get(`/v1/browsers/profiles/${args.id}/state`), null, 2) + '\n';
    if (!args.file) return void process.stdout.write(text);
    const fd = openSync(String(args.file), 'w', 0o600);
    try { fchmodSync(fd, 0o600); writeSync(fd, text); } finally { closeSync(fd); }
    note(ctx, paint.green('✓') + ` wrote ${args.file} (mode 0600)`);
  }),
});
const profile = defineCommand({
  meta: { name: 'profile', description: 'Manage saved profiles (cookies + localStorage a browser starts with).' },
  subCommands: { create: profileCreate, list: profileList, ls: profileList, get: profileGet, seal: profileSeal, rm: profileRm, delete: profileRm, upload: profileUpload, download: profileDownload },
});
const saveProfile = defineCommand({
  meta: { name: 'save-profile', description: 'Save a browser\'s cookies + localStorage into a profile.' },
  args: { ...GLOBAL_ARGS, id: ID, 'profile-id': PROFILE_ID },
  run: handler(async (ctx, args) => {
    const profileId = resourceIdSegment(args['profile-id'], 'profile id');
    printStored(ctx, await ctx.client.post(`/v1/browsers/${args.id}/save-profile`, { profile_id: profileId }));
  }),
});

// ── signing keys: the organization's own Web Bot Auth keys (Ed25519) ──

const KEY_COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name ?? '-' },
  { key: 'status', get: (r) => (r.status === 'active' ? paint.green(r.status) : String(r.status)) },
  { key: 'source' },
  { key: 'signature_agent' },
];
const KEY_ID = { type: 'positional', required: true, description: 'Signing key id (its JWK thumbprint)' } as const;
const KEY_FILE = { type: 'string', description: 'Upload this Ed25519 private key: a PKCS#8 PEM or JWK file, or - for stdin. Never printed.' } as const;

/** The private key from a file (or stdin), as the API takes it: a JWK object or PEM text. Never echoed. */
function readPrivateKey(path: string): unknown {
  let text: string;
  try { text = readFileSync(path === '-' ? 0 : path, 'utf8').trim(); } catch (e) { throw new CliError(`cannot read the private key file: ${(e as Error).message}`); }
  if (text.startsWith('{')) {
    try { return JSON.parse(text); } catch { throw new CliError('the private key file starts with { but is not JSON'); }
  }
  return text;
}

const keyCreate = defineCommand({
  meta: { name: 'create', description: 'Create a signing key: generated by Platinum, or uploaded with --private-key-file.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', description: 'Key name' },
    'signature-agent': { type: 'string', description: 'Your own directory URL (default: one Platinum hosts for your organization)' },
    'private-key-file': KEY_FILE,
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.name) body.name = args.name;
    if (args['signature-agent']) body.signature_agent = args['signature-agent'];
    if (args['private-key-file']) body.private_key = readPrivateKey(args['private-key-file']);
    render(await ctx.client.post('/v1/browsers/signing-keys', body), ctx.output);
  }),
});
const keyList = defineCommand({
  meta: { name: 'list', description: 'List signing keys.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Page size' }, offset: { type: 'string', description: 'Rows to skip' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers/signing-keys', { limit: args.limit, offset: args.offset });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, KEY_COLS);
  }),
});
const keyGet = defineCommand({
  meta: { name: 'get', description: 'Show one signing key (its public key, never the private one).' },
  args: { ...GLOBAL_ARGS, id: KEY_ID },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/browsers/signing-keys/${resourceIdSegment(args.id, 'signing key id')}`), ctx.output)),
});
const keyRotate = defineCommand({
  meta: { name: 'rotate', description: 'Add a new key beside this one; this one keeps signing until the overlap ends.' },
  args: {
    ...GLOBAL_ARGS, id: KEY_ID,
    overlap: { type: 'string', description: 'Seconds the old key keeps signing (default 86400)' },
    'private-key-file': KEY_FILE,
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.overlap !== undefined) body.overlap_seconds = Number(args.overlap);
    if (args['private-key-file']) body.private_key = readPrivateKey(args['private-key-file']);
    render(await ctx.client.post(`/v1/browsers/signing-keys/${resourceIdSegment(args.id, 'signing key id')}/rotate`, body), ctx.output);
  }),
});
const keyRm = defineCommand({
  meta: { name: 'rm', description: 'Delete a signing key. Browsers using it move to the newest key of its line, or stop signing.' },
  args: { ...GLOBAL_ARGS, id: KEY_ID },
  run: handler(async (ctx, args) => {
    const id = resourceIdSegment(args.id, 'signing key id');
    await ctx.client.del(`/v1/browsers/signing-keys/${id}`);
    note(ctx, paint.green('✓') + ` deleted ${id}`);
  }),
});
const signingKey = defineCommand({
  meta: { name: 'signing-key', description: 'Manage your organization\'s Web Bot Auth signing keys.' },
  subCommands: { create: keyCreate, list: keyList, ls: keyList, get: keyGet, rotate: keyRotate, rm: keyRm, delete: keyRm },
});

export const browserCommand = defineCommand({
  meta: { name: 'browser', description: 'Manage browsers (headless Chromium driven over CDP).' },
  subCommands: { list, ls: list, create, get, pause, resume, 'cdp-url': cdpUrl, 'save-profile': saveProfile, profile, 'signing-key': signingKey, rm, delete: rm },
});

// Live links and the handoff (defined above, beside cdp-url).
Object.assign(browserCommand.subCommands as Record<string, unknown>, { 'live-url': liveUrl, 'revoke-live-url': revokeLiveUrl, handoff });
