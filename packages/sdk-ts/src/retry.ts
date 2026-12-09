// Retries of a request the server refused before doing any work, or told the
// client to retry. The server's own signal decides when it gives one (a
// `Should-Retry` header, else `retryable` in the body); without it only
// answers that cannot have taken effect are retried.

import { PlatinumConnectionError, PlatinumError, PlatinumTimeoutError } from './errors.js';

/** Retries when the client is not told otherwise (so up to 4 attempts). */
export const DEFAULT_RETRIES = 3;

/** Clock, sleep and randomness, replaceable in tests. Not public API. */
export const retryRuntime = {
  now: () => Date.now(),
  random: () => Math.random(),
  /** Sleeps ms, or until signal aborts (then resolves false). */
  sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean) => { clearTimeout(t); signal?.removeEventListener('abort', onAbort); resolve(ok); };
      const onAbort = () => done(false);
      const t = setTimeout(() => done(true), ms);
      signal?.addEventListener('abort', onAbort);
    });
  },
};

const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'DELETE']);

// 503 codes the API answers to a sandbox or browser create only before it made
// anything, each checked in apps/api/src (2026-12-09). Any other code stands.
//   capacity                      api/sandboxes.ts no_capacity: set in the spawn transaction before the
//                                 sandbox INSERT, or after the transaction rolled back (PTA03); a browser
//                                 create passes it on only when no sandbox exists (browsers/service.ts,
//                                 "Refused before any sandbox existed": its row is deleted)
//   spawn_busy                    spawnAdmission.ts SpawnBusyError, before the spawn transaction
//   creation_disabled             api/sandboxes.ts operator kill switch, before anything
//   network_policy_unsupported    api/sandboxes.ts policy_unsupported, before the INSERT ("was NOT created")
//   secrets_unsupported_host      api/sandboxes.ts secrets_unsupported, before the INSERT ("was NOT created")
//   overloaded                    server.ts admission shed and authSemaphore.ts: before any handler runs
//   auth_unavailable              auth.ts session lookup (AuthUnavailableError): before any handler runs
//   browser_template_unavailable  browsers/service.ts readyTemplate, before the browser row exists
//   browser_recording_unavailable browsers/service.ts, before the browser row exists
// Never: unavailable (a lost COMMIT ack lands there with the sandbox committed),
// tcp_ports_exhausted, browser_not_ready. The Python SDK keeps the same set
// (platinum/_retry.py REFUSED_BEFORE_CREATE; test/retry.test.ts holds them equal).
export const REFUSED_BEFORE_CREATE: ReadonlySet<string> = new Set([
  'capacity', 'spawn_busy', 'creation_disabled', 'network_policy_unsupported', 'secrets_unsupported_host',
  'overloaded', 'auth_unavailable', 'browser_template_unavailable', 'browser_recording_unavailable',
]);

// The POSTs that make something: a sandbox (from a template, a snapshot, a
// fork, a clone, or as a runner), a browser, a volume or its fork, a template,
// a snapshot or backup, a key, a webhook, a secret, a browser profile, signing
// key, extension or credential, a worker version. A 5xx after the save
// (503 tcp_ports_exhausted, 503 unavailable after a lost COMMIT ack, a 500)
// leaves the thing made; sent again, it makes a second one.
export const CREATE_POST_ROUTES: readonly string[] = [
  'sandboxes', 'sandboxes/from-snapshot', 'sandboxes/[^/]+/(?:fork|clone|snapshot|backup|keys|ssh-keys)',
  'browsers', 'browsers/(?:profiles|signing-keys|extensions|credentials)',
  'volumes', 'volumes/[^/]+/fork', 'templates', 'templates/from-spec',
  'webhooks', 'secrets', 'workers/[^/]+/versions',
];
const CREATE_POST = new RegExp('^/v1/(?:' + CREATE_POST_ROUTES.join('|') + ')/?$');

/** Whether a request makes something (a create POST): its 503 is sent again
 *  only when the server said nothing was made (REFUSED_BEFORE_CREATE). */
export function isCreatePost(method: string, path: string): boolean {
  return method.toUpperCase() === 'POST' && CREATE_POST.test(path.split('?')[0]);
}

// The creates whose API marks a database failure that came before their COMMIT
// (apps/api/src/createCommit.ts): 503 `unavailable` with `retryable: true` and
// Should-Retry: true. Unmarked, theirs may be a COMMIT that landed with its
// acknowledgement lost, so it is not sent again. Other create routes do not
// mark it yet, and keep the old rule for `unavailable`.
export const COMMIT_TRACKED_ROUTES: readonly string[] = ['sandboxes', 'browsers'];
const COMMIT_TRACKED = new RegExp('^/v1/(?:' + COMMIT_TRACKED_ROUTES.join('|') + ')/?$');

/** The response headers that steer a retry, kept with the error they made. */
const hints = new WeakMap<object, { shouldRetry?: boolean; retryAfterS?: number }>();

/** Records `Should-Retry` and `Retry-After` from res on err; returns err. */
export function withRetryHints<E extends object>(err: E, headers: Headers | undefined): E {
  const sr = headers?.get?.('should-retry')?.trim().toLowerCase();
  const ra = headers?.get?.('retry-after')?.trim();
  hints.set(err, {
    shouldRetry: sr === 'true' ? true : sr === 'false' ? false : undefined,
    retryAfterS: ra && /^\d+$/.test(ra) ? parseInt(ra, 10) : undefined,
  });
  return err;
}

function field(body: unknown, key: string): unknown {
  return body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined;
}

const CONNECT_CODES = new Set([
  'ECONNREFUSED', 'ConnectionRefused', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'FailedToOpenSocket',
]);

/** A transport failure before the request left: nothing reached the server. */
export function failedToConnect(e: PlatinumConnectionError): boolean {
  for (let c: unknown = (e as { cause?: unknown }).cause, i = 0; c && i < 4; c = (c as { cause?: unknown }).cause, i++) {
    const code = (c as { code?: unknown }).code;
    if (typeof code === 'string' && CONNECT_CODES.has(code)) return true;
  }
  return false;
}

/** What the server said about sending the request again: its `Should-Retry`
 *  header, else `retryable` in the body; undefined when it said neither. */
export function toldToRetry(e: unknown): boolean | undefined {
  if (!e || typeof e !== 'object') return undefined;
  const told = hints.get(e)?.shouldRetry ?? field((e as PlatinumError).body, 'retryable');
  return told === true || told === false ? told : undefined;
}

/** Whether a request that failed with e may be sent again. `path` (the
 *  request's) narrows a create POST's 503: see isCreatePost. */
export function shouldRetry(e: unknown, method: string, path?: string): boolean {
  if (!(e instanceof PlatinumError)) return false;
  const idempotent = IDEMPOTENT.has(method.toUpperCase());
  if (e instanceof PlatinumConnectionError) {
    if (/aborted by caller/.test(e.message)) return false;
    return failedToConnect(e) || idempotent;
  }
  if (e instanceof PlatinumTimeoutError) return idempotent;
  if (e.status === 0) return false;
  // The server says the command ran (exec_reply_cut, true) or may have run
  // (exec_transport, null): sending it again may run it again, whatever else
  // the answer carries. Only an absent field or false leaves the rules below.
  const ran = field(e.body, 'command_ran');
  if (ran === true || ran === null) return false;
  const told = hints.get(e)?.shouldRetry ?? field(e.body, 'retryable');
  if (told === true || told === false) return told;
  // A create's 503 may follow the save (tcp_ports_exhausted, unavailable after
  // a lost COMMIT ack, browser_not_ready): only a code the API answers before a
  // create makes anything is sent again, or one it marked retryable above (a
  // database failure before the COMMIT of a sandbox or browser create). Sent
  // again, any other made a second sandbox or browser, up to `retries` more.
  if (e.status === 503 && path !== undefined && isCreatePost(method, path)) {
    if (e.code !== undefined && REFUSED_BEFORE_CREATE.has(e.code)) return true;
    return e.code === 'unavailable' && !COMMIT_TRACKED.test(path.split('?')[0]);
  }
  if (e.status === 429 || e.status === 503) return true;
  if (e.status === 502 || e.status === 504) return idempotent;
  return false;
}

/** The wait before retry number attempt+1: Retry-After if given, else
 *  min(100 ms * 2^attempt, 10 s) scaled by a jitter in [0.5, 1]. */
export function retryDelayMs(e: unknown, attempt: number): number {
  const ra = (e && typeof e === 'object' ? hints.get(e)?.retryAfterS : undefined)
    ?? Number(field((e as PlatinumError | undefined)?.body, 'retry_after'));
  if (Number.isFinite(ra) && ra >= 0) return ra * 1000;
  return Math.min(100 * 2 ** attempt, 10_000) * (0.5 + retryRuntime.random() / 2);
}

/** A request body that can be sent again: everything but a one-shot stream. */
export function resendable(body: unknown): boolean {
  return !(typeof ReadableStream !== 'undefined' && body instanceof ReadableStream);
}

/** Validates the `retries` option. */
export function retriesOption(n: unknown): number {
  if (n === undefined) return DEFAULT_RETRIES;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
    throw new TypeError(`Platinum: retries must be a non-negative integer, got ${String(n)}`);
  }
  return n;
}
