// App tools: long-running services behind a stable URL (/v1/apps). Each
// create, edit, deploy or rollback queues a release the API builds, boots,
// health-checks and switches the URL to.
//
// Groups: read = app_list, app_get, app_status, app_logs, app_domains_list;
// write = app_env, app_rollback, app_lifecycle; manage = app_deploy (creates
// and bills), app_delete and the domain changes. The `apps` toolset is opt-in
// (toolsets.ts DEFAULT_TOOLSETS). None register under --confine-sandbox: an
// app is outside the confined sandbox.
//
// WHAT NEVER COMES BACK
// - Environment values: a tool names the keys it set or holds, never a value.
// - The push webhook's secret.
// - Credentials in a git URL: refused on input (a private repository goes
//   through a saved connection), and taken out of any stored URL shown.
// - Free text from the API: a release's error message or an error answer can
//   quote what the app or a build printed. Tools describe an error by its code
//   (APP_ERROR_TEXT) and pass on only its code, status, step and ids.
// Logs are the exception: they are the build's and the app's own output. URL
// credentials (user:password@, ?token=, #access_token=) are taken out here as a
// best effort, word by word and before the text is cut; taking out the secrets
// an app stores is the API's part.
//
// Env edits send only the keys they change, with env_mode 'merge': two edits
// at once cannot remove each other's new variables.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';
import { z } from 'zod';
import {
  type Platinum, type AppInfo, type AppDetail, type AppDeploymentRef, type AppEnvEdit, type AppUpdateOptions,
  type AppCreateOptions, type AppEnvView, type AppCustomDomain, AppDeploymentNotLiveError, PlatinumError,
  PlatinumConnectionError, PlatinumTimeoutError, ValidationError,
} from '@platinum-dev/sdk';
import { MAX_TEXT_BYTES } from './output.js';

type Permission = 'read' | 'exec' | 'write' | 'manage' | 'solve';
type TextContent = { type: 'text'; text: string };
type ToolResult = { content: TextContent[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const text = (t: string): TextContent => ({ type: 'text', text: t });

// ── errors: by code, never by the API's free text ───────────────────────────

/** What each error code the Apps API, its release steps and the SDK answer with means. */
export const APP_ERROR_TEXT: Readonly<Record<string, string>> = {
  build_failed: 'the build failed: read its build log with app_logs and the deployment_id',
  boot_failed: 'the release was built but its VM did not boot',
  health_failed: 'the app did not answer its health path in time: check port and health_path, then its build log',
  quota: 'a quota was reached',
  cancelled: 'the release was cancelled',
  internal: 'the platform failed the release: deploy again',
  release_not_live: 'the release did not go live',
  not_found: 'not found: the app, release or item was deleted, or the id is wrong (app_list)',
  bad_request: 'the request was refused: check the arguments',
  bad_source: 'the source cannot be built: check the image, repository, branch or build context',
  floating_tag_rejected: 'the image must be pinned: a tag other than latest, or a digest',
  no_source: 'the app has nothing to deploy yet: pass source',
  no_release: 'the app has no live release yet: deploy it first',
  not_running: "the app's VM is not running",
  app_stopped: 'the app is stopped: start it with app_lifecycle',
  already_live: 'that release is the one running',
  no_rollback_target: 'there is no earlier release that can be restored',
  not_cancellable: 'the release can no longer be cancelled',
  slug_taken: 'that slug is in use: pick another',
  org_app_quota_exceeded: "the organization's app quota is reached: delete an app first",
  region_unsupported: 'apps cannot run in that region yet: leave region out',
  env_key_not_stored: 'a variable named to keep has no stored value',
  insufficient_scope: 'the key or sign-in lacks the apps scope this needs',
  forbidden: 'the key or sign-in may not do this',
  unauthorized: 'the API key is missing, invalid or revoked',
  invalid_volume_mount: 'a volume mount is not valid: an app mount takes volume, read_only and subdir',
  volume_not_found: 'a volume named in volumes does not exist',
  volume_not_shared: 'apps mount shared volumes only',
  volume_out_of_scope: 'a volume named in volumes is outside what this key may use',
  domain_taken: 'that hostname is verified for another app',
  domain_exists: 'that hostname is already added to this app',
  domain_limit_exceeded: 'the app has the most custom domains it may have',
  domain_limit: 'the app has the most custom domains it may have',
  repo_not_found: 'the repository does not exist or cannot be read: for a private one pass a connection_id',
  ref_not_found: 'that branch or tag is not in the repository',
  git_unreachable: 'the git server could not be reached',
  bad_token: 'GitHub refused the token',
  github_error: 'GitHub could not be asked',
  guest_unreachable: "the app's VM did not answer",
  insufficient_credits: 'the organization has no credits left: add credits',
  usage_limit_exceeded: "the organization's usage limit is reached",
  user_usage_limit_exceeded: 'your personal spend cap for this period is reached',
  organization_suspended: 'the organization is suspended',
  organization_deleted: 'the organization has been deleted',
  payload_too_large: 'the request is too large',
  rate_limited: 'rate limited: wait before the next call',
  invalid_resource_id: 'an id is not valid',
};

const STATUS_TEXT: Readonly<Record<number, string>> = {
  400: 'the request was refused: check the arguments',
  401: 'the API key is missing, invalid or revoked',
  402: 'the organization cannot spend more now: add credits or raise its limit',
  403: 'the key or sign-in may not do this',
  404: 'not found: the app, release or item was deleted, or the id is wrong (app_list)',
  409: 'the app is in the wrong state for this: check it with app_status',
  413: 'the request is too large',
  429: 'rate limited or a quota was reached: wait, or free capacity',
};

/** A refusal this module wrote itself: its message is static, safe to show. */
class AppToolError extends Error {}
const refuse = (message: string) => new AppToolError(message);

const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** A release that ended without going live, said by its status. */
function notLiveText(status: string): string {
  if (status === 'failed') return 'it failed';
  if (status === 'cancelled') return 'it was cancelled';
  if (status === 'superseded') return 'a newer release replaced it first';
  return `it was still ${status} when the wait ended: follow it with app_status`;
}

/** The id of an app whose waited create failed: the error's body is the app as created. A deploy's body names only the release. */
function createdAppId(e: AppDeploymentNotLiveError): string | undefined {
  const b = e.body as { id?: unknown; slug?: unknown } | null;
  return b && typeof b.slug === 'string' && typeof b.id === 'string' && ID_RE.test(b.id) && b.id !== e.deployment?.id ? b.id : undefined;
}

/**
 * An error as tool text and structured metadata. Only the code, HTTP status,
 * release status and ids pass on: never the API's message, which can quote a
 * build's or an app's output.
 */
export function appError(e: unknown, appId?: string): { text: string; meta: Record<string, unknown> } {
  const meta: Record<string, unknown> = appId ? { app_id: appId } : {};
  if (e instanceof AppToolError) return { text: e.message, meta: { ...meta, code: 'bad_request' } };
  if (e instanceof AppDeploymentNotLiveError) {
    const id = appId ?? createdAppId(e);
    const m = id ? { app_id: id } : {};
    const d = e.deployment;
    if (!d) return { text: 'The change was accepted, but the answer named no release that went live. Check app_status.', meta: { ...m, code: 'release_not_live' } };
    const hint = id ? `Read its build log with app_logs { app_id: "${id}", deployment_id: "${d.id}" }.` : 'Find the app with app_list, then read its build log with app_logs.';
    return {
      text: `Release ${d.seq} (${d.id}) did not go live: ${notLiveText(String(d.status))}. ${hint}`,
      meta: { ...m, code: 'release_not_live', status: d.status, seq: d.seq, deployment_id: d.id },
    };
  }
  // The SDK's own refusals before any request (a bad id, map or field): by code, not by message.
  if (e instanceof ValidationError && e.status === 0) {
    const code = e.code === 'invalid_resource_id' ? e.code : 'bad_request';
    return { text: `Invalid request: ${code === 'invalid_resource_id' ? APP_ERROR_TEXT[code] : 'an argument is not valid; check it against the tool\'s schema'}. Nothing was sent.`, meta: { ...meta, code } };
  }
  if (e instanceof PlatinumTimeoutError) {
    return { text: 'The call timed out: the change may still be under way. Check app_status before repeating it.', meta: { ...meta, code: 'timeout' } };
  }
  if (e instanceof PlatinumConnectionError) {
    return { text: 'The Platinum API could not be reached (or answered with a redirect, which app calls never follow). Nothing may have changed: check app_status.', meta: { ...meta, code: 'connection_failed' } };
  }
  if (e instanceof PlatinumError) {
    const code = e.code && CODE_RE.test(e.code) ? e.code : undefined;
    const said = (code && APP_ERROR_TEXT[code]) || STATUS_TEXT[e.status]
      || (e.status >= 500 ? 'the platform failed: the change may or may not have happened, check app_status before repeating it' : 'the call was refused');
    return { text: `Error (${e.status}${code ? ` ${code}` : ''}): ${said}.`, meta: { ...meta, status: e.status, ...(code ? { code } : {}) } };
  }
  return { text: 'The call failed unexpectedly.', meta: { ...meta, code: 'internal' } };
}
const errResult = (e: unknown, appId?: string): ToolResult => {
  const { text: t, meta } = appError(e, appId);
  return { ...answer([`Error: ${t}`], { error: meta }), isError: true };
};

// ── credentials in URLs ─────────────────────────────────────────────────────

/** Whether a query or fragment parameter's name says it carries a credential. */
const isCredentialParam = (name: string): boolean =>
  /token|secret|passw|passphrase|pwd|auth(?!or)|credential|signature|(api|access)[_-]?key|bearer|session|^(pat|jwt|sig|key)$|[_-](key|sig|pat)$/i.test(name);

/** Why a git URL cannot be accepted, or null: credentials go in a saved connection, never in the URL. */
export function repoUrlProblem(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'repo must be an http(s) git URL'; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'repo must be an http(s) git URL';
  if (u.username || u.password) return 'repo must not carry credentials (user:password@): save them as a git connection and pass connection_id';
  // A git address has no use for a fragment, and one is where sign-in flows put tokens.
  if (raw.includes('#')) return 'repo must not carry a fragment (#...): name a branch with ref, and save a credential as a git connection';
  if ([...u.searchParams.keys()].some(isCredentialParam)) return 'repo must not carry a credential in its query: save it as a git connection and pass connection_id';
  if (scrubLogText(raw) !== raw) return 'repo must not carry a credential, nor a URL that does: save it as a git connection and pass connection_id';
  return null;
}

/** A stored git URL as it may be shown: no userinfo, fragment or credential parameter, nor a nested URL's. */
export function scrubRepoUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) if (isCredentialParam(k)) u.searchParams.delete(k);
    return scrubLogText(u.toString());
  } catch {
    // Not a URL: keep nothing after the first ? or #, nor anything before an @.
    return raw.replace(/[?#].*$/s, '').replace(/^.*@/s, '');
  }
}

// ── credentials in logs ─────────────────────────────────────────────────────
//
// A second layer behind the API's own redaction, and a blunt one: it works on
// whole words (runs without whitespace), so no page can end inside a
// credential, and where a word is ambiguous it takes out too much.

const REDACTED = '[redacted]';

/** `word` with %XX, \/ and \u00XX read as the characters they stand for, a few layers deep. */
function unescaped(word: string): string {
  for (let i = 0; i < 4; i++) {
    const next = word.replace(/\\\/|(?:%|\\u00)([0-7][0-9a-f])/gi, (_, hex?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : '/'));
    if (next === word) break;
    word = next;
  }
  return word;
}

/** The credentials a word shows as it stands: `scheme://user:password@`, `https://token@`, `?token=value`. */
function scrubPlain(word: string, last: boolean): string {
  let out = '', at = 0;
  const lastAt = word.lastIndexOf('@');
  for (let i = word.indexOf('://'); i >= 0; i = word.indexOf('://', i + 3)) {
    const start = i + 3;
    if (start < at) continue;
    const stop = word.slice(start).search(/[/?#]/);
    const authority = word.slice(start, stop < 0 ? undefined : start + stop);
    // After host: comes a port; anything else is a password, which may itself hold / ? # or a quote: up to the last @.
    const colon = authority.indexOf(':', authority.startsWith('[') ? authority.indexOf(']') + 1 : 0);
    const password = colon >= 0 && !/^\d*$/.test(authority.slice(colon + 1));
    let end = -1;
    if (password) end = lastAt >= start ? lastAt : last && !/^\d+\W*$/.test(authority.slice(colon + 1)) ? word.length : -1;
    else if (/https?$/i.test(word.slice(Math.max(at, i - 5), i)) && authority.includes('@')) end = start + authority.lastIndexOf('@');
    if (end < 0) continue;
    out += word.slice(at, start) + REDACTED;
    at = end;
  }
  word = out + word.slice(at);
  out = ''; at = 0;
  // A name only: its value may hold the next URL. A credential's value runs to the next &.
  const param = /[?&#;]([^?&#;=]+)=/g;
  for (let m = param.exec(word); m; m = param.exec(word)) {
    if (!isCredentialParam(m[1]!)) continue;
    const from = m.index + m[0].length, amp = word.indexOf('&', from);
    out += word.slice(at, from) + REDACTED;
    at = param.lastIndex = amp < 0 ? word.length : amp;
  }
  return out + word.slice(at);
}

/** One word of a log without its credentials; one that hides a credential behind escapes goes whole. `last`: the log ends in it. */
function scrubWord(word: string, last: boolean): string {
  const shown = scrubPlain(word, last);
  const read = unescaped(shown);
  return read !== shown && scrubPlain(read, last) !== read ? REDACTED : shown;
}

/** Log text without the credentials of any URL in it. */
export const scrubLogText = (t: string): string => t.replace(/\S+/g, (w, i: number) => scrubWord(w, i + w.length === t.length));

/**
 * One page of a build log: as many words, scrubbed, as fit in `room` bytes of
 * JSON. `used` is how many characters of `raw` it covers, for the cursor. The
 * next page starts with no memory of this one, so a page never ends inside a
 * word with a credential, nor in the last word of a log still growing
 * (`open`), however long it is: that word waits until it is whole.
 */
export function logPart(raw: string, open: boolean, room: number): { text: string; used: number; truncated: boolean } {
  let end = raw.length;
  if (open) while (end > 0 && /\S/.test(raw[end - 1]!)) end--;
  let page = '', used = 0, left = room;
  for (const [word] of raw.slice(0, end).matchAll(/\s+|\S+/g)) {
    const shown = scrubWord(word, !open && used + word.length === raw.length);
    const bytes = jsonBytes(shown);
    if (bytes <= left) { page += shown; used += word.length; left -= bytes; continue; }
    if (shown === word) {
      const part = fitStart(word, left);
      page += part; used += part.length;
    } else if (!page) {
      // Too long for a page of its own, and not safe to split.
      page = `[a ${word.length}-character word with a credential is not shown]`; used = word.length;
    }
    break;
  }
  return { text: page, used, truncated: used < end };
}

// ── custom domain hostnames (the API's normalizeCustomDomain, minus its own-domain check) ──

const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const SPECIAL = ['localhost', 'local', 'internal', 'invalid', 'test', 'example', 'home.arpa'];

/** The hostname as the API stores it (lowercase, no trailing dot, IDN as punycode), or why it cannot be one. */
export function normalizeHostname(raw: string): { hostname: string } | { error: string } {
  let h = raw.trim().toLowerCase();
  if (!h) return { error: 'hostname is required' };
  if (/\s/.test(h)) return { error: 'hostname cannot contain spaces' };
  if (h.includes('://')) return { error: 'give the hostname only, without http:// or https://' };
  if (/[/?#@\\]/.test(h)) return { error: 'give the hostname only, without a path, query or credentials' };
  if (h.includes('*')) return { error: 'wildcard domains are not supported; add each hostname' };
  if (h.startsWith('[') || isIP(h)) return { error: 'an IP address cannot be a custom domain; use a hostname' };
  if (h.includes(':')) return { error: 'give the hostname without a port' };
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (/[^\x00-\x7f]/.test(h)) h = domainToASCII(h) || h;
  if (h.includes('_')) return { error: 'a hostname cannot contain underscores' };
  if (h.length > 253) return { error: 'hostname is longer than 253 characters' };
  const labels = h.split('.');
  if (labels.length < 2) return { error: 'use a fully qualified domain such as app.example.com' };
  if (labels.some((l) => l.length < 1 || l.length > 63 || !LABEL.test(l))) return { error: 'hostname has a label that is not valid in DNS' };
  if (/^\d+$/.test(labels[labels.length - 1]!)) return { error: 'the top-level domain cannot be numeric' };
  if (SPECIAL.some((d) => h === d || h.endsWith(`.${d}`))) return { error: `${h} is not a public domain` };
  return { hostname: h };
}

// ── output budget ───────────────────────────────────────────────────────────
//
// Each channel of an answer (the content list and the structured content) is
// at most MAX_TEXT_BYTES bytes as it is sent: UTF-8 JSON, with its escapes,
// notices and metadata. `budgeted` is the one place that holds it to that.

const utf8 = (v: string): number => Buffer.byteLength(v, 'utf8');
/** Bytes `t` takes inside a JSON string. */
const jsonBytes = (t: string): number => utf8(JSON.stringify(t)) - 2;

/** The largest n up to `max` that `fits`, which holds for 0 and stops holding somewhere. */
function largest(max: number, fits: (n: number) => boolean): number {
  let lo = 0, hi = max;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(mid)) lo = mid; else hi = mid - 1; }
  return lo;
}
const splitsPair = (t: string, i: number) => /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(t.slice(i - 1, i + 1));
/** The longest start of `t` that takes at most `room` bytes in JSON (a character takes at least one). */
function fitStart(t: string, room: number): string {
  const n = largest(Math.min(t.length, Math.max(0, room)), (k) => jsonBytes(t.slice(0, k)) <= room);
  return t.slice(0, splitsPair(t, n) ? n - 1 : n);
}
/** The longest end of `t` that takes at most `room` bytes in JSON. */
function fitEnd(t: string, room: number): string {
  const from = t.length - largest(Math.min(t.length, Math.max(0, room)), (k) => jsonBytes(t.slice(t.length - k)) <= room);
  return t.slice(splitsPair(t, from) ? from + 1 : from);
}

/**
 * The answer `build` makes with the most room its body can have. `room` starts
 * at the whole budget and gives back what the rest of the answer took, then
 * twice that and so on: a body cut at a word may not shrink by the first step.
 */
function budgeted(build: (room: number) => ToolResult): ToolResult {
  let room = MAX_TEXT_BYTES;
  for (let step = 1; room > 0; step *= 2) {
    const r = build(room);
    const over = Math.max(utf8(JSON.stringify(r.content)), utf8(JSON.stringify(r.structuredContent ?? {}))) - MAX_TEXT_BYTES;
    if (over <= 0) return r;
    room -= over * step;
  }
  return { content: [text('Error: the call was done, but its answer is too large to show. Check app_status.')], structuredContent: { error: { code: 'answer_too_large' } }, isError: true };
}

/** Lines as one text that takes at most `room` bytes in JSON, the cut signposted. */
function fitText(lines: string[], room: number): string {
  const all = lines.join('\n');
  if (jsonBytes(all) <= room) return all;
  const shown = fitStart(all, room - 100);
  return `${shown}\n[… output cut at ${utf8(shown)} of ${utf8(all)} bytes]`;
}

/**
 * `value` in at most `room` bytes of JSON: the largest of the `trim` fields
 * (lists, or maps by key) is halved until it fits, and `truncated` says
 * whether anything was left out.
 */
export function fitStructured<T extends Record<string, unknown>>(value: T, trim: Array<keyof T & string>, room = MAX_TEXT_BYTES): T & { truncated: boolean } {
  const out: Record<string, unknown> = { ...value, truncated: false };
  const size = (v: unknown) => utf8(JSON.stringify(v) ?? '');
  const count = (v: unknown) => (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0);
  while (size(out) > room) {
    const field = trim.filter((f) => count(out[f]) > 0).sort((a, b) => size(out[b]) - size(out[a]))[0];
    if (!field) break;
    const v = out[field], keep = Math.floor(count(v) / 2);
    out[field] = Array.isArray(v) ? v.slice(0, keep) : Object.fromEntries(Object.entries(v as object).slice(0, keep));
    out.truncated = true;
  }
  return out as T & { truncated: boolean };
}
/** A tool's answer: lines of text and structured output. With `trim`, those fields may be cut, and `truncated` is added. */
function answer<T extends Record<string, unknown>>(lines: string[] | ((shown: T & { truncated: boolean }) => string[]), value: T, trim: Array<keyof T & string> = []): ToolResult {
  return budgeted((room) => {
    const fit = fitStructured(value, trim, room);
    return { content: [text(fitText(typeof lines === 'function' ? lines(fit) : lines, room))], structuredContent: trim.length ? fit : value };
  });
}

// ── shapes ──────────────────────────────────────────────────────────────────

const ID_RE = /^[A-Za-z0-9_-]+$/;
const appIdSchema = z.string().min(1).max(128).regex(ID_RE, 'invalid app id').describe('App id (app_…), from app_list.');
const deploymentIdSchema = z.string().min(1).max(128).regex(ID_RE, 'invalid deployment id').describe('Release id (dpl_…).');
const domainIdSchema = z.string().min(1).max(128).regex(ID_RE, 'invalid domain id').describe('Custom domain id, from app_domains_list.');
/** Names that reach an object's prototype instead of naming a variable. */
const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];
const envKey = z.string().min(1).max(256).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'letters, digits and _ only, not starting with a digit')
  .refine((k) => !RESERVED_KEYS.includes(k), 'this name is reserved');
const envValue = z.union([
  z.string().max(64 * 1024),
  z.object({ value: z.string().max(64 * 1024), secret: z.boolean().optional() }),
]).describe('A plain value, or { value, secret: true } to store it encrypted (it is never shown again).');
/**
 * `schema`, reporting only the first thing wrong. The refusal of a list or map
 * otherwise repeats itself for every entry, before any budget here applies.
 */
const firstIssue = <T extends z.ZodType>(schema: T) => z.preprocess((v, ctx) => {
  // z.record drops a `__proto__` key without a word, and the rest would be applied.
  if (v && typeof v === 'object' && Object.hasOwn(v, '__proto__')) ctx.addIssue({ code: 'custom', message: '__proto__: this name is reserved' });
  const issue = schema.safeParse(v).error?.issues[0];
  if (issue) {
    const inner = issue.code === 'invalid_key' ? issue.issues[0] ?? issue : issue;
    ctx.addIssue({ code: 'custom', message: `${issue.path.length ? `${String(issue.path[0]).slice(0, 100)}: ` : ''}${inner.message}` });
  }
  return v;
}, schema);
const envSet = firstIssue(z.record(envKey, envValue).refine((o) => Object.keys(o).length <= 200, 'at most 200 variables'));
const repoSchema = z.string().min(1).max(512).superRefine((v, ctx) => {
  const problem = repoUrlProblem(v);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});
const sourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image'), image: z.string().min(1).max(512).describe('A pinned image: a tag other than latest, or a digest.') }),
  z.object({
    kind: z.literal('git'),
    repo: repoSchema.describe('An http(s) git URL, without credentials: a private repository needs connection_id.'),
    ref: z.string().min(1).max(200).optional().describe('Branch, tag or commit (default: the default branch).'),
    subdir: z.string().max(200).optional().describe('Build from this folder of the repository.'),
    dockerfile: z.string().min(1).max(256).optional(),
    connection_id: z.string().min(1).max(64).optional().describe('A saved git connection, for a private repository.'),
  }),
  z.object({ kind: z.literal('source'), context_s3_key: z.string().min(1).max(1024), dockerfile: z.string().min(1).max(256).optional() }),
]);
const volumesSchema = firstIssue(z.record(
  z.string().min(2).max(255).regex(/^\//, 'an absolute guest path'),
  z.union([z.string().min(1).max(128), z.object({ volume: z.string().min(1).max(128), read_only: z.boolean().optional(), subdir: z.string().max(1024).optional() })]),
).refine((o) => Object.keys(o).length <= 16, 'at most 16 mounts')).describe('Guest path → volume name or id, or { volume, read_only?, subdir? }.');
const sleepSchema = z.number().int().min(0).max(1440).nullable().optional()
  .describe('Minutes without traffic before the app sleeps (1-1440); 0 or null: it never sleeps.');

const refOut = z.object({ id: z.string(), seq: z.number(), status: z.string() }).nullable();
const appOut = {
  app_id: z.string(), slug: z.string(), name: z.string().nullable(), state: z.string(), health: z.string(), url: z.string(),
};
const domainOut = z.object({
  domain_id: z.string(), hostname: z.string(), status: z.string(), verified_at: z.string().nullable(),
  dns: z.object({
    txt: z.object({ host: z.string(), value: z.string() }), cname: z.object({ host: z.string(), target: z.string() }),
    is_apex: z.boolean(), apex_note: z.string().nullable(),
  }).nullable(),
});

type EnvKeys = Record<string, 'secret' | 'plain'>;

/** Key → 'secret' | 'plain': what an app holds, never a value. */
export function envKeys(env: Record<string, AppEnvView> | undefined): EnvKeys {
  return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, v?.secret ? 'secret' : 'plain'] as const));
}
/** Names on one line, at most `max` bytes of them, the rest counted. */
function namesLine(names: string[], max = 10_000): string {
  let used = 0, n = 0;
  while (n < names.length && (used += utf8(names[n]!) + 2) <= max) n++;
  const shown = names.slice(0, n).join(', ');
  return n < names.length ? `${shown}${n ? ', ' : ''}… (${names.length - n} more not shown)` : shown || 'none';
}
const keysLine = (e: EnvKeys) => namesLine(Object.entries(e).map(([k, t]) => `${k}${t === 'secret' ? ' (secret)' : ''}`));

/** The env edit for env_mode 'merge': only the keys named, `null` for each removed. */
export function envDelta(set: Record<string, AppEnvEdit> = {}, unset: string[] = []): Record<string, AppEnvEdit> {
  const edit: Record<string, AppEnvEdit> = Object.create(null);
  for (const [k, v] of Object.entries(set)) edit[k] = v;
  for (const k of unset) edit[k] = null;
  return edit;
}

function sourceLine(s: AppInfo['source'] | undefined): string {
  if (!s) return 'no source';
  if (s.kind === 'image') return s.image ? `image ${s.image}` : 'no source yet';
  if (s.kind === 'git') return `git ${scrubRepoUrl(s.repo)}${s.ref ? `@${s.ref}` : ''}${s.subdir ? ` (${s.subdir})` : ''}`;
  return 'uploaded build context';
}

/** A custom domain's own fields and, until it is verified, the DNS records to add. */
function domainView(d: AppCustomDomain) {
  const dns = d.status === 'pending' && d.dns_instructions ? {
    txt: { host: d.dns_instructions.txt.host, value: d.dns_instructions.txt.value },
    cname: { host: d.dns_instructions.cname.host, target: d.dns_instructions.cname.target },
    is_apex: d.dns_instructions.is_apex === true, apex_note: d.dns_instructions.apex_note ?? null,
  } : null;
  return { domain_id: d.id, hostname: d.hostname, status: String(d.status), verified_at: d.verified_at ?? null, dns };
}
function domainLines(v: ReturnType<typeof domainView>): string[] {
  const lines = [`${v.hostname} (${v.domain_id}): ${v.status}${v.verified_at ? `, verified ${v.verified_at}` : ''}`];
  if (v.dns) {
    lines.push(`add TXT ${v.dns.txt.host} = ${v.dns.txt.value}`, `add CNAME ${v.dns.cname.host} -> ${v.dns.cname.target}`);
    if (v.dns.apex_note) lines.push(v.dns.apex_note);
  }
  return lines;
}

const appSummary = (a: AppInfo) => ({
  app_id: a.id, slug: a.slug, name: a.name ?? null, state: String(a.state ?? 'unknown'), health: String(a.health ?? 'unknown'), url: a.url ?? '',
});

/** A release reference: id, number and status, never its error text. */
const refOf = (d: AppDeploymentRef | undefined | null) => (d ? { id: d.id, seq: d.seq, status: String(d.status) } : null);
const refLine = (d: ReturnType<typeof refOf>) => (d ? `release ${d.seq} (${d.id}): ${d.status}` : 'no release queued');

/** A waited release that is not live: the SDK throws for it, and this catches any answer that still carries one. */
function waitedNotLive(d: AppDeploymentRef | undefined | null, waited: boolean): AppDeploymentNotLiveError | null {
  return waited && d && d.status !== 'live' ? new AppDeploymentNotLiveError(d, null) : null;
}

/** The app's settings as tool text: env as key names only, no webhook secret, no URL credential. */
function appLines(a: AppDetail, rt: EnvKeys, bt: EnvKeys): string[] {
  const lines = [
    `${a.id}  ${a.slug}${a.name ? ` (${a.name})` : ''}  state=${a.state} health=${a.health}`,
    `url: ${a.url || '(no apps domain)'}`,
    `source: ${sourceLine(a.source)}  port=${a.port} health_path=${a.healthPath}`,
    `size: cpu=${a.cpu ?? 'default'} ram_mb=${a.ramMb ?? 'default'} disk_gb=${a.diskGb ?? 'default'}${a.region ? ` region=${a.region}` : ''}`,
  ];
  if (a.sleep_after_minutes !== undefined) lines.push(`sleep_after_minutes: ${a.sleep_after_minutes || 'never'}`);
  if (a.volumes) lines.push(`volumes: ${Object.entries(a.volumes).map(([p, v]) => `${p}=${typeof v === 'string' ? v : v.volume}${typeof v !== 'string' && v.read_only ? ' (ro)' : ''}`).join(', ') || 'none'}`);
  lines.push(`runtime_env: ${keysLine(rt)}`);
  if (Object.keys(bt).length) lines.push(`build_env: ${keysLine(bt)}`);
  lines.push(`auto_deploy: ${a.auto_deploy}${a.auto_deploy_paused_by ? ` (paused by ${a.auto_deploy_paused_by})` : ''}`);
  if (a.git_webhook) lines.push(`push webhook: ${a.git_webhook.path} (its secret is shown in the dashboard)`);
  return lines;
}

/** Recent releases: a failure by its code and step, never its message. */
const recentDeployments = (a: AppDetail, n: number) => (a.deployments ?? []).slice(0, n).map((d) => {
  const code = d.error?.code && CODE_RE.test(d.error.code) ? d.error.code : d.status === 'failed' ? 'internal' : null;
  return {
    id: d.id, seq: d.seq, status: String(d.status), trigger: d.trigger ?? null, created_at: d.createdAt ?? null,
    error_code: code, error_step: d.error?.step ?? null,
  };
});
const deploymentLine = (d: ReturnType<typeof recentDeployments>[number]) =>
  `${d.seq}  ${d.id}  ${d.status}${d.trigger ? `  ${d.trigger}` : ''}${d.error_code ? `  ${d.error_code}${d.error_step ? ` at ${d.error_step}` : ''}: ${APP_ERROR_TEXT[d.error_code] ?? 'failed'}` : ''}`;

export function registerAppTools(server: McpServer, client: Platinum, opts: { can: (p: Permission) => boolean }): void {
  const { can } = opts;

  // ═══ read ═══
  if (can('read')) server.registerTool('app_list', {
    title: 'List apps',
    description: "List the organization's apps: id, slug, state, health and URL.",
    inputSchema: {},
    outputSchema: { apps: z.array(z.object(appOut)), truncated: z.boolean() },
    annotations: { readOnlyHint: true },
  }, async () => {
    try {
      return answer((shown) => [
        ...(shown.apps.length ? shown.apps.map((a) => `${a.app_id}  ${a.slug}  ${a.state}/${a.health}  ${a.url}`) : ['(no apps)']),
        ...(shown.truncated ? [`[… only the first ${shown.apps.length} apps shown]`] : []),
      ], { apps: (await client.apps.list()).slice(0, 200).map(appSummary) }, ['apps']);
    } catch (e) { return errResult(e); }
  });

  if (can('read')) server.registerTool('app_get', {
    title: 'Get app',
    description: "An app's settings: source, port, size, environment KEY NAMES (values are never shown), volumes and its latest releases.",
    inputSchema: { app_id: appIdSchema },
    annotations: { readOnlyHint: true },
  }, async ({ app_id }) => {
    try {
      const got = await client.apps.get(app_id);
      const a = { ...got, healthPath: scrubLogText(got.healthPath ?? '') };
      const deployments = recentDeployments(a, 10);
      const rt = envKeys(a.runtime_env), bt = envKeys(a.build_env);
      const lines = [...appLines(a, rt, bt), '--- releases ---', ...(deployments.length ? deployments.map(deploymentLine) : ['(none)'])];
      return answer(lines, {
        ...appSummary(a), source: sourceLine(a.source), port: a.port, health_path: a.healthPath, runtime_env: rt, build_env: bt, deployments,
      }, ['runtime_env', 'build_env', 'deployments']);
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('read')) server.registerTool('app_status', {
    title: 'App status',
    description: "An app's state and health, its recent releases and its CPU and memory over the last hour.",
    inputSchema: { app_id: appIdSchema },
    annotations: { readOnlyHint: true },
  }, async ({ app_id }) => {
    try {
      const [a, m] = await Promise.all([client.apps.get(app_id), client.apps.metrics(app_id, { range: '1h' }).catch(() => null)]);
      const deployments = recentDeployments(a, 5);
      const pts = (m?.points ?? []).filter((p) => p.cpu_pct !== null || p.mem_mb !== null);
      const last = pts[pts.length - 1];
      const peak = (k: 'cpu_pct' | 'mem_mb') => pts.reduce<number | null>((x, p) => (p[k] === null ? x : Math.max(x ?? 0, p[k]!)), null);
      const metrics = m ? {
        cpu_pct: last?.cpu_pct ?? null, mem_mb: last?.mem_mb ?? null, peak_cpu_pct: peak('cpu_pct'), peak_mem_mb: peak('mem_mb'),
        mem_limit_mb: m.mem_limit_mb, points: pts.length,
      } : null;
      const lines = [
        `${a.id}  ${a.slug}  state=${a.state} health=${a.health}  ${a.url}`,
        metrics ? `last hour: cpu ${metrics.cpu_pct ?? '-'}% (peak ${metrics.peak_cpu_pct ?? '-'}%), mem ${metrics.mem_mb ?? '-'} MB (peak ${metrics.peak_mem_mb ?? '-'} of ${metrics.mem_limit_mb ?? '-'} MB)` : 'metrics: unavailable',
        '--- recent releases ---',
        ...(deployments.length ? deployments.map(deploymentLine) : ['(none)']),
      ];
      return answer(lines, { ...appSummary(a), deployments, metrics }, ['deployments']);
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('read')) server.registerTool('app_logs', {
    title: 'App logs',
    description:
      "Without deployment_id: the tail of the running app's own output (lines, default 200). With deployment_id: that "
      + "release's build log from cursor; pass next_cursor back for more, done=true once the release ended. "
      + 'While it is being written, a line shows up to its last finished word. '
      + `Output is capped at ~${Math.round(MAX_TEXT_BYTES / 1000)} KB. Logs are what the build and the app printed and may `
      + 'contain sensitive output: taking credentials out of URLs here is best effort, and stored secrets are the '
      + "API's to take out.",
    inputSchema: {
      app_id: appIdSchema,
      deployment_id: deploymentIdSchema.optional(),
      lines: z.number().int().min(1).max(2000).optional().describe('Runtime log lines (default 200).'),
      cursor: z.number().int().min(0).optional().describe('Build log position: only a next_cursor this tool returned, never one of your own (default 0, the start).'),
    },
    annotations: { readOnlyHint: true },
  }, async ({ app_id, deployment_id, lines, cursor }) => {
    try {
      if (deployment_id) {
        const from = cursor ?? 0;
        const page = await client.apps.deploymentLogs(app_id, deployment_id, { cursor: from });
        const raw = page.text ?? '';
        return budgeted((room) => {
          const part = logPart(raw, !page.done, room);
          // The cursor counts characters of the API's own text, not of what is shown.
          const whole = part.used === raw.length;
          const next = whole ? page.cursor : from + part.used;
          const done = page.done && whole;
          const more = part.truncated ? `\n[… cut here to fit; call again with cursor=${next}]` : '';
          return {
            content: [text(`${part.text || '(no new build log)'}${more}\n[next_cursor=${next} done=${done}]`)],
            structuredContent: { app_id, deployment_id, text: part.text, next_cursor: next, done, truncated: part.truncated },
          };
        });
      }
      // Scrubbed whole, then cut: a credential across the cut would otherwise lose the start that marks it.
      const all = scrubLogText((await client.apps.logs(app_id, { lines })).logs ?? '');
      return budgeted((room) => {
        const body = fitEnd(all, room), truncated = body.length < all.length;
        const cut = truncated ? `[… first ${utf8(all) - utf8(body)} of ${utf8(all)} bytes cut; the tail follows]\n` : '';
        return { content: [text(`${cut}${body || '(no output)'}`)], structuredContent: { app_id, text: body, truncated } };
      });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('read')) server.registerTool('app_domains_list', {
    title: 'List app domains',
    description: 'The custom hostnames of an app, whether each is verified, and the DNS records a pending one needs.',
    inputSchema: { app_id: appIdSchema },
    outputSchema: { app_id: z.string(), domains: z.array(domainOut), truncated: z.boolean() },
    annotations: { readOnlyHint: true },
  }, async ({ app_id }) => {
    try {
      const rows = (await client.apps.domains.list(app_id)).slice(0, 100).map(domainView);
      return answer((shown) => [
        ...(rows.length ? shown.domains.flatMap(domainLines) : ['(no custom domains)']),
        ...(shown.truncated ? [`[… only the first ${shown.domains.length} domains shown]`] : []),
      ], { app_id, domains: rows }, ['domains']);
    } catch (e) { return errResult(e, app_id); }
  });

  // ═══ write ═══
  if (can('write')) server.registerTool('app_env', {
    title: 'Set app environment',
    description:
      "Set or remove an app's runtime (default) or build environment variables; only the keys named change. "
      + 'A change queues a release with the new environment. Mark a value secret to store it encrypted: no tool '
      + 'or API answer ever shows a value again, only its key.',
    inputSchema: {
      app_id: appIdSchema,
      target: z.enum(['runtime', 'build']).default('runtime').describe('runtime_env (the running app) or build_env (the build).'),
      set: envSet.optional(),
      unset: firstIssue(z.array(envKey).max(200)).optional().describe('Keys to remove.'),
      wait: z.boolean().default(false).describe('Answer once the release has gone live; one that did not is an error. Up to 20 minutes.'),
    },
    outputSchema: {
      app_id: z.string(), target: z.string(), set: z.array(z.string()), unset: z.array(z.string()),
      keys: z.record(z.string(), z.enum(['secret', 'plain'])), deployment: refOut, truncated: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, async ({ app_id, target, set, unset, wait }) => {
    try {
      const setKeys = Object.keys(set ?? {});
      const unsetKeys = [...new Set(unset ?? [])];
      if (!setKeys.length && !unsetKeys.length) throw refuse('nothing to change: name at least one key in set or unset');
      const both = unsetKeys.filter((k) => set && Object.hasOwn(set, k));
      if (both.length) throw refuse(`a key cannot be both set and unset: ${namesLine(both)}`);
      const field = target === 'build' ? 'build_env' : 'runtime_env';
      const patch: AppUpdateOptions = { env_mode: 'merge', [field]: envDelta(set, unsetKeys) };
      const r = await client.apps.update(app_id, patch, { waitForLive: wait });
      const notLive = waitedNotLive(r.deployment, wait);
      if (notLive) throw notLive;
      const deployment = refOf(r.deployment);
      const keys = envKeys(r[field]);
      const lines = [
        `${field} of ${app_id}: ${deployment ? refLine(deployment) : 'no release queued (nothing changed, or the app is stopped)'}`,
        `set: ${namesLine(setKeys)}`,
        `removed: ${namesLine(unsetKeys)}`,
        `keys now: ${keysLine(keys)}`,
      ];
      return answer(lines, { app_id, target, set: setKeys, unset: unsetKeys, keys, deployment }, ['keys', 'set', 'unset']);
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('write')) server.registerTool('app_rollback', {
    title: 'Roll back app',
    description:
      'Restore an earlier release: the one before the live one by default, or to_release / to_deployment_id. '
      + 'Deploy-on-push is then paused until an app_deploy with only app_id, or with a changed source.',
    inputSchema: {
      app_id: appIdSchema,
      to_release: z.number().int().min(1).optional().describe('The release number to restore.'),
      to_deployment_id: deploymentIdSchema.optional(),
      wait: z.boolean().default(false).describe('Answer once the release has gone live; one that did not is an error.'),
    },
    outputSchema: { app_id: z.string(), restoring: z.number().nullable(), deployment: refOut },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, async ({ app_id, to_release, to_deployment_id, wait }) => {
    try {
      const r = await client.apps.rollback(app_id, { to_release, to_deployment_id }, { waitForLive: wait });
      const notLive = waitedNotLive(r.deployment, wait);
      if (notLive) throw notLive;
      const deployment = refOf(r.deployment);
      const restoring = typeof (r.rolled_back_to ?? r.rolling_back_to) === 'number' ? (r.rolled_back_to ?? r.rolling_back_to)! : null;
      return answer([`rolling ${app_id} back to release ${restoring ?? '?'}: ${refLine(deployment)}`], { app_id, restoring, deployment });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('write')) server.registerTool('app_lifecycle', {
    title: 'Stop, start or restart app',
    description: 'stop: the app stops serving until a start or a deploy. start: boots the live release again. restart: a cold restart of the live release.',
    inputSchema: { app_id: appIdSchema, action: z.enum(['stop', 'start', 'restart']) },
    outputSchema: { app_id: z.string(), action: z.string(), state: z.string(), deployment: refOut },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, async ({ app_id, action }) => {
    try {
      const r = await client.apps[action](app_id);
      const deployment = refOf(r.deployment);
      return answer([`${action} ${app_id}: state ${r.state}${deployment ? `; ${refLine(deployment)}` : ''}`],
        { app_id, action, state: String(r.state ?? 'unknown'), deployment });
    } catch (e) { return errResult(e, app_id); }
  });

  // ═══ manage ═══
  if (can('manage')) server.registerTool('app_deploy', {
    title: 'Create or deploy app',
    description:
      'Without app_id: CREATE an app (slug and port required) and deploy its source; it bills while it runs. '
      + "With app_id: apply the given settings and deploy; with none, deploy the app's source again. A deploy "
      + 'starts a stopped app. The deploy-on-push pause a rollback sets ends with a changed source, or a deploy with '
      + 'only app_id; it stays when changed variables or settings are what is deployed, and the answer says so. env and build_env set only the '
      + 'variables named; values are never shown back. A git repo URL must not carry credentials: use connection_id. '
      + 'wait=true answers once the release is live (one that did not go live is an error; up to 20 minutes); '
      + 'otherwise follow it with app_status / app_logs.',
    inputSchema: {
      app_id: appIdSchema.optional(),
      slug: z.string().min(1).max(63).regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, 'lowercase letters, digits and hyphens').optional()
        .describe('New app only: its URL is <slug>.<apps domain>.'),
      name: z.string().max(128).optional(),
      source: sourceSchema.optional(),
      port: z.number().int().min(1).max(65535).optional().describe('The port the app serves HTTP on (required for a new app).'),
      health_path: z.string().min(1).max(512).optional(),
      env: envSet.optional().describe('Runtime variables to set.'),
      build_env: envSet.optional().describe('Build variables to set.'),
      cpu: z.number().int().min(1).max(16).optional(),
      ram_mb: z.number().int().min(128).max(32768).optional(),
      disk_gb: z.number().int().min(1).max(100).optional(),
      region: z.string().min(1).max(64).optional().describe('New app only.'),
      sleep_after_minutes: sleepSchema,
      volumes: volumesSchema.optional(),
      wait: z.boolean().default(false),
    },
    outputSchema: { ...appOut, created: z.boolean(), deployment: refOut, env_keys: z.array(z.string()), truncated: z.boolean(), note: z.string().optional() },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a) => {
    try {
      const wait = { waitForLive: a.wait };
      if (!a.app_id) {
        if (!a.slug || a.port === undefined) throw refuse('a new app needs slug and port (or pass app_id to deploy an existing one)');
        const spec: AppCreateOptions = { slug: a.slug, port: a.port };
        for (const k of ['name', 'source', 'health_path', 'build_env', 'cpu', 'ram_mb', 'disk_gb', 'region', 'sleep_after_minutes', 'volumes'] as const) {
          if (a[k] !== undefined) (spec as unknown as Record<string, unknown>)[k] = a[k];
        }
        if (a.env) spec.runtime_env = a.env;
        const r = await client.apps.create(spec, wait);
        const notLive = waitedNotLive(r.deployment, a.wait);
        if (notLive) throw notLive;
        const deployment = refOf(r.deployment);
        return answer([`created ${r.id} (${r.slug}) at ${r.url || '(no apps domain)'}`, a.source ? refLine(deployment) : 'no source given: nothing deployed yet'],
          { ...appSummary(r), created: true, deployment, env_keys: Object.keys(r.runtime_env ?? {}) }, ['env_keys']);
      }
      const app_id = a.app_id;
      if (a.slug !== undefined || a.region !== undefined) throw refuse('slug and region are set when an app is created; leave them out with app_id');
      const patch: AppUpdateOptions = {};
      for (const k of ['name', 'source', 'port', 'health_path', 'cpu', 'ram_mb', 'disk_gb', 'sleep_after_minutes', 'volumes'] as const) {
        if (a[k] !== undefined) (patch as Record<string, unknown>)[k] = a[k];
      }
      if (a.env || a.build_env) {
        patch.env_mode = 'merge';
        if (a.env) patch.runtime_env = envDelta(a.env);
        if (a.build_env) patch.build_env = envDelta(a.build_env);
      }
      let deployment: ReturnType<typeof refOf> = null;
      let app: AppInfo | null = null;
      if (Object.keys(patch).length) {
        const r = await client.apps.update(app_id, patch, wait);
        const notLive = waitedNotLive(r.deployment, a.wait);
        if (notLive) throw notLive;
        app = r;
        deployment = refOf(r.deployment);
      }
      if (!deployment) {
        // Nothing changed what runs (or nothing was given): deploy the app's source again.
        const q = await client.apps.deploy(app_id, undefined, wait);
        const notLive = waitedNotLive(q.deployment, a.wait);
        if (notLive) throw notLive;
        deployment = refOf(q.deployment);
        // The release is queued: a failed read of the app after it must not read as a failed deploy.
        app = await client.apps.get(app_id).catch(() => null);
      }
      if (!app) {
        const note = 'the release was accepted; the app summary could not be read just now (app_status shows it)';
        return answer([`deploying ${app_id}: ${refLine(deployment)}`, `[${note}]`],
          { app_id, slug: '', name: null, state: 'unknown', health: 'unknown', url: '', created: false, deployment, env_keys: [] as string[], note }, ['env_keys']);
      }
      const note = app.auto_deploy_paused_by
        ? 'deploy-on-push is still paused since a rollback; app_deploy with only app_id ends the pause and deploys again' : undefined;
      return answer([`deploying ${app_id} (${app.slug}) at ${app.url || '(no apps domain)'}: ${refLine(deployment)}`, ...(note ? [`[${note}]`] : [])],
        { ...appSummary(app), created: false, deployment, env_keys: Object.keys(app.runtime_env ?? {}), ...(note ? { note } : {}) }, ['env_keys']);
    } catch (e) { return errResult(e, a.app_id); }
  });

  if (can('manage')) server.registerTool('app_delete', {
    title: 'Delete app',
    description: 'DELETE an app: its URL stops serving and its releases and VM are removed. Its slug stays reserved to this organization for a while.',
    inputSchema: { app_id: appIdSchema },
    outputSchema: { app_id: z.string(), deleted: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ app_id }) => {
    try {
      const r = await client.apps.delete(app_id);
      return answer([`deleted app ${app_id}`], { app_id, deleted: r.state === 'deleted' });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_domain_add', {
    title: 'Add app domain',
    description: 'Add a hostname you own to an app. Add the DNS records the answer names, then call app_domain_verify.',
    inputSchema: {
      app_id: appIdSchema,
      hostname: z.string().min(1).max(300).describe('A hostname such as app.example.com (an IDN or a trailing dot is fine).'),
    },
    outputSchema: { app_id: z.string(), domain: domainOut },
    annotations: { destructiveHint: false, idempotentHint: false },
  }, async ({ app_id, hostname }) => {
    try {
      const n = normalizeHostname(hostname);
      if ('error' in n) throw refuse(n.error);
      const v = domainView(await client.apps.domains.add(app_id, n.hostname));
      return answer([`added to ${app_id}:`, ...domainLines(v), 'then call app_domain_verify'], { app_id, domain: v });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_domain_verify', {
    title: 'Verify app domain',
    description: "Check a custom hostname's DNS now; once verified it serves the app.",
    inputSchema: { app_id: appIdSchema, domain_id: domainIdSchema },
    outputSchema: { app_id: z.string(), domain: domainOut },
    annotations: { destructiveHint: false, idempotentHint: true },
  }, async ({ app_id, domain_id }) => {
    try {
      const v = domainView(await client.apps.domains.verify(app_id, domain_id));
      return answer(domainLines(v), { app_id, domain: v });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_domain_remove', {
    title: 'Remove app domain',
    description: 'Remove a custom hostname from an app; it stops serving the app.',
    inputSchema: { app_id: appIdSchema, domain_id: domainIdSchema },
    outputSchema: { app_id: z.string(), domain_id: z.string(), deleted: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ app_id, domain_id }) => {
    try {
      const r = await client.apps.domains.remove(app_id, domain_id);
      return answer([`removed domain ${domain_id} from ${app_id}`], { app_id, domain_id, deleted: r.deleted === true });
    } catch (e) { return errResult(e, app_id); }
  });
}
