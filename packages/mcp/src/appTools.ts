// App tools: long-running services behind a stable URL (/v1/apps). Each
// create, edit, deploy or rollback queues a release the API builds, boots,
// health-checks and switches the URL to.
//
// Groups: read = app_list, app_get, app_status, app_logs; exec = app_exec;
// write = app_env, app_rollback, app_lifecycle; manage = app_deploy (creates
// and bills) and app_delete. The `apps` toolset is opt-in
// (toolsets.ts DEFAULT_TOOLSETS). None register under --confine-sandbox: an
// app is outside the confined sandbox.
//
// WHAT NEVER COMES BACK
// - Environment values and the access secret: a tool names the keys it set or
//   holds, never a value.
// - The push webhook's secret.
// - Credentials in a git URL: refused on input (a private repository goes
//   through a saved connection), and taken out of any stored URL shown.
// - Free text from the API: a release's error message or an error answer can
//   quote what the app or a build printed. Tools describe an error by its code
//   (APP_ERROR_TEXT) and pass on only its code, status, step and ids.
// Logs and command output are the exception: they are the build's, the app's and
// the command's own output. URL
// credentials (user:password@, ?token=, #access_token=) are taken out here as a
// best effort, word by word and before the text is cut; taking out the secrets
// an app stores is the API's part.
//
// Env edits send only the keys they change, with env_mode 'merge': two edits
// at once cannot remove each other's new variables.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  APP_ACCESS_MODES,
  type Platinum, type AppInfo, type AppDetail, type AppDeploymentRef, type AppEnvEdit, type AppUpdateOptions,
  type AppCreateOptions, type AppEnvView, AppDeploymentNotLiveError, PlatinumError,
  PlatinumConnectionError, PlatinumTimeoutError, ValidationError,
} from '@platinum-dev/sdk';
import { MAX_TEXT_BYTES } from './output.js';

export type Permission = 'read' | 'exec' | 'write' | 'manage' | 'solve';
type TextContent = { type: 'text'; text: string };
type ToolResult = { content: TextContent[]; structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: Record<string, unknown> };

/**
 * Where an error's code, status and ids go in a result. Not in its structured
 * content: a client that listed the tools checks that against the tool's
 * output schema, on an error too, and would drop the whole answer.
 */
export const ERROR_META = 'platinum/error';

const text = (t: string): TextContent => ({ type: 'text', text: t });

// ── errors: by code, never by the API's free text ───────────────────────────

/** What each error code the Apps API, its release steps and the SDK answer with means. */
export const APP_ERROR_TEXT: Readonly<Record<string, string>> = {
  build_failed: 'the build failed: read its build log with app_logs and the deployment_id',
  release_failed: 'its release command failed: read the build log with app_logs and the deployment_id',
  boot_failed: 'the release was built but its VM did not boot',
  health_failed: 'the app did not pass its health check: check port and health_path, or health_cmd, or that its program keeps running, then its build log',
  quota: 'a quota was reached',
  cancelled: 'the release was cancelled',
  internal: 'the platform failed the release: deploy again',
  release_not_live: 'the release did not go live',
  not_found: 'not found: the app, release or item was deleted, or the id is wrong (app_list)',
  bad_request: 'the request was refused: check the arguments',
  bad_source: 'the source cannot be built: check the image and its login, repository, branch or build context',
  no_image_login: 'the app has no image login to remove: nothing was changed',
  floating_tag_rejected: 'the image must be pinned: a tag other than latest, or a digest',
  no_source: 'the app has nothing to deploy yet: pass source',
  no_release: 'the app has no live release yet: deploy it first',
  not_running: "the app's VM is not running",
  app_stopped: 'the app is stopped: start it with app_lifecycle',
  autoscale_on: 'the platform chooses how many VMs this app has: change autoscale, or send autoscale: null with replicas',
  already_live: 'that release is the one running',
  no_rollback_target: 'there is no earlier release that can be restored',
  not_cancellable: 'the release can no longer be cancelled',
  source_changed: 'the app was given another source while this waited: look at it with app_get, then try again',
  source_not_live: 'its saved source is not what it runs, and a project is deployed without new code: deploy this app by itself with app_deploy',
  restore_refused: "that release's VM image can no longer be booted: deploy the app instead",
  access_secret_required: "access_mode 'password' or 'token' needs an access_secret",
  access_secret_unused: "an access_secret goes with access_mode 'password' or 'token'",
  access_secret_invalid: 'a token must be printable ASCII with no space at either end',
  app_has_no_address: "the app has no address (access_mode 'none'): give it another access_mode first",
  previews_need_address: "an app with previews needs an address: turn its previews off first, or give it another access_mode than 'none'",
  slug_taken: 'that slug is in use: pick another',
  org_app_quota_exceeded: "the organization's app quota is reached: delete an app first",
  region_unsupported: 'apps cannot run in that region yet: leave region out',
  env_key_not_stored: 'a variable named to keep has no stored value',
  insufficient_scope: 'the key or sign-in lacks a scope this needs',
  forbidden: 'the key or sign-in may not do this',
  unauthorized: 'the API key is missing, invalid or revoked',
  invalid_volume_mount: 'a volume mount is not valid: an app mount takes volume, read_only and subdir',
  volume_not_found: 'a volume named in volumes does not exist',
  volume_not_shared: 'an app can write only to a shared volume (a Drive): name one, or mount this one with read_only',
  volume_out_of_scope: 'a volume named in volumes is outside what this key may use',
  volumes_changed: "the app's volumes were changed while this waited: look at it with app_get, then try again",
  project_not_found: 'not found: the project was deleted, or its id is wrong (app_projects_list)',
  project_name_taken: 'another project of the organization has that name',
  project_limit_exceeded: 'the organization has the most projects it may have: delete one first',
  project_has_apps: 'the project still has apps: take each out with app_deploy and project_id null, or delete it, first',
  invalid_hostname: 'that is not a hostname an app can have',
  domain_taken: 'that hostname is verified for another app',
  domain_exists: 'that hostname is already added to this app',
  domain_limit_exceeded: 'the app has the most custom domains it may have',
  txt_missing: 'its TXT record is not there yet: set the records app_domains_list shows, give DNS time, then verify again',
  dns_not_pointed: 'the hostname does not point at the app yet: set the records app_domains_list shows, give DNS time, then verify again',
  dns_timeout: 'its DNS did not answer in time: try again shortly',
  claimed: 'another app proved it owns the hostname',
  repo_not_found: 'the repository does not exist or cannot be read: for a private one pass a connection_id',
  ref_not_found: 'that branch or tag is not in the repository',
  git_unreachable: 'the git server could not be reached',
  bad_token: 'GitHub refused the token',
  github_error: 'GitHub could not be asked',
  github_app_unconfigured: 'this platform has no GitHub App to install',
  user_required: 'this needs a signed-in person, not an API key',
  guest_unreachable: "the app's VM did not answer",
  output_too_large: 'the command ran, but printed more than one answer can carry: send its output to a file and read part of it',
  insufficient_credits: 'the organization has no credits left: add credits',
  usage_limit_exceeded: "the organization's usage limit is reached",
  user_usage_limit_exceeded: 'your personal spend cap for this period is reached',
  organization_suspended: 'the organization is suspended',
  organization_deleted: 'the organization has been deleted',
  quota_exceeded: 'a quota is reached',
  several_vms_unsupported: 'this platform cannot run an app on several VMs',
  update_in_progress: 'the platform is being updated: try again in a few minutes',
  unavailable: 'the platform is briefly unavailable: check app_status before trying again',
  overloaded: 'the platform is busy: wait, and check app_status before trying again',
  auth_unavailable: 'the sign-in could not be checked just now: try again shortly',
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
  422: 'what this needs is not there yet',
  429: 'rate limited or a quota was reached: wait, or free capacity',
};

/** What a code means, or undefined. */
export const appErrorText = (code: string): string | undefined => (Object.hasOwn(APP_ERROR_TEXT, code) ? APP_ERROR_TEXT[code] : undefined);

/** Said where a call ended a release, or one failed, after its release command was sent: a migration must not run twice unseen. */
const RAN = 'Its release command may have run: check what it did before a deploy runs it again.';
/** The same as data, on an answer that has it. */
const ranOf = (r: { release_cmd_may_have_run?: true } | null | undefined) => (r?.release_cmd_may_have_run ? { release_cmd_may_have_run: true } : {});
const ranLines = (r: { release_cmd_may_have_run?: true }) => (r.release_cmd_may_have_run ? [`[This ended a release. ${RAN}]`] : []);
const ranOut = z.boolean().optional();
const SOURCE_KEPT = 'the app keeps the code it runs: its saved source is not live. app_deploy with only app_id deploys that';
const sourceOf = (r: { source_not_live?: true }) => (r.source_not_live ? { source_not_live: true } : {});
const sourceLines = (r: { source_not_live?: true }) => (r.source_not_live ? [SOURCE_KEPT] : []);

/** Why an app is not running, where its state says more than the code does. */
const NOT_RUNNING: Readonly<Record<string, string>> = {
  sleeping: 'the app is asleep, and this does not wake it: a request to its URL does, then try again',
  stopped: 'the app is stopped: start it with app_lifecycle',
};

/** A refusal this module wrote itself: its message is static, safe to show. */
export class AppToolError extends Error {}
export const refuse = (message: string) => new AppToolError(message);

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
      text: `Release ${d.seq} (${d.id}) did not go live: ${notLiveText(String(d.status))}. ${hint}${d.release_cmd_may_have_run ? ` ${RAN}` : ''}`,
      meta: { ...m, code: 'release_not_live', status: d.status, seq: d.seq, deployment_id: d.id, ...ranOf(d) },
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
    const vm = code === 'not_running' ? (e.body as { state?: unknown } | null)?.state : undefined;
    const state = typeof vm === 'string' && CODE_RE.test(vm) ? vm : undefined;
    // The API names the scope that is missing, which need not be an apps one.
    const scope = code === 'insufficient_scope' ? (e.body as { required?: unknown } | null)?.required : undefined;
    const required = typeof scope === 'string' && /^[a-z]{1,32}:[a-z]{1,16}$/.test(scope) ? scope : undefined;
    const said = (required && `the key or sign-in lacks the ${required} scope`) || (state && NOT_RUNNING[state]) || (code && APP_ERROR_TEXT[code]) || STATUS_TEXT[e.status]
      || (e.status >= 500 ? 'the platform failed: the change may or may not have happened, check app_status before repeating it' : 'the call was refused');
    return { text: `Error (${e.status}${code ? ` ${code}` : ''}): ${said}.`, meta: { ...meta, status: e.status, ...(code ? { code } : {}), ...(state ? { state } : {}), ...(required ? { required } : {}) } };
  }
  return { text: 'The call failed unexpectedly.', meta: { ...meta, code: 'internal' } };
}
export const errResult = (e: unknown, appId?: string, more = ''): ToolResult => {
  const { text: t, meta } = appError(e, appId);
  return { content: answer([`Error: ${t}${more}`], {}).content, isError: true, _meta: { [ERROR_META]: meta } };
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
  return { content: [text('Error: the call was done, but its answer is too large to show. Check app_status.')], isError: true, _meta: { [ERROR_META]: { code: 'answer_too_large' } } };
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
export function answer<T extends Record<string, unknown>>(lines: string[] | ((shown: T & { truncated: boolean }) => string[]), value: T, trim: Array<keyof T & string> = []): ToolResult {
  return budgeted((room) => {
    const fit = fitStructured(value, trim, room);
    return { content: [text(fitText(typeof lines === 'function' ? lines(fit) : lines, room))], structuredContent: trim.length ? fit : value };
  });
}

// ── shapes ──────────────────────────────────────────────────────────────────

export const ID_RE = /^[A-Za-z0-9_-]+$/;
export const appIdSchema = z.string().min(1).max(128).regex(ID_RE, 'invalid app id').describe('App id (app_…), from app_list.');
const deploymentIdSchema = z.string().min(1).max(128).regex(ID_RE, 'invalid deployment id').describe('Release id (dpl_…).');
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
export const firstIssue = <T extends z.ZodType>(schema: T) => z.preprocess((v, ctx) => {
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
  z.object({
    kind: z.literal('image'), image: z.string().min(1).max(512).optional().describe('A pinned image: a tag other than latest, or a digest. Left out only with token null.'),
    username: z.string().min(1).max(256).optional().describe('The user name for its registry, when that asks for a login. Goes with token.'),
    token: z.string().min(1).max(4096).nullable().optional().describe('The password or access token of username. Never shown again. '
      + 'Left out, an app keeps the login it has for the same repository. null: it has none any more; '
      + 'send { kind: "image", token: null } alone, without image, and the app keeps the image it has.'),
  }).refine((s) => s.image !== undefined || s.token === null, { path: ['image'], message: 'Required' }),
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
// The API's own limits (vol/mounts.ts, vol/paths.ts): an edit sends every mount, so a tighter one here would lock out an app that has more.
const volumesSchema = firstIssue(z.record(
  z.string().min(2).max(1024).regex(/^\//, 'an absolute path in the app'),
  z.union([z.string().min(1).max(128), z.object({ volume: z.string().min(1).max(128), read_only: z.boolean().optional(), subdir: z.string().max(4096).optional() })]),
).refine((o) => Object.keys(o).length <= 64, 'at most 64 mounts'));
const releaseCmdSchema = firstIssue(z.array(z.string().min(1).max(4096)).min(1).max(64).nullable());
const startCmdSchema = firstIssue(z.array(z.string().max(4096)).min(1).max(64)
  .refine((cmd) => !/^(-|$)/.test(cmd[0] ?? ''), 'the first word is the program to run; it must not be empty or start with "-"').nullable());
const minutesSchema = (max: number) => z.number().int().min(1).max(max).nullable().optional();
const portsSchema = firstIssue(z.record(z.string(), z.number().int().min(1).max(65535)).refine((o) => Object.keys(o).length <= 1, 'at most one port beside the main one').nullable());
const autoscaleSchema = z.object({ min: z.number().int().min(1).max(10), max: z.number().int().min(1).max(10), cpu: z.number().int().min(10).max(90).optional() }).strict()
  .refine((r) => r.min <= r.max, 'min must not be more than max').nullable();
/** Settings that only an API that can set them shows in an app. One from before either refuses one or drops it without a word. */
const NOT_YET = {
  start_cmd: "start_cmd is not available yet on this API: the app starts with its image's own command",
  ports: 'ports is not available yet on this API: the app answers on its main port',
  health_cmd: 'health_cmd is not available yet on this API: the app is asked for its health_path',
  autoscale: 'autoscale is not available yet on this API: set replicas, a fixed number of VMs',
  project_id: 'project_id is not available yet on this API: the app is in no project',
  start_timeout_minutes: 'start_timeout_minutes is not available yet on this API: the app has 3 minutes to start',
  release_timeout_minutes: 'release_timeout_minutes is not available yet on this API: the release command has 5 minutes',
} as const;
type NotYet = keyof typeof NOT_YET;
const LATER = Object.keys(NOT_YET) as NotYet[];
const refusedYet = (e: unknown): NotYet | undefined => (e instanceof PlatinumError && e.status === 400
  ? LATER.find((k) => String((e.body as { error?: unknown } | null)?.error).startsWith(`${k}: not available yet`)) : undefined);
/** One from before watch paths takes them without a word, and goes on to deploy every push. */
const NO_WATCH_PATHS = 'watch_paths is not available yet on this API: every push still deploys';
const dropsWatchPaths = (asked: string[] | undefined, app: AppInfo) => !!asked?.length && app.watch_paths === undefined;

/** One from before image logins keeps the image, and drops its login in the same way. */
const NO_IMAGE_LOGIN = 'image logins are not available yet on this API: the token was not stored, and an image that needs it cannot be pulled';
const dropsLogin = (asked: { kind: string; token?: string | null } | undefined, app: AppInfo) =>
  asked?.kind === 'image' && typeof asked.token === 'string' && app.source?.kind === 'image' && app.source.has_token !== true;

export const projectIdSchema = z.string().min(1).max(128).regex(ID_RE, 'invalid project id').describe('Project id (prj_…), from app_projects_list.');
const HOOK_NOTE = 'the key is a secret, shown this once: whoever has it can deploy this app. Do not repeat it, log it or save it in a file';
const sleepSchema = z.number().int().min(0).max(1440).nullable().optional()
  .describe('Minutes without traffic before the app sleeps (1-1440); 0 or null: it never sleeps.');

/** app_deploy's settings that go to the API as they are, on a create and on an edit. */
const SETTINGS = [
  'name', 'source', 'health_path', 'health_allow_auth', 'auto_deploy', 'watch_paths', 'cpu', 'ram_mb', 'disk_gb', 'replicas', 'sleep_after_minutes',
  'access_mode', 'access_secret', 'volumes', 'release_cmd', 'start_cmd', 'ports', 'health_cmd', 'autoscale', 'project_id', 'start_timeout_minutes', 'release_timeout_minutes',
] as const;
/** Those no release is made from: changing them deploys nothing (NOT_IN_RELEASE in the API's api/apps.ts). */
const NOT_IN_RELEASE: ReadonlySet<string> = new Set(['name', 'project_id', 'auto_deploy', 'replicas', 'autoscale', 'watch_paths', 'sleep_after_minutes', 'access_mode', 'access_secret', 'start_timeout_minutes', 'release_timeout_minutes']);

export const refOut = z.object({ id: z.string(), seq: z.number(), status: z.string() }).nullable();
const appOut = {
  app_id: z.string(), slug: z.string(), name: z.string().nullable(), state: z.string(), health: z.string(), url: z.string(),
};
export type EnvKeys = Record<string, 'secret' | 'plain'>;

/** Key → 'secret' | 'plain': what an app holds, never a value. */
export function envKeys(env: Record<string, AppEnvView> | undefined): EnvKeys {
  return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, v?.secret ? 'secret' : 'plain'] as const));
}
/** Names on one line, at most `max` bytes of them, the rest counted. */
export function namesLine(names: string[], max = 10_000): string {
  let used = 0, n = 0;
  while (n < names.length && (used += utf8(names[n]!) + 2) <= max) n++;
  const shown = names.slice(0, n).join(', ');
  return n < names.length ? `${shown}${n ? ', ' : ''}… (${names.length - n} more not shown)` : shown || 'none';
}
export const keysLine = (e: EnvKeys) => namesLine(Object.entries(e).map(([k, t]) => `${k}${t === 'secret' ? ' (secret)' : ''}`));

/** The env edit for env_mode 'merge': only the keys named, `null` for each removed. */
export function envDelta(set: Record<string, AppEnvEdit> = {}, unset: string[] = []): Record<string, AppEnvEdit> {
  const edit: Record<string, AppEnvEdit> = Object.create(null);
  for (const [k, v] of Object.entries(set)) edit[k] = v;
  for (const k of unset) edit[k] = null;
  return edit;
}

function sourceLine(s: AppInfo['source'] | undefined): string {
  if (!s) return 'no source';
  if (s.kind === 'image') return s.image ? `image ${s.image}${s.has_token ? ` (signs in as ${s.username}, its password is stored)` : ''}` : 'no source yet';
  if (s.kind === 'git') return `git ${scrubRepoUrl(s.repo)}${s.ref ? `@${s.ref}` : ''}${s.subdir ? ` (${s.subdir})` : ''}`;
  return 'uploaded build context';
}

const appSummary = (a: AppInfo) => ({
  app_id: a.id, slug: a.slug, name: a.name ?? null, state: String(a.state ?? 'unknown'), health: String(a.health ?? 'unknown'), url: a.url ?? '',
});

/** A release reference: id, number and status, never its error text. */
export const refOf = (d: AppDeploymentRef | undefined | null) => (d ? { id: d.id, seq: d.seq, status: String(d.status) } : null);
export const refLine = (d: ReturnType<typeof refOf>) => (d ? `release ${d.seq} (${d.id}): ${d.status}` : 'no release queued');

/** A waited release that is not live: the SDK throws for it, and this catches any answer that still carries one. */
function waitedNotLive(d: AppDeploymentRef | undefined | null, waited: boolean): AppDeploymentNotLiveError | null {
  return waited && d && d.status !== 'live' ? new AppDeploymentNotLiveError(d, null) : null;
}

const mountNames = (a: AppInfo) => Object.entries(a.volumes ?? {}).map(([p, v]) => `${p}=${v.volume}${v.subdir ?? ''}${v.read_only ? ' (read-only)' : ''}`);

/** One part of its size: what its owner set, or what it gets as they set none; an API that does not say gives neither. */
const sizeWord = (set: number | null, gets: number | undefined) => set ?? (gets === undefined ? 'default' : `${gets} (default)`);

/** The push that was left out, without its message and author: those are whoever pushed's own words. */
const skippedPush = ({ skipped_push: p }: AppDetail) => (p ? { sha: p.sha, files: p.files, at: p.at } : null);

const urlLine = (a: Pick<AppInfo, 'url' | 'access_mode'>): string => a.url || (a.access_mode === 'none' ? '(none: the app has no address)' : '(no apps domain)');

/** The app's settings as tool text: env as key names only, no webhook secret, no URL credential. */
function appLines(a: AppDetail, rt: EnvKeys, bt: EnvKeys): string[] {
  const lines = [
    `${a.id}  ${a.slug}${a.name ? ` (${a.name})` : ''}  state=${a.state} health=${a.health}`,
    `url: ${urlLine(a)}`,
    `source: ${sourceLine(a.source)}  port=${a.port} health_path=${a.healthPath ?? 'none'}`,
    `size: ${a.size === null ? 'none: a static site has no VM' : `cpu=${sizeWord(a.cpu, a.size?.cpu)} ram_mb=${sizeWord(a.ramMb, a.size?.ram_mb)} disk_gb=${sizeWord(a.diskGb, a.size?.disk_gb)} replicas=${a.replicas ?? 1}`}${a.region ? ` region=${a.region}` : ''}`,
  ];
  if (a.autoscale) lines.push(`autoscale: the platform keeps replicas from ${a.autoscale.min} to ${a.autoscale.max}, for a CPU load under ${a.autoscale.cpu} %`);
  if (a.autoscale_last) lines.push(`replicas last changed: ${a.autoscale_last.from} to ${a.autoscale_last.to} at ${a.autoscale_last.at}: ${scrubLogText(a.autoscale_last.reason)}`);
  if (a.autoscale_waits) lines.push(`autoscale is held up: ${scrubLogText(a.autoscale_waits)}`);
  lines.push(`sleep_after_minutes: ${a.sleep_after_minutes || 'never'}`);
  lines.push(`access: ${a.access_mode}${a.has_access_secret ? ' (its secret is stored)' : ''}`);
  lines.push(`volumes: ${namesLine(mountNames(a))}`);
  lines.push(`release_cmd: ${a.release_cmd ? JSON.stringify(a.release_cmd) : 'none'}`);
  lines.push(`start_cmd: ${a.start_cmd ? JSON.stringify(a.start_cmd) : "the image's own"}`);
  lines.push(`health_cmd: ${a.health_cmd ? JSON.stringify(a.health_cmd) : a.healthPath === null ? 'none: well while its program runs' : 'none'}`);
  lines.push(`ports: ${namesLine(Object.entries(a.ports ?? {}).map(([name, port]) => `${name}=${port}${a.port_urls?.[name] ? ` at ${a.port_urls[name]}` : ''}`))}`);
  lines.push(`time to start: ${a.start_timeout_minutes ?? 3} min; for the release command: ${a.release_timeout_minutes ?? 5} min`);
  lines.push(`runtime_env: ${keysLine(rt)}`);
  if (Object.keys(bt).length) lines.push(`build_env: ${keysLine(bt)}`);
  lines.push(`auto_deploy: ${a.auto_deploy}${a.auto_deploy_paused_by ? ` (paused by ${a.auto_deploy_paused_by})` : ''}`);
  if (a.project_id) lines.push(`project: ${a.project_id} (its shared variables are in app_project_get)`);
  if (a.changes_not_deployed) lines.push('changes not deployed: an edit of the app or of its project waits for the next release');
  if (a.watch_paths?.length) lines.push(`watch_paths: ${namesLine(a.watch_paths)}`);
  const left = skippedPush(a);
  if (left) lines.push(`last push not deployed: ${left.sha.slice(0, 7)} at ${left.at}, none of its ${left.files} files is in watch_paths`);
  if (a.deploy_hook) lines.push(`deploy hook: made ${a.deploy_hook.created_at} (its address is not shown again)`);
  if (a.git_webhook) lines.push(`push webhook: ${a.git_webhook.path} (its secret is shown in the dashboard)`);
  return lines;
}

/** Recent releases: a failure by its code and step, never its message. */
const recentDeployments = (a: AppDetail, n: number) => (a.deployments ?? []).slice(0, n).map((d) => {
  const code = d.error?.code && CODE_RE.test(d.error.code) ? d.error.code : d.status === 'failed' ? 'internal' : null;
  return {
    id: d.id, seq: d.seq, status: String(d.status), trigger: d.trigger ?? null, created_at: d.createdAt ?? null,
    error_code: code, error_step: d.error?.step ?? null, ...ranOf(d),
  };
});
const deploymentLine = (d: ReturnType<typeof recentDeployments>[number]) =>
  `${d.seq}  ${d.id}  ${d.status}${d.trigger ? `  ${d.trigger}` : ''}${d.error_code ? `  ${d.error_code}${d.error_step ? ` at ${d.error_step}` : ''}: ${APP_ERROR_TEXT[d.error_code] ?? 'failed'}` : ''}${'release_cmd_may_have_run' in d ? `. ${RAN}` : ''}`;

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
      ], { apps: (await client.apps.list()).map(appSummary) }, ['apps']);
    } catch (e) { return errResult(e); }
  });

  if (can('read')) server.registerTool('app_get', {
    title: 'Get app',
    description: "An app's settings: source, port, size, number of VMs, environment KEY NAMES (values are never shown), sleep and access settings, volumes, release, start and health command, how long the app and its release command may take, other ports and its latest releases.",
    inputSchema: { app_id: appIdSchema },
    annotations: { readOnlyHint: true },
  }, async ({ app_id }) => {
    try {
      const got = await client.apps.get(app_id);
      const a = { ...got, healthPath: got.healthPath === null ? null : scrubLogText(got.healthPath ?? ''), health_cmd: got.health_cmd?.map(scrubLogText) ?? null, release_cmd: got.release_cmd?.map(scrubLogText) ?? null, start_cmd: got.start_cmd?.map(scrubLogText) ?? null };
      const deployments = recentDeployments(a, 10);
      const rt = envKeys(a.runtime_env), bt = envKeys(a.build_env);
      const lines = [...appLines(a, rt, bt), '--- releases ---', ...(deployments.length ? deployments.map(deploymentLine) : ['(none)'])];
      const mounts = mountNames(a);
      const r = answer((shown) => {
        // Sent back with one mount added, a cut list would remove the mounts it does not show.
        const n = Object.keys(shown.volumes).length, cut = n < mounts.length || namesLine(mounts) !== (mounts.join(', ') || 'none');
        return cut ? [`[NOT all volumes are shown: the app has ${mounts.length} mounts. app_deploy replaces every mount, so do not send this list back]`, ...lines] : lines;
      }, {
        ...appSummary(a), source: sourceLine(a.source), port: a.port, health_path: a.healthPath, size: a.size ?? null, replicas: a.replicas ?? 1,
        autoscale: a.autoscale, autoscale_last: a.autoscale_last, autoscale_waits: a.autoscale_waits,
        sleep_after_minutes: a.sleep_after_minutes ?? null, access_mode: a.access_mode, has_access_secret: a.has_access_secret,
        auto_deploy: a.auto_deploy, auto_deploy_paused_by: a.auto_deploy_paused_by, watch_paths: a.watch_paths ?? [], skipped_push: skippedPush(a), deploy_hook: a.deploy_hook ?? null,
        volumes: a.volumes ?? {}, volumes_cut: false, release_cmd: a.release_cmd, start_cmd: a.start_cmd, health_cmd: a.health_cmd, start_timeout_minutes: a.start_timeout_minutes ?? null, release_timeout_minutes: a.release_timeout_minutes ?? null, ports: a.ports ?? {}, port_urls: a.port_urls ?? {}, project_id: a.project_id ?? null, ...(a.changes_not_deployed === undefined ? {} : { changes_not_deployed: a.changes_not_deployed }), runtime_env: rt, build_env: bt, deployments,
      }, ['runtime_env', 'build_env', 'deployments', 'release_cmd', 'start_cmd', 'health_cmd', 'volumes']);
      const data = r.structuredContent as { volumes?: object } | undefined;
      return data?.volumes && Object.keys(data.volumes).length < mounts.length ? { ...r, structuredContent: { ...data, volumes_cut: true } } : r;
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

  // ═══ exec ═══
  if (can('exec')) server.registerTool('app_exec', {
    title: 'Run command in app',
    description:
      "Run a command in the app's live VM and wait for it to end (at most 85 seconds): a look at a file, a one-off task. "
      + "It is the app's own machine, serving its visitors. An app that is asleep or stopped is not woken. When the call "
      + 'fails without a result, the command may have run. Returns the exit code and the END of stdout and stderr, '
      + `~${Math.round(MAX_TEXT_BYTES / 1000)} KB together. The output may be sensitive: taking credentials out of URLs in it is best effort.`,
    inputSchema: {
      app_id: appIdSchema,
      cmd: firstIssue(z.array(z.string().max(4096)).min(1).max(64).refine((a) => a[0] !== '', 'the first word is the program to run'))
        .describe('The program and its arguments, not a shell line: ["sh", "-c", "ls | wc -l"] for one.'),
      cwd: z.string().min(1).max(1024).optional(),
      env: firstIssue(z.record(envKey, z.string().max(8192)).refine((o) => Object.keys(o).length <= 64, 'at most 64 variables')).optional()
        .describe("Variables for this command only, over the app's own."),
      timeout_ms: z.number().int().min(100).max(85_000).default(30_000).describe('Stop the command after this long.'),
    },
    outputSchema: {
      app_id: z.string(), exit_code: z.number().int().nullable(), timed_out: z.boolean(), error: z.string().nullable(), duration_ms: z.number(),
      stdout: z.string(), stderr: z.string(), truncated: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ app_id, cmd, cwd, env, timeout_ms }) => {
    try {
      const r = await client.apps.exec(app_id, { cmd, cwd, env, timeout_ms });
      const out = scrubLogText(r.stdout), err = scrubLogText(r.stderr);
      const error = r.error === undefined ? null : fitStart(scrubLogText(r.error), 1_000);
      const exit_code = r.exit_code < 0 ? null : r.exit_code, timed_out = r.timed_out === true;
      return budgeted((room) => {
        // stderr has half, and what stdout leaves of the rest.
        const stderr = fitEnd(err, Math.max(Math.floor(room / 2), room - jsonBytes(out)));
        const stdout = fitEnd(out, room - jsonBytes(stderr));
        const stream = (name: string, shown: string, all: string) => (all ? [`--- ${name} ---`,
          ...(shown.length < all.length ? [`[… first ${utf8(all) - utf8(shown)} of ${utf8(all)} bytes cut; the end follows]`] : []), shown] : []);
        const lines = [
          `exit_code: ${exit_code ?? 'none'}`,
          ...(timed_out ? [`[stopped at timeout_ms=${timeout_ms}]`] : error !== null ? [`[it did not run, or did not end: ${error}]`] : []),
          ...(r.truncated ? ['[each stream was cut at 1 MiB before it got here: its end is missing]'] : []),
          ...stream('stdout', stdout, out), ...stream('stderr', stderr, err), ...(out || err ? [] : ['(no output)']),
        ];
        return {
          content: [text(lines.join('\n'))],
          structuredContent: { app_id, exit_code, timed_out, error, duration_ms: r.duration_ms, stdout, stderr, truncated: r.truncated || stdout.length < out.length || stderr.length < err.length },
        };
      });
    } catch (e) {
      // Below 500 the API says what happened. Anything else leaves it open.
      const known = e instanceof PlatinumError && e.status < 500 && !(e instanceof PlatinumTimeoutError || e instanceof PlatinumConnectionError);
      return errResult(e, app_id, known ? '' : ' The command may have run: look before running it again.');
    }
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
      wait: z.boolean().default(false).describe('Answer once the release has gone live; one that did not is an error. Up to 20 minutes, and longer with longer time limits.'),
    },
    outputSchema: {
      app_id: z.string(), target: z.string(), set: z.array(z.string()), unset: z.array(z.string()),
      keys: z.record(z.string(), z.enum(['secret', 'plain'])), deployment: refOut, source_not_live: z.boolean().optional(), truncated: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, async ({ app_id, target, set, unset, wait }, extra) => {
    try {
      const setKeys = Object.keys(set ?? {});
      const unsetKeys = [...new Set(unset ?? [])];
      if (!setKeys.length && !unsetKeys.length) throw refuse('nothing to change: name at least one key in set or unset');
      const both = unsetKeys.filter((k) => set && Object.hasOwn(set, k));
      if (both.length) throw refuse(`a key cannot be both set and unset: ${namesLine(both)}`);
      const field = target === 'build' ? 'build_env' : 'runtime_env';
      const patch: AppUpdateOptions = { env_mode: 'merge', [field]: envDelta(set, unsetKeys) };
      const r = await client.apps.update(app_id, patch, { waitForLive: wait, signal: extra.signal });
      const notLive = waitedNotLive(r.deployment, wait);
      if (notLive) throw notLive;
      const deployment = refOf(r.deployment);
      const keys = envKeys(r[field]);
      const lines = [
        `${field} of ${app_id}: ${deployment ? refLine(deployment) : 'no release queued (nothing changed, or the app is stopped)'}`,
        ...sourceLines(r),
        `set: ${namesLine(setKeys)}`,
        `removed: ${namesLine(unsetKeys)}`,
        `keys now: ${keysLine(keys)}`,
      ];
      return answer(lines, { app_id, target, set: setKeys, unset: unsetKeys, keys, deployment, ...sourceOf(r) }, ['keys', 'set', 'unset']);
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('write')) server.registerTool('app_rollback', {
    title: 'Roll back app',
    description:
      'Restore an earlier release: the one before the live one by default, or to_release / to_deployment_id. '
      + 'Deploy-on-push is then paused until an app_deploy with only app_id, a changed source or auto_deploy.',
    inputSchema: {
      app_id: appIdSchema,
      to_release: z.number().int().min(1).optional().describe('The release number to restore.'),
      to_deployment_id: deploymentIdSchema.optional(),
      wait: z.boolean().default(false).describe('Answer once the release has gone live; one that did not is an error.'),
    },
    outputSchema: { app_id: z.string(), restoring: z.number().nullable(), deployment: refOut, no_longer_shared: z.array(z.string()).optional(), release_cmd_may_have_run: ranOut },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, async ({ app_id, to_release, to_deployment_id, wait }, extra) => {
    try {
      const r = await client.apps.rollback(app_id, { to_release, to_deployment_id }, { waitForLive: wait, signal: extra.signal });
      const notLive = waitedNotLive(r.deployment, wait);
      if (notLive) throw notLive;
      const deployment = refOf(r.deployment);
      const restoring = typeof (r.rolled_back_to ?? r.rolling_back_to) === 'number' ? (r.rolled_back_to ?? r.rolling_back_to)! : null;
      const gone = [...new Set([...r.no_longer_shared?.runtime_env ?? [], ...r.no_longer_shared?.build_env ?? []])];
      return answer([
        `rolling ${app_id} back to release ${restoring ?? '?'}: ${refLine(deployment)}`,
        ...(gone.length ? [`from a project that does not share them any more, so the next release is without them: ${namesLine(gone)}`] : []), ...ranLines(r),
      ], { app_id, restoring, deployment, ...(gone.length ? { no_longer_shared: gone } : {}), ...ranOf(r) });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('write')) server.registerTool('app_lifecycle', {
    title: 'Stop, start or restart app',
    description: 'stop: the app stops serving until a start or a deploy. start: boots the live release again. restart: a cold restart of the live release.',
    inputSchema: { app_id: appIdSchema, action: z.enum(['stop', 'start', 'restart']) },
    outputSchema: { app_id: z.string(), action: z.string(), state: z.string(), deployment: refOut, source_not_live: z.boolean().optional(), release_cmd_may_have_run: ranOut },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, async ({ app_id, action }) => {
    try {
      const r = await client.apps[action](app_id);
      const deployment = refOf(r.deployment);
      return answer([`${action} ${app_id}: state ${r.state}${deployment ? `; ${refLine(deployment)}` : ''}`, ...sourceLines(r), ...ranLines(r)],
        { app_id, action, state: String(r.state ?? 'unknown'), deployment, ...sourceOf(r), ...ranOf(r) });
    } catch (e) { return errResult(e, app_id); }
  });

  // ═══ manage ═══
  if (can('manage')) server.registerTool('app_deploy', {
    title: 'Create or deploy app',
    description:
      'Without app_id: CREATE an app (slug required, and port unless its source is a git repository or access_mode is none) and deploy its source; it bills while it runs. '
      + "With app_id: apply the given settings and deploy; with none, deploy the app's source again. With only name, project_id, replicas, "
      + 'autoscale, sleep_after_minutes, access_mode, access_secret, auto_deploy, watch_paths or a source that only removes the image login it is an EDIT: nothing is deployed or started. A '
      + 'deploy starts a stopped app. The deploy-on-push pause a rollback sets ends with auto_deploy, a changed source, '
      + 'or a deploy with only app_id; otherwise it stays, and the answer says so. env and build_env set only the '
      + 'variables named; values are never shown back. A git repo URL must not carry credentials: use connection_id. '
      + 'wait=true answers once the release is live (one that did not go live is an error; up to 20 minutes, and longer with longer time limits); '
      + 'otherwise follow it with app_status / app_logs.',
    inputSchema: {
      app_id: appIdSchema.optional(),
      slug: z.string().min(1).max(63).regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, 'lowercase letters, digits and hyphens').optional()
        .describe('New app only: its URL is <slug>.<apps domain>.'),
      name: z.string().max(128).optional(),
      source: sourceSchema.optional(),
      port: z.number().int().min(1).max(65535).optional().describe('The port the app serves HTTP on. A new app from a git repository can leave it out: the one its Dockerfile exposes, else 3000. Nor does one with access_mode none need it.'),
      health_path: z.string().min(1).max(512).nullable().optional().describe('Must answer 2xx or 3xx (default /). null: not asked over HTTP; without a health_cmd the app is well while its program runs.'),
      health_cmd: startCmdSchema.optional().describe('A command run in the app to see whether it is well, in place of health_path (pg_isready for a database): '
        + 'the program and its arguments, not a shell line; it must exit 0 within 5 s. app_get masks credentials in it, so do not send that back. null: none.'),
      health_allow_auth: z.boolean().optional().describe('Let the health path answer 401 or 403 too.'),
      auto_deploy: z.boolean().optional().describe("Deploy on a push to the source's branch (default true)."),
      watch_paths: z.array(z.string().min(1).max(200)).max(20).optional()
        .describe('Only for an app built from a git repository: the folders and files, from its top, that a push has to change to be deployed '
          + '(["apps/web", "go.mod"]; no patterns). Replaces the list. [] or left out on a new app: every push deploys.'),
      env: envSet.optional().describe('Runtime variables to set.'),
      build_env: envSet.optional().describe('Build variables to set.'),
      cpu: z.number().int().min(1).max(16).optional(),
      ram_mb: z.number().int().min(384).max(32768).optional(),
      disk_gb: z.number().int().min(2).max(100).optional(),
      replicas: z.number().int().min(1).max(10).optional().describe('How many VMs run the app, each of its whole size and billed as one. A new app has 1. Refused alone while autoscale is on.'),
      region: z.string().min(1).max(64).optional().describe('New app only.'),
      autoscale: autoscaleSchema.optional().describe("Let the platform choose replicas from min to max (1-10), to keep the app's CPU load under cpu percent (10-90, default 70). "
        + 'The app needs to run well on several VMs. null: off; it keeps the number it has, or takes replicas.'),
      sleep_after_minutes: sleepSchema,
      access_mode: z.enum(APP_ACCESS_MODES).optional()
        .describe('Who may open the URL. public: anyone (the default). password: a visitor who enters access_secret. token: a request that sends it. '
          + 'none: nobody. The app has no address, for a worker, a bot or a database.'),
      access_secret: z.string().min(8).max(512).optional().describe('The password or token. Never shown again.'),
      volumes: volumesSchema.nullable().optional()
        .describe('Path in the app → volume, by name or id, or { volume, read_only?, subdir? }. Without read_only it must be a shared volume (a Drive). '
          + 'Replaces every mount: send all of them (app_get has the current ones). null removes them.'),
      release_cmd: releaseCmdSchema.optional().describe('A command run once for each release before it serves (a database migration, say): '
        + 'the program and its arguments, not a shell line. If it fails the release does not go live. Left out, an app keeps the one it has: '
        + 'app_get masks credentials in it, so do not send that back. null: none.'),
      start_cmd: startCmdSchema.optional().describe("What the app starts with in place of its image's command: the program and its arguments, "
        + 'word for word, not a shell line. Left out, an app keeps the one it has: app_get masks credentials in it, so do not send that back. '
        + "null: the image's own."),
      ports: portsSchema.optional().describe('A port beside the main one, by name: { "admin": 9000 }. The app answers on it at an address of its own '
        + '(app_get has it in port_urls), to whom it lets in on the main one. At most one. Left out, an app keeps the one it has. null: none.'),
      project_id: projectIdSchema.nullable().optional().describe('The project to put the app in, from app_projects_list. Its releases from then on also get the variables '
        + 'the project shares, and its code can read them, the secret ones too. null takes it out.'),
      start_timeout_minutes: minutesSchema(15).describe('Minutes the app may take to start before a release is given up (1-15). Left out, an app keeps what it has. null: the usual 3.'),
      release_timeout_minutes: minutesSchema(30).describe('Minutes the release command may run (1-30). Left out, an app keeps what it has. null: the usual 5.'),
      wait: z.boolean().default(false),
    },
    outputSchema: { ...appOut, created: z.boolean(), deployment: refOut, env_keys: z.array(z.string()), truncated: z.boolean(), note: z.string().optional() },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a, extra) => {
    let app: AppInfo | null = null;
    try {
      const wait = { waitForLive: a.wait, signal: extra.signal };
      if (!a.app_id) {
        if (!a.slug || (a.port === undefined && a.source?.kind !== 'git' && a.access_mode !== 'none')) throw refuse('a new app needs slug and port; only one from a git repository, or with access_mode none, can leave port out (or pass app_id to deploy an existing one)');
        const spec: AppCreateOptions = { slug: a.slug, ...(a.port === undefined ? {} : { port: a.port }) };
        for (const k of ['region', 'build_env', ...SETTINGS] as const) {
          if (a[k] !== undefined) (spec as unknown as Record<string, unknown>)[k] = a[k];
        }
        if (a.env) spec.runtime_env = a.env;
        const r = await client.apps.create(spec, wait).catch((e) => { const k = refusedYet(e); throw k ? refuse(`${NOT_YET[k]}. Nothing was created: leave ${k} out`) : e; });
        const notLive = waitedNotLive(r.deployment, a.wait);
        if (notLive) throw notLive;
        const deployment = refOf(r.deployment);
        const ignored: string[] = [...LATER.filter((k) => (typeof a[k] === 'number' || Object.keys(a[k] ?? {}).length) && r[k] === undefined).map((k) => NOT_YET[k]), ...(dropsWatchPaths(a.watch_paths, r) ? [NO_WATCH_PATHS] : []), ...(dropsLogin(a.source, r) ? [NO_IMAGE_LOGIN] : [])];
        return answer([`created ${r.id} (${r.slug}) at ${urlLine(r)}`, a.source ? refLine(deployment) : 'no source given: nothing deployed yet', ...ignored.map((note) => `[${note}]`)],
          { ...appSummary(r), created: true, deployment, env_keys: Object.keys(r.runtime_env ?? {}), ...(ignored.length ? { note: ignored.join('; ') } : {}) }, ['env_keys']);
      }
      const app_id = a.app_id;
      if (a.slug !== undefined || a.region !== undefined) throw refuse('slug and region are set when an app is created; leave them out with app_id');
      const later = LATER.filter((k) => a[k] !== undefined), now = later.length ? await client.apps.get(app_id) : null;
      for (const k of later) if (now?.[k] === undefined) throw refuse(`${NOT_YET[k]}. Nothing was changed: leave ${k} out`);
      const patch: AppUpdateOptions = {};
      for (const k of ['port', ...SETTINGS] as const) {
        if (a[k] !== undefined) (patch as Record<string, unknown>)[k] = a[k];
      }
      if (a.env || a.build_env) {
        patch.env_mode = 'merge';
        if (a.env) patch.runtime_env = envDelta(a.env);
        if (a.build_env) patch.build_env = envDelta(a.build_env);
      }
      const given = Object.keys(patch).filter((k) => k !== 'env_mode');
      const onlyLogin = a.source?.kind === 'image' && a.source.image === undefined;
      const editOnly = given.length > 0 && given.every((k) => NOT_IN_RELEASE.has(k) || (k === 'source' && onlyLogin));
      let deployment: ReturnType<typeof refOf> = null;
      if (Object.keys(patch).length) {
        const r = await client.apps.update(app_id, patch, wait).catch((e) => {
          // An API from before asks for the image, and refuses the whole edit.
          const old = onlyLogin && e instanceof PlatinumError && e.status === 400 && String((e.body as { error?: unknown } | null)?.error).startsWith('source.image:');
          throw old ? refuse('this API cannot remove an image login without its image yet. Nothing was changed') : e;
        });
        app = r;
        const notLive = waitedNotLive(r.deployment, a.wait);
        if (notLive) throw notLive;
        deployment = refOf(r.deployment);
      }
      if (!deployment && !editOnly) {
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
      const note = dropsLogin(a.source, app) ? NO_IMAGE_LOGIN : dropsWatchPaths(a.watch_paths, app) ? NO_WATCH_PATHS : (app as { source_not_live?: true }).source_not_live ? SOURCE_KEPT : app.auto_deploy_paused_by
        ? 'deploy-on-push is still paused since a rollback; app_deploy with auto_deploy: true resumes it' : undefined;
      const at = `${app_id} (${app.slug}) at ${urlLine(app)}`;
      return answer([deployment ? `deploying ${at}: ${refLine(deployment)}` : `saved ${given.join(', ')} of ${at}; nothing was deployed`, ...(note ? [`[${note}]`] : [])],
        { ...appSummary(app), created: false, deployment, env_keys: Object.keys(app.runtime_env ?? {}), ...(note ? { note } : {}) }, ['env_keys']);
    } catch (e) {
      // A release that was waited for and failed: the error has the app as the API answered it.
      const seen = e instanceof AppDeploymentNotLiveError ? app ?? e.body as AppInfo | null : null;
      return errResult(e, a.app_id, seen && dropsLogin(a.source, seen) ? ` [${NO_IMAGE_LOGIN}]` : '');
    }
  });

  if (can('manage')) server.registerTool('app_deploy_hook', {
    title: 'App deploy hook',
    description: 'A secret address that deploys the app as it is set up, for a tool without an API key (a CMS, a CI job). create: makes it and '
      + 'answers its url and key, THIS ONCE. replace: the same, and the one the app has stops working at once. remove: ends it. The key is a '
      + 'SECRET: whoever has it can deploy the app. Hand it to the person or the tool that needs it, and write it nowhere else.',
    inputSchema: { app_id: appIdSchema, action: z.enum(['create', 'replace', 'remove']) },
    outputSchema: { app_id: z.string(), action: z.string(), url: z.string().optional(), key: z.string().optional(), created_at: z.string().optional(), note: z.string().optional() },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, async ({ app_id, action }) => {
    try {
      if (action === 'remove') {
        await client.apps.deployHook.remove(app_id);
        return answer([`${app_id} has no deploy hook now`], { app_id, action });
      }
      if (action === 'create') {
        const { deploy_hook: has } = await client.apps.get(app_id);
        if (has) throw refuse(`the app has a deploy hook, made ${has.created_at}. Nothing was changed: replace makes another and ends that one`);
      }
      const { url, key, created_at } = await client.apps.deployHook.create(app_id);
      return answer([`curl -X POST -H "Authorization: Bearer ${key}" ${url}`, `for a tool that can only call an address: ${url}?key=${key}`, `[${HOOK_NOTE}]`],
        { app_id, action, url, key, created_at, note: HOOK_NOTE });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_delete', {
    title: 'Delete app',
    description: 'DELETE an app: its URL stops serving and its releases and VM are removed. Its slug stays reserved to this organization for a while.',
    inputSchema: { app_id: appIdSchema },
    outputSchema: { app_id: z.string(), deleted: z.boolean(), release_cmd_may_have_run: ranOut },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ app_id }) => {
    try {
      const r = await client.apps.delete(app_id);
      return answer([`deleted app ${app_id}`, ...ranLines(r)], { app_id, deleted: r.state === 'deleted', ...ranOf(r) });
    } catch (e) { return errResult(e, app_id); }
  });
}
