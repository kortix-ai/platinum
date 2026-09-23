// PlatinumError → prescriptive tool-error text.
//
// Every error message tells the agent what to DO next, not just what broke.
// The one class that gets special care is 429/402: the SDK contract forbids
// auto-retry (double-spawn is real money), so the error text itself must stop
// a naive agent from hammering the same call in a loop.

import {
  PlatinumError, ValidationError, AuthenticationError, ForbiddenError,
  NotFoundError, ConflictError, RateLimitError, ServerError,
  PlatinumTimeoutError, PlatinumConnectionError, QuotaExceededError, ServiceUnavailableError,
} from '@platinum-dev/sdk';

/** A 404 whose request path is a files endpoint is a missing PATH, not a
 *  missing sandbox (the exec/GET-sandbox 404s carry no `/files` segment). The
 *  SDK bakes `METHOD /path → status` into the message, so `/files` there means
 *  the failing request was a files op. */
export function isPathNotFound(e: unknown): boolean {
  return e instanceof NotFoundError && /\/files\b/.test(e.message);
}

/** Does this error mean the SANDBOX is gone (vs. a missing file/dir)?
 *  - The new API contract raises `sandbox_not_found` on ALL sandbox routes
 *    (including `/files`) when the box is missing → trust the code outright.
 *  - Legacy prod has no such code: a NON-files 404 (exec/get) is the sandbox;
 *    a files-op 404 is genuinely ambiguous and is NOT treated as a sandbox 404
 *    (so it never triggers a wasteful default-box recreate). */
export function isSandboxNotFound(e: unknown): boolean {
  if (e instanceof PlatinumError && e.code === 'sandbox_not_found') return true;
  return e instanceof NotFoundError && !isPathNotFound(e);
}

export function toolErrorMessage(e: unknown, ctx?: { sandboxId?: string }): string {
  const sbx = ctx?.sandboxId ? ` ${ctx.sandboxId}` : '';

  if (e instanceof RateLimitError) {
    const wait = e.retryAfterSeconds ? `wait ~${e.retryAfterSeconds}s` : 'wait before the next call';
    return `Rate limited (429). Do NOT retry immediately — ${wait}, or free capacity by deleting `
      + `unused sandboxes (sandbox_list, then sandbox_delete). ${e.message}`;
  }
  if (e instanceof PlatinumError && (e.status === 402 || e.code === 'insufficient_credits')) {
    return `Insufficient credits / spend limit reached (402). Do NOT retry — retrying cannot succeed until `
      + `the account adds credits. You can free capacity by deleting unused sandboxes `
      + `(sandbox_list, then sandbox_delete). ${e.message}`;
  }
  if (e instanceof NotFoundError) {
    // Precise codes from the API contract take priority over URL sniffing.
    if (e.code === 'sandbox_not_found') {
      return `Sandbox${sbx} not found — it was deleted or expired (ephemeral sandboxes `
        + `self-delete after their lifecycle). Call sandbox_list to see what exists, or `
        + `sandbox_create for a fresh one. ${e.message}`;
    }
    if (e.code === 'path_not_found') {
      return `Path not found on sandbox${sbx}: the sandbox exists but that file or directory `
        + `does not. Check the path with fs_list, or create parent dirs via run_command (mkdir -p). ${e.message}`;
    }
    // Legacy prod: a generic `not_found` code on both a missing box AND a missing
    // path. A files-op 404 is genuinely ambiguous — do NOT claim the sandbox
    // exists; steer the agent to verify both.
    if (isPathNotFound(e)) {
      return `Not found on sandbox${sbx}: either the path doesn't exist, or the sandbox was `
        + `deleted/expired. Verify the sandbox with sandbox_list, and the path with fs_list. ${e.message}`;
    }
    return `Sandbox${sbx} not found — it may have been deleted or expired (ephemeral sandboxes `
      + `self-delete after their lifecycle). Call sandbox_list to see what exists, or `
      + `sandbox_create for a fresh one. ${e.message}`;
  }
  if (e instanceof ConflictError && e.code === 'sandbox_not_running') {
    return `Sandbox${sbx} is not running. run_command / run_code resume it automatically — `
      + `run a command first, or create a fresh sandbox with sandbox_create. ${e.message}`;
  }
  if (e instanceof ConflictError) {
    return `Conflict (409)${e.code ? ` [${e.code}]` : ''}: ${e.message} — the request was valid but the `
      + `resource is in the wrong state. Check current state via sandbox_list before acting again.`;
  }
  if (e instanceof AuthenticationError) {
    return `Authentication failed (401) — the API key is missing, invalid, or revoked. `
      + `Run 'pt login' again (or fix PT_TOKEN). ${e.message}`;
  }
  if (e instanceof ForbiddenError) {
    return `Forbidden (403) — the API key lacks the required scope for this operation. ${e.message}`;
  }
  if (e instanceof ValidationError) {
    return `Invalid request (400): ${e.message} — fix the arguments and call again.`;
  }
  if (e instanceof PlatinumTimeoutError) {
    return `${e.message} The operation may still be running server-side — check state via `
      + `sandbox_list before repeating any call that creates or mutates.`;
  }
  if (e instanceof PlatinumConnectionError) {
    return `Cannot reach the Platinum API — connection failed. Check the network and the configured `
      + `API URL, then retry. ${e.message}`;
  }
  if (e instanceof ServerError) {
    return `Platinum API error (${e.status}): ${e.message} The request may or may not have taken effect — `
      + `verify via sandbox_list before repeating a create or delete.`;
  }
  if (e instanceof PlatinumError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

/** The volume tools' twin of toolErrorMessage. A volume 404 is a missing
 *  volume, snapshot, or path (never a sandbox), and the volume API's own codes
 *  (`in_use`, `already_exists`, `busy`, `quota_exceeded`, `unavailable`) each
 *  say what to do next. Anything else falls through to the generic text. */
export function volumeErrorMessage(e: unknown, ctx?: { sandboxId?: string }): string {
  if (e instanceof NotFoundError && e.code !== 'sandbox_not_found') {
    return `Not found (404): the volume, snapshot, or path does not exist (a volume is addressed by `
      + `its vol_ id or its name). Check with volume_list, volume_snapshots_list, or volume_files_list. ${e.message}`;
  }
  if (e instanceof ConflictError && e.code === 'in_use') {
    return `In use (409): ${e.message} A mounted volume cannot be deleted (volume_detach it first; `
      + `volume_attachments lists where it is mounted), and a non-empty directory needs recursive=true.`;
  }
  if (e instanceof ConflictError && e.code === 'already_exists') {
    return `Already exists (409): ${e.message} Pick another name, or for volume_create pass `
      + `if_exists='return' to get the existing volume.`;
  }
  if (e instanceof ConflictError && e.code === 'busy') {
    return `Busy (409): ${e.message} The volume is not ready or changed underneath this call; `
      + `check it with volume_get and retry once it is ready.`;
  }
  if (e instanceof QuotaExceededError) {
    const detail = e.limit !== undefined ? ` (limit ${e.limit}${e.requested !== undefined ? `, requested ${e.requested}` : ''})` : '';
    return `Quota exceeded (${e.status})${detail}: ${e.message} Do NOT retry unchanged: free space, `
      + `delete unused volumes or snapshots, or ask for less.`;
  }
  if (e instanceof ServiceUnavailableError) {
    if ((e.body as { retryable?: boolean } | undefined)?.retryable === false) {
      return `Not available (503): ${e.message} This is not enabled on this deployment; do NOT retry.`;
    }
    const wait = e.retryAfterSeconds ? `wait ~${e.retryAfterSeconds}s` : 'wait a little';
    return `Volume service unavailable (503): ${e.message} ${wait}, then retry.`;
  }
  if (e instanceof PlatinumTimeoutError) {
    return `${e.message} The operation continues server-side: check it with volume_get or `
      + `volume_attachments before repeating the call.`;
  }
  return toolErrorMessage(e, ctx);
}
