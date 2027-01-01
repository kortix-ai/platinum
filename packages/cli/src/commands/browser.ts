import { defineCommand } from 'citty';
import { readFileSync, openSync, fchmodSync, writeSync, closeSync } from 'node:fs';
import { GLOBAL_ARGS, confirm, handler, note, resourceIdSegment } from '../util';
import { CliError, type Ctx } from '../context';
import { render, paint, termSafe, type Column } from '../output';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name ?? '-' },
  { key: 'status', get: (r) => (r.status === 'running' ? paint.green(r.status) : r.status === 'failed' ? paint.red(r.status) : String(r.status)) },
  { key: 'region', get: (r) => r.region ?? '-' },
];

const ID = { type: 'positional', required: true, description: 'Browser id (brw_…)' } as const;
const METADATA = { type: 'string', repeatable: true, description: 'A tag key=value. Repeatable' } as const;
const METADATA_FILTER = { type: 'string', repeatable: true, description: 'Only rows tagged key=value. Repeatable (all must match)' } as const;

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

/** `--viewport 1280x720`: the API checks the bounds and words them. */
export function viewportArg(v: unknown): { width: number; height: number } {
  const m = /^(\d{1,5})x(\d{1,5})$/i.exec(String(v).trim());
  if (!m) throw new CliError(`--viewport ${String(v)}: expected WIDTHxHEIGHT, e.g. 1280x720`);
  return { width: Number(m[1]), height: Number(m[2]) };
}

/** A flag that is a whole number, in decimal digits: Number() also reads "", 1e2 and 0x10. */
export function wholeNumber(flag: string, v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (v === undefined) return undefined;
  const n = /^\d+$/.test(String(v)) ? Number(v) : NaN;
  if (!(n >= min && n <= max)) throw new CliError(`--${flag} must be a whole number${max < Number.MAX_SAFE_INTEGER ? ` from ${min} to ${max}` : ''}`, 'digits only');
  return n;
}
/** Before a command that asks: without a terminal to ask on, only --yes goes on. */
export function canAsk(ctx: Ctx, yes: unknown): void {
  if (!yes && (ctx.noInput || !process.stdin.isTTY)) throw new CliError('this asks first; pass --yes to confirm without a terminal', 'nothing changed');
}
export async function sure(yes: unknown, question: string): Promise<void> {
  if (!yes && !(await confirm(question))) throw new CliError('cancelled; nothing changed');
}
/** `--limit` and `--offset`, checked here: the API changes one it does not take, and does not say so. Empty is not given: a script pages with
 *  `--offset "$next"`, and that is empty on the first page. */
export const pageQuery = (args: { limit?: unknown; offset?: unknown }) => ({ limit: wholeNumber('limit', args.limit || undefined, 1, 200), offset: wholeNumber('offset', args.offset || undefined) });

/** Print the CDP URL alone on stdout in table mode so it pipes; it is a credential. */
function printCdp(ctx: { output: string }, r: any): void {
  if (ctx.output !== 'table') return render(r, ctx.output);
  process.stdout.write(String(r.cdp_url) + '\n');
}

/** A table is one page: say on stderr when there are more rows, and the flag that shows them.
 *  JSON output carries `total` and `has_more` itself. */
export function morePages(ctx: Ctx, r: any, offset: string | undefined): void {
  if (ctx.output !== 'table' || !r?.has_more || !Array.isArray(r.rows)) return;
  const next = (Number.parseInt(offset ?? '0', 10) || 0) + r.rows.length;
  note(ctx, `showing ${r.rows.length} of ${r.total}; next page: --offset ${next}`);
}

const list = defineCommand({
  meta: { name: 'list', description: 'List browsers.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', empty: true, description: 'Page size' }, offset: { type: 'string', empty: true, description: 'Rows to skip' }, metadata: METADATA_FILTER },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers', { limit: args.limit || undefined, offset: args.offset || undefined, ...metadataQuery(args.metadata) });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, COLS);
    morePages(ctx, r, args.offset);
  }),
});
/** `--captcha auto|manual|off` and its caps, as the create's `captcha` object. */
export function captchaArg(args: { captcha?: unknown; 'captcha-max-solves'?: unknown; 'captcha-max-spend'?: unknown }): Record<string, unknown> {
  const solve = String(args.captcha);
  if (solve !== 'auto' && solve !== 'manual' && solve !== 'off') throw new CliError('--captcha must be auto, manual or off');
  const out: Record<string, unknown> = { solve };
  if (args['captcha-max-solves'] !== undefined) {
    const n = /^\d+$/.test(String(args['captcha-max-solves'])) ? Number(args['captcha-max-solves']) : 0;
    if (!Number.isSafeInteger(n) || n < 1) throw new CliError('--captcha-max-solves must be a positive whole number');
    out.max_solves = n;
  }
  if (args['captcha-max-spend'] !== undefined) {
    const n = /^\d*\.?\d+$/.test(String(args['captcha-max-spend'])) ? Number(args['captcha-max-spend']) : 0;
    if (!(n > 0 && Number.isFinite(n))) throw new CliError('--captcha-max-spend must be a positive number of USD');
    out.max_spend_usd = n;
  }
  return out;
}
/** A flag that names several things: comma-separated, repeated, or both. An empty place in the list is a slip: something is missing there. */
export function listArg(flag: string, v: unknown): string[] {
  const items = [v].flat().flatMap((s) => String(s).split(',')).map((s) => s.trim());
  if (items.includes('')) throw new CliError(`--${flag} has an empty place in its list`, 'nothing was sent');
  return items;
}
/** Its line is read strictly (browserStrict.ts): a mistyped flag would start a browser without what it asks for. */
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
    persist: { type: 'boolean', description: 'With --browser-profile: save into the profile at every pause, delete, idle timeout and max-duration stop; it holds the profile until deleted' },
    'max-duration': { type: 'string', description: 'Pause it once it has run this many minutes in one go (1-10080)' },
    'on-expire': { type: 'string', description: 'At --max-duration: pause (default) or delete' },
    headful: { type: 'boolean', description: 'A real Chromium window on a virtual 1920x1080 display instead of headless' },
    'start-url': { type: 'string', description: 'An http(s) URL the browser opens before it is returned (committed; it may still be loading)' },
    'solve-captchas': { type: 'boolean', description: 'The browser clicks Cloudflare Turnstile and challenge checkboxes itself' },
    captcha: { type: 'string', description: 'Solve CAPTCHAs: auto (recommended, the browser solves what it meets), manual (only on `pt browser captcha solve`) or off. Granted per organization; billed per success' },
    'captcha-max-solves': { type: 'string', description: 'With --captcha: at most this many solves in the browser\'s life' },
    'captcha-max-spend': { type: 'string', description: 'With --captcha: at most this many USD spent on solves in the browser\'s life' },
    record: { type: 'boolean', description: 'Record every running period as an H.264 MP4 (pt browser recording list)' },
    viewport: { type: 'string', description: 'The page viewport of a headless browser, WIDTHxHEIGHT (e.g. 1280x720)' },
    extension: { type: 'string', repeatable: true, description: 'Load an extension (bex_…, see `pt browser extension list`). Comma-separated or repeated, at most 5' },
    credential: { type: 'string', repeatable: true, description: 'Let it sign in with a saved login, by name or id. Comma-separated or repeated. Its CDP is then restricted' },
    metadata: METADATA,
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    for (const flag of ['extension', 'credential'] as const) if (args[flag] !== undefined) body[`${flag}s`] = listArg(flag, args[flag]);
    // By the API's rule for a name, which an id fits too. Its refusal repeats the word, which can be a login typed out.
    if ([body.credentials ?? []].flat().some((c) => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(String(c)))) throw new CliError('--credential takes the name or id of a saved login', 'see `pt browser credential list`; nothing was sent');
    if (args['start-url'] !== undefined) {
      if (!/^https?:\/\//i.test(args['start-url'])) throw new CliError('--start-url must be an http or https URL');
      body.start_url = args['start-url'];
    }
    if (args.record) body.record = true;
    if (args.viewport !== undefined) body.viewport = viewportArg(args.viewport);
    if (args['web-bot-auth-key']) body.web_bot_auth = { key_id: resourceIdSegment(args['web-bot-auth-key'], 'signing key id') };
    else if (args['web-bot-auth']) body.web_bot_auth = true;
    if (args.headful) body.headful = true;
    if (args['solve-captchas']) body.solve_captchas = true;
    if (args.captcha !== undefined) body.captcha = captchaArg(args);
    else for (const cap of ['captcha-max-solves', 'captcha-max-spend']) if (args[cap] !== undefined) throw new CliError(`--${cap} needs --captcha`, 'it caps what --captcha auto or manual may do');
    const metadata = metadataPairs(args.metadata);
    if (metadata) body.metadata = metadata;
    if (args.name) body.name = args.name;
    if (args['browser-profile']) body.profile_id = resourceIdSegment(args['browser-profile'], 'browser profile id');
    if (args.persist) {
      if (!body.profile_id) throw new CliError('--persist needs --browser-profile: the profile the browser saves into');
      body.persist = true;
    }
    if (args['idle-timeout'] !== undefined) body.idle_timeout_minutes = wholeNumber('idle-timeout', args['idle-timeout']);
    if (args['max-duration'] !== undefined) body.max_duration_minutes = wholeNumber('max-duration', args['max-duration']);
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
export const bytes = (n: number) => {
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
    ttl: { type: 'string', empty: true, description: 'Lifetime in seconds (60-86400, default 3600)' },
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

// ── session recordings: each running period of a browser created with --record, as an MP4 ──

const RID = { type: 'positional', required: true, description: 'Recording id (brec_…)' } as const;
const REC_COLS: Column[] = [
  { key: 'id' },
  { key: 'status', get: (r) => (r.status === 'recording' ? paint.green(r.status) : String(r.status)) },
  { key: 'started_at' },
  { key: 'seconds', get: (r) => (Number(r.duration_ms) / 1000).toFixed(1) },
  { key: 'size', get: (r) => bytes(Number(r.size_bytes) || 0) },
  { key: 'end_reason', get: (r) => r.end_reason ?? '-' },
];
const recordingList = defineCommand({
  meta: { name: 'list', description: 'List a browser\'s recordings, newest first.' },
  args: { ...GLOBAL_ARGS, id: ID, limit: { type: 'string', empty: true, description: 'Page size (1-200, default 50)' }, before: { type: 'string', empty: true, description: 'Only recordings that started before this time (a started_at)' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/browsers/${args.id}/recordings`, { limit: args.limit || undefined, before: args.before || undefined });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, REC_COLS);
    if (ctx.output === 'table' && r?.has_more && r.rows?.length) note(ctx, `more: --before ${termSafe(r.rows[r.rows.length - 1].started_at)}`);
  }),
});
const recordingGet = defineCommand({
  meta: { name: 'get', description: 'Show one recording; in table mode its MP4 URL (plays without a credential until it expires) alone on stdout.' },
  args: { ...GLOBAL_ARGS, id: ID, rid: RID },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/browsers/${args.id}/recordings/${resourceIdSegment(args.rid, 'recording id')}`);
    if (ctx.output !== 'table') return render(r, ctx.output);
    if (!r.url) { note(ctx, `${termSafe(r.id)}: nothing of it is stored yet`); return; }
    process.stdout.write(String(r.url) + '\n');
    note(ctx, `${termSafe(r.status)}, ${(Number(r.duration_ms) / 1000).toFixed(1)} s, ${bytes(Number(r.size_bytes) || 0)}; link expires ${termSafe(r.url_expires_at)}`);
  }),
});
const recordingDownload = defineCommand({
  meta: { name: 'download', description: 'Write a recording\'s MP4 to a file (or stdout with --out -).' },
  args: { ...GLOBAL_ARGS, id: ID, rid: RID, out: { type: 'string', description: 'File to write (default <recording id>.mp4; - for stdout)' } },
  run: handler(async (ctx, args) => {
    const rid = resourceIdSegment(args.rid, 'recording id');
    const r = await ctx.client.get(`/v1/browsers/${args.id}/recordings/${rid}`);
    if (!r.url) throw new CliError(`${rid}: nothing of it is stored yet`);
    const res = await fetch(String(r.url), { headers: { 'user-agent': 'platinum-cli' } });
    if (!res.ok) throw new CliError(`download ${rid}: HTTP ${res.status}`);
    const data = new Uint8Array(await res.arrayBuffer());
    const out = args.out ?? `${rid}.mp4`;
    if (out === '-') { process.stdout.write(data); return; }
    const fd = openSync(out, 'w', 0o600);
    try { fchmodSync(fd, 0o600); writeSync(fd, data); } finally { closeSync(fd); }
    note(ctx, paint.green('✓') + ` wrote ${termSafe(out)} (${bytes(data.length)})`);
  }),
});
const recordingRm = defineCommand({
  meta: { name: 'rm', description: 'Delete a recording now (its key, then its stored video).' },
  args: { ...GLOBAL_ARGS, id: ID, rid: RID },
  run: handler(async (ctx, args) => {
    const rid = resourceIdSegment(args.rid, 'recording id');
    await ctx.client.del(`/v1/browsers/${args.id}/recordings/${rid}`);
    note(ctx, paint.green('✓') + ` deleted ${rid}`);
  }),
});
const recording = defineCommand({
  meta: { name: 'recording', description: 'Session recordings of a browser created with --record.' },
  subCommands: { list: recordingList, ls: recordingList, get: recordingGet, download: recordingDownload, rm: recordingRm, delete: recordingRm },
});

// ── live links and the handoff: the browser's screen for someone without its CDP URL ──

const oneOf = (flag: string, v: unknown, allowed: string[]) => {
  if (v === undefined) return undefined;
  if (!allowed.includes(String(v))) throw new CliError(`--${flag} must be ${allowed.join(' or ')}`);
  return String(v);
};
/** In table mode, the page URL alone on stdout (or the CDP URL with --cdp, the display stream's with
 *  --screen), so it pipes; it is a credential. A headless browser has no display stream. */
function printLive(ctx: { output: string }, r: any, cdp: boolean, screen = false): void {
  if (ctx.output !== 'table') return render(r, ctx.output);
  if (screen && !r.screen_url) throw new CliError('this link has no display stream: the browser is headless, display streaming is off for your organization, or it is a drive link (mint a view link for the screen; --cdp for the screencast)');
  process.stdout.write(String(screen ? r.screen_url : cdp ? r.cdp_url : r.url) + '\n');
}
const liveUrl = defineCommand({
  meta: { name: 'live-url', description: 'A link to the browser\'s screen: view (watch) or control (watch and type). Prints the page to embed.' },
  args: {
    ...GLOBAL_ARGS,
    id: ID,
    mode: { type: 'string', description: 'view (default), control, or drive (also opens, closes and moves tabs)' },
    ttl: { type: 'string', empty: true, description: 'Seconds the link opens new connections (60-86400, default 3600)' },
    cdp: { type: 'boolean', description: 'Print the scoped CDP WebSocket URL instead of the page' },
    'allowed-origins': { type: 'string', repeatable: true, description: 'control or drive: comma-separated http(s) origins the browser\'s pages stay on while the link is connected' },
    'allow-subdomains': { type: 'boolean', description: 'With --allowed-origins: also each origin\'s site and every host under it' },
    screen: { type: 'boolean', description: 'Print the display stream\'s URL (RFB in a WebSocket; headful browsers) instead of the page' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    const mode = oneOf('mode', args.mode, ['view', 'control', 'drive']);
    if (mode) body.mode = mode;
    if (args.ttl) body.ttl_seconds = Number(args.ttl);
    const origins = args['allowed-origins'];
    if (origins !== undefined) body.allowed_origins = listArg('allowed-origins', origins);
    if (args['allow-subdomains']) body.allow_subdomains = true;
    printLive(ctx, await ctx.client.post(`/v1/browsers/${args.id}/live-url`, body), !!args.cdp, !!args.screen);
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
  meta: { name: 'start', description: 'Hand the browser to a person: prints their live link; the agent\'s input is refused until it ends.' },
  args: {
    ...GLOBAL_ARGS,
    id: ID,
    instructions: { type: 'string', empty: true, description: 'What the person should do (shown on the page)' },
    timeout: { type: 'string', empty: true, description: 'Seconds until it ends by itself (30-3600, default 600)' },
    block: { type: 'string', description: 'input (default): the agent loses input and navigation; all: every command' },
    mode: { type: 'string', description: 'control (default), or drive (the person can also go to an address, and open and close tabs)' },
    cdp: { type: 'boolean', description: 'Print the scoped CDP WebSocket URL instead of the page' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.instructions) body.instructions = args.instructions;
    if (args.timeout) body.timeout_seconds = Number(args.timeout);
    const block = oneOf('block', args.block, ['input', 'all']);
    if (block) body.block = block;
    const mode = oneOf('mode', args.mode, ['control', 'drive']);
    if (mode) body.mode = mode;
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
    note: { type: 'string', empty: true, description: 'What happened (at most 500 characters)' },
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
  { key: 'format', get: (r) => (r.format === 'full' ? `full v${r.archive?.version ?? '-'}` : 'state') },
];

const PROFILE_ID = { type: 'positional', required: true, description: 'Profile id (bpf_…)' } as const;

/** What a save or upload stored: counts and origins, never a cookie value. */
function printStored(ctx: { output: string }, p: any, why: 'copy' | 'load' = 'copy'): void {
  if (ctx.output !== 'table') return render(p, ctx.output);
  if (p.format === 'full') {
    const a = p.archive ?? {};
    process.stdout.write(`${p.id}: full profile version ${a.version}, ${a.bytes} bytes (${a.files} files, Chromium ${termSafe(String(a.chromium_version))})\n`);
    if (p.chromium_restarted) process.stdout.write(`Chromium was restarted to ${why} the profile: its open tabs closed and CDP clients must reconnect.\n`);
    return;
  }
  const origins = (p.origins ?? []).map(termSafe);
  process.stdout.write(`${p.id}: ${p.cookie_count} cookies, ${origins.length} origins${origins.length ? ' (' + origins.join(', ') + ')' : ''}\n`);
}

const profileCreate = defineCommand({
  meta: { name: 'create', description: 'Create an empty saved profile.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Profile name' },
    sealed: { type: 'boolean', description: 'Never downloadable: it loads into browsers and takes saves, and `download` is refused for every key. Permanent' },
    full: { type: 'boolean', description: 'A full profile: the whole Chromium profile directory (IndexedDB, service workers, saved passwords), not just cookies + localStorage' },
    metadata: METADATA,
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { name: args.name };
    if (args.full) body.format = 'full';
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
  args: { ...GLOBAL_ARGS, limit: { type: 'string', empty: true, description: 'Page size' }, offset: { type: 'string', empty: true, description: 'Rows to skip' }, metadata: METADATA_FILTER },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers/profiles', { limit: args.limit || undefined, offset: args.offset || undefined, ...metadataQuery(args.metadata) });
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
  meta: { name: 'upload', description: 'Replace a profile with a Playwright storageState JSON file, or (--archive) add a version to a full profile from a tar.zst of a Chromium user-data-dir.' },
  args: {
    ...GLOBAL_ARGS, id: PROFILE_ID, file: { type: 'positional', required: true, description: 'storageState JSON file, or the tar.zst with --archive' },
    archive: { type: 'boolean', description: 'The file is a tar.zst of a Chromium user-data-dir: tar -C <dir> -cf - . | zstd' },
  },
  run: handler(async (ctx, args) => {
    const file = String(args.file);
    if (args.archive) {
      let bytes: Uint8Array;
      try { bytes = readFileSync(file); } catch (e) { throw new CliError(`cannot read ${file}: ${(e as Error).message}`); }
      return printStored(ctx, await ctx.client.put(`/v1/browsers/profiles/${resourceIdSegment(args.id, 'profile id')}/archive`, bytes));
    }
    let state: unknown;
    try { state = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new CliError(`cannot read ${file}: ${(e as Error).message}`); }
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new CliError(`${file} is not a storageState object ({cookies, origins})`);
    printStored(ctx, await ctx.client.put(`/v1/browsers/profiles/${args.id}/state`, state));
  }),
});
const profileDownload = defineCommand({
  meta: { name: 'download', description: 'Write a profile\'s storageState JSON, or (--archive) a full profile\'s tar.zst (a credential: live session cookies), to a file (mode 0600), or stdout.' },
  args: {
    ...GLOBAL_ARGS, id: PROFILE_ID, file: { type: 'positional', required: false, description: 'Output file (default, and with -: stdout)' },
    archive: { type: 'boolean', description: 'Download a full profile\'s current version as a tar.zst' },
  },
  run: handler(async (ctx, args) => {
    const pid = resourceIdSegment(args.id, 'profile id');
    const data: Uint8Array = args.archive
      ? await ctx.client.getBuffer(`/v1/browsers/profiles/${pid}/archive`)
      : Buffer.from(JSON.stringify(await ctx.client.get(`/v1/browsers/profiles/${pid}/state`), null, 2) + '\n');
    if (!args.file || args.file === '-') return void process.stdout.write(data);
    const fd = openSync(String(args.file), 'w', 0o600);
    try { fchmodSync(fd, 0o600); writeSync(fd, data); } finally { closeSync(fd); }
    note(ctx, paint.green('✓') + ` wrote ${args.file} (mode 0600)`);
  }),
});
const VERSION_COLS: Column[] = [
  { key: 'version' }, { key: 'bytes' }, { key: 'files' }, { key: 'chromium', get: (r) => r.chromium_version },
  { key: 'source' }, { key: 'saved_at' },
];
const profileVersions = defineCommand({
  meta: { name: 'versions', description: 'List the versions a full profile keeps (the current one marked *).' },
  args: { ...GLOBAL_ARGS, id: PROFILE_ID },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/browsers/profiles/${resourceIdSegment(args.id, 'profile id')}/versions`);
    if (ctx.output !== 'table') return render(r, ctx.output);
    render(r.versions.map((v: any) => ({ ...v, version: v.version === r.current ? `${v.version} *` : String(v.version) })), ctx.output, VERSION_COLS);
  }),
});
const profileRollback = defineCommand({
  meta: { name: 'rollback', description: 'Make a kept version of a full profile the one browsers start from.' },
  args: { ...GLOBAL_ARGS, id: PROFILE_ID, version: { type: 'positional', required: true, description: 'A kept version (see `profile versions`)' } },
  run: handler(async (ctx, args) => {
    const version = Number(args.version);
    if (!Number.isInteger(version) || version < 1) throw new CliError(`version ${args.version}: expected a positive integer`);
    printStored(ctx, await ctx.client.post(`/v1/browsers/profiles/${resourceIdSegment(args.id, 'profile id')}/rollback`, { version }));
  }),
});
const profileRelease = defineCommand({
  meta: { name: 'release', description: 'Take a profile back from the browser that holds it; that browser saves nothing more into it.' },
  args: { ...GLOBAL_ARGS, id: PROFILE_ID },
  run: handler(async (ctx, args) => {
    const id = resourceIdSegment(args.id, 'profile id');
    const r = await ctx.client.del(`/v1/browsers/profiles/${id}/lease`);
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` released ${id}`);
  }),
});
const profile = defineCommand({
  meta: { name: 'profile', description: 'Manage saved profiles (cookies + localStorage, or the whole profile directory, a browser starts with).' },
  subCommands: {
    create: profileCreate, list: profileList, ls: profileList, get: profileGet, seal: profileSeal, rm: profileRm, delete: profileRm,
    upload: profileUpload, download: profileDownload, versions: profileVersions, rollback: profileRollback, release: profileRelease,
  },
});
const saveProfile = defineCommand({
  meta: { name: 'save-profile', description: 'Save a browser\'s cookies + localStorage, or (--full) its whole profile directory, into a profile.' },
  args: {
    ...GLOBAL_ARGS, id: ID, 'profile-id': PROFILE_ID,
    full: { type: 'boolean', description: 'Save the whole profile directory as a new version. Restarts the browser\'s Chromium: open tabs close' },
    'service-worker-cache': { type: 'boolean', description: 'With --full: keep the Cache API storage of service workers' },
    'require-origins': { type: 'string', repeatable: true, description: 'Comma-separated origins (https://example.com) the jar must hold cookies for, or the save is refused and the profile kept' },
    'min-cookies': { type: 'string', description: 'Cookies each --require-origins origin needs (default 1); alone, the whole jar' },
  },
  run: handler(async (ctx, args) => {
    const profileId = resourceIdSegment(args['profile-id'], 'profile id');
    const body: Record<string, unknown> = { profile_id: profileId };
    if (args['require-origins'] !== undefined) body.require_origins = listArg('require-origins', args['require-origins']);
    if (args['min-cookies'] !== undefined) {
      const n = Number(args['min-cookies']);
      if (!Number.isInteger(n) || n < 1) throw new CliError('--min-cookies must be a whole number from 1');
      body.min_cookies = n;
    }
    if (args.full) body.format = 'full';
    if (args['service-worker-cache']) body.service_worker_cache = true;
    printStored(ctx, await ctx.client.post(`/v1/browsers/${args.id}/save-profile`, body));
  }),
});

const loadProfile = defineCommand({
  meta: { name: 'load-profile', description: 'Load a profile into a running browser, replacing its cookies + localStorage, or (a full profile) its whole profile directory.' },
  args: { ...GLOBAL_ARGS, id: ID, 'profile-id': PROFILE_ID },
  run: handler(async (ctx, args) => {
    const profileId = resourceIdSegment(args['profile-id'], 'profile id');
    printStored(ctx, await ctx.client.post(`/v1/browsers/${args.id}/load-profile`, { profile_id: profileId }), 'load');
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
  args: { ...GLOBAL_ARGS, limit: { type: 'string', empty: true, description: 'Page size' }, offset: { type: 'string', empty: true, description: 'Rows to skip' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers/signing-keys', { limit: args.limit || undefined, offset: args.offset || undefined });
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
    if (args.overlap !== undefined) body.overlap_seconds = wholeNumber('overlap', args.overlap);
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
const captchaSolve = defineCommand({
  meta: { name: 'solve', description: 'Solve the CAPTCHAs open in a browser now (billed per success).' },
  args: { ...GLOBAL_ARGS, id: ID, type: { type: 'string', description: 'Only this kind: recaptcha_v2, recaptcha_v3, turnstile, cloudflare_challenge, aws_waf, geetest' }, action: { type: 'string', description: 'reCAPTCHA v3: the action the site asks its token for' } },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.type) body.type = args.type;
    if (args.action) body.action = args.action;
    const r = await ctx.client.post(`/v1/browsers/${resourceIdSegment(args.id, 'browser id')}/captcha/solve`, body);
    render(ctx.output === 'table' ? (r.captchas ?? []).map((c: any) => ({ type: c.type, outcome: c.outcome, code: c.code ?? '', ms: c.ms ?? '' })) : r, ctx.output);
  }),
});
const captchaShow = defineCommand({
  meta: { name: 'show', description: 'What a browser solved, passed and spent on CAPTCHAs.' },
  args: { ...GLOBAL_ARGS, id: ID, limit: { type: 'string', empty: true, description: 'Most solves to list (1-200, default 50)' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/browsers/${resourceIdSegment(args.id, 'browser id')}/captcha`, { limit: args.limit || undefined });
    if (ctx.output !== 'table') return render(r, ctx.output);
    render((r.solves ?? []).map((c: any) => ({ id: c.id, type: c.type, status: c.status, host: c.host ?? '', usd: c.price_usd, created: c.created_at })), ctx.output);
    const t = r.totals ?? {};
    note(ctx, `${r.settings?.solve ?? 'off'}: ${t.solved ?? 0} solved, ${t.passed ?? 0} passed by themselves, ${t.failed ?? 0} failed (free), $${Number(t.spend_usd ?? 0).toFixed(4)} spent${t.exit_moves ? `, exit moved ${t.exit_moves}x` : ''}`);
  }),
});
const captcha = defineCommand({
  meta: { name: 'captcha', description: 'CAPTCHA solving for a browser created with --captcha.' },
  subCommands: { solve: captchaSolve, show: captchaShow },
});
const signingKey = defineCommand({
  meta: { name: 'signing-key', description: 'Manage your organization\'s Web Bot Auth signing keys.' },
  subCommands: { create: keyCreate, list: keyList, ls: keyList, get: keyGet, rotate: keyRotate, rm: keyRm, delete: keyRm },
});

export const browserCommand = defineCommand({
  meta: { name: 'browser', description: 'Manage browsers (headless Chromium driven over CDP).' },
  subCommands: { list, ls: list, create, get, pause, resume, 'cdp-url': cdpUrl, 'save-profile': saveProfile, 'load-profile': loadProfile, captcha, profile, 'signing-key': signingKey, rm, delete: rm },
});

// Live links and the handoff (defined above, beside cdp-url).
Object.assign(browserCommand.subCommands as Record<string, unknown>, { 'live-url': liveUrl, 'revoke-live-url': revokeLiveUrl, handoff, recording });
