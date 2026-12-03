import { defineCommand } from 'citty';
import { readFileSync, openSync, fchmodSync, writeSync, closeSync } from 'node:fs';
import { GLOBAL_ARGS, handler, note, resourceIdSegment } from '../util';
import { CliError } from '../context';
import { render, paint, termSafe, type Column } from '../output';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name ?? '-' },
  { key: 'status', get: (r) => (r.status === 'running' ? paint.green(r.status) : r.status === 'failed' ? paint.red(r.status) : String(r.status)) },
  { key: 'region', get: (r) => r.region ?? '-' },
];

const ID = { type: 'positional', required: true, description: 'Browser id (brw_…)' } as const;

/** Print the CDP URL alone on stdout in table mode so it pipes; it is a credential. */
function printCdp(ctx: { output: string }, r: any): void {
  if (ctx.output !== 'table') return render(r, ctx.output);
  process.stdout.write(String(r.cdp_url) + '\n');
}

const list = defineCommand({
  meta: { name: 'list', description: 'List browsers.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Page size' }, offset: { type: 'string', description: 'Rows to skip' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers', { limit: args.limit, offset: args.offset });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, COLS);
  }),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Create a browser and print its CDP URL (a credential).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', description: 'Browser name' },
    proxy: { type: 'string', description: 'isp: a static ISP IP the profile keeps for months; managed: the rotating residential proxy' },
    country: { type: 'string', description: 'The proxy\'s country (ISO 3166-1 alpha-2, e.g. us); required with --proxy isp' },
    'idle-timeout': { type: 'string', description: 'Minutes idle before auto-pause (0 = never)' },
    region: { type: 'string', description: 'Region' },
    // Not --profile: that is the global flag naming the CLI config profile.
    'browser-profile': { type: 'string', description: 'Start with a saved profile (bpf_…)' },
    headful: { type: 'boolean', description: 'A real Chromium window on a virtual 1920x1080 display instead of headless' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.headful) body.headful = true;
    if (args.name) body.name = args.name;
    if (args['browser-profile']) body.profile_id = resourceIdSegment(args['browser-profile'], 'browser profile id');
    if (args.proxy !== undefined || args.country !== undefined) body.proxy = proxyArg(args.proxy, args.country);
    if (args['idle-timeout'] !== undefined) body.idle_timeout_minutes = Number(args['idle-timeout']);
    if (args.region) body.region = args.region;
    printCdp(ctx, await ctx.client.post('/v1/browsers', body));
  }),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one browser.' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/browsers/${args.id}`), ctx.output)),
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

// ── saved profiles: a browser's cookies + localStorage (Playwright storageState) ──

const PROFILE_COLS: Column[] = [
  { key: 'id' },
  { key: 'name' },
  { key: 'cookies', get: (r) => r.cookie_count },
  { key: 'origins', get: (r) => (r.origins?.length ?? 0) },
  { key: 'saved_at', get: (r) => r.saved_at ?? '-' },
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
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'Profile name' } },
  run: handler(async (ctx, args) => render(await ctx.client.post('/v1/browsers/profiles', { name: args.name }), ctx.output)),
});
const profileList = defineCommand({
  meta: { name: 'list', description: 'List saved profiles.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Page size' }, offset: { type: 'string', description: 'Rows to skip' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers/profiles', { limit: args.limit, offset: args.offset });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, PROFILE_COLS);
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
  subCommands: { create: profileCreate, list: profileList, ls: profileList, get: profileGet, rm: profileRm, delete: profileRm, upload: profileUpload, download: profileDownload },
});
const saveProfile = defineCommand({
  meta: { name: 'save-profile', description: 'Save a browser\'s cookies + localStorage into a profile.' },
  args: { ...GLOBAL_ARGS, id: ID, 'profile-id': PROFILE_ID },
  run: handler(async (ctx, args) => {
    const profileId = resourceIdSegment(args['profile-id'], 'profile id');
    printStored(ctx, await ctx.client.post(`/v1/browsers/${args.id}/save-profile`, { profile_id: profileId }));
  }),
});

export const browserCommand = defineCommand({
  meta: { name: 'browser', description: 'Manage browsers (headless Chromium driven over CDP).' },
  subCommands: { list, ls: list, create, get, pause, resume, 'cdp-url': cdpUrl, 'save-profile': saveProfile, profile, rm, delete: rm },
});

/** --proxy isp|managed with --country: the create's `proxy`. A custom proxy carries a password, so it is API/SDK only. */
export function proxyArg(kind: string | undefined, country: string | undefined): { type: 'isp' | 'managed'; country?: string } {
  const type = (kind ?? 'managed').trim().toLowerCase();
  if (type !== 'isp' && type !== 'managed') throw new CliError(`--proxy must be isp or managed, got ${JSON.stringify(kind)}`);
  const c = country?.trim();
  if (c !== undefined && !/^[A-Za-z]{2}$/.test(c)) throw new CliError(`--country must be an ISO 3166-1 alpha-2 code such as us, got ${JSON.stringify(country)}`);
  if (type === 'isp' && !c) throw new CliError('--proxy isp needs --country (static ISP IPs are bought per country)');
  return { type, ...(c ? { country: c.toUpperCase() } : {}) };
}
