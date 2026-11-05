// PlatinumError → prescriptive tool-error text.
//
// Every error message tells the agent what to DO next, not just what broke.
// The one class that gets special care is 429/402: the SDK contract forbids
// auto-retry (double-spawn is real money), so the error text itself must stop
// a naive agent from hammering the same call in a loop.

import {
  PlatinumError, ValidationError, AuthenticationError, ForbiddenError,
  NotFoundError, ConflictError, RateLimitError, ServerError,
  PlatinumTimeoutError, PlatinumConnectionError,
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
  // A volume, or a mount on a volume route, is never the sandbox itself.
  if (e instanceof PlatinumError && (e.code === 'volume_not_found' || /\/volumes\b/.test(e.message))) return false;
  return e instanceof NotFoundError && !isPathNotFound(e);
}

export function toolErrorMessage(e: unknown, ctx?: { sandboxId?: string }): string {
  const sbx = ctx?.sandboxId ? ` ${ctx.sandboxId}` : '';
  const vol = volumeErrorMessage(e);
  if (vol) return vol;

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
  if (e instanceof ConflictError && e.code === 'directory_not_empty') {
    return `Directory not empty — pass recurse:true to fs_delete to remove it and everything under it. ${e.message}`;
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

/** The volume error set, each with the next step. Null for anything else. */
function volumeErrorMessage(e: unknown): string | null {
  if (!(e instanceof PlatinumError)) return null;
  const body = (e.body && typeof e.body === 'object' ? e.body : {}) as Record<string, any>;
  switch (e.code) {
    case 'volume_not_found':
      return `Volume not found — check the name with volume_list. ${e.message}`;
    case 'volume_exists':
      return `A volume named ${body.name ?? 'that'} already exists — pick another name, or use the existing one. ${e.message}`;
    case 'volume_busy': {
      const holders = Array.isArray(body.holders) ? body.holders : [];
      if (holders.length) {
        const list = holders.slice(0, 20).map((h: any) => `pid ${h.pid} ${h.comm} (${h.kind}) ${h.path}`).join('; ');
        return `Volume mount is busy — these processes hold it: ${list}. Stop them or cd out of the mount `
          + `(run_command), then retry. ${e.message}`;
      }
      return `Volume is busy — it is mounted by a sandbox. Detach it or delete that sandbox first. ${e.message}`;
    }
    case 'volume_locked':
      return `A volume is locked by another operation right now; nothing was created. Wait a few seconds and retry the create. ${e.message}`;
    case 'path_exists':
      return `Something already exists at the destination. Check it with volume_ls before choosing: `
        + `overwrite: true REPLACES it, and if it is a directory the whole directory and everything in it `
        + `is replaced. To put the source inside a directory, name the full destination path (dir/name). ${e.message}`;
    case 'not_a_directory':
      return `Not a directory: that path, or one of its parents, is a file. Check the parent with volume_ls. ${e.message}`;
    case 'not_a_file':
      return `Not a file: that path is a directory or a symlink. List it with volume_ls. ${e.message}`;
    case 'directory_not_empty':
      return `The directory is not empty: pass recursive: true to remove it and everything in it. ${e.message}`;
    case 'read_only_mount':
      return `That mount is read-only, so it has nothing to commit. ${e.message}`;
    case 'quota_exceeded':
      return `Volume quota exceeded (${body.limit ?? 'limit'}${body.max !== undefined ? ` max ${body.max}` : ''}). `
        + `Do NOT retry — free space or volumes first. ${e.message}`;
    case 'sub_path_too_large':
      return `The subdirectory is too large to mount on its own (${body.bytes ?? '?'} > ${body.max_bytes ?? '?'} bytes) — `
        + `mount the whole volume instead. ${e.message}`;
    case 'commit_failed':
      return `Commit failed after automatic retries; it is safe to call again in a few seconds — the changes `
        + `stay on the mount. ${e.message}`;
    case 'commit_not_found':
      return `Commit or tag not found in this volume. A ref is a commit id (vc_…), a tag, or head: list them with volume_history. ${e.message}`;
    case 'tag_not_found':
      return `Tag not found in this volume. List versions with volume_history. ${e.message}`;
    case 'mount_not_found':
      return `No volume is mounted at that path in this sandbox (the sandbox exists). Check the mount path you gave at sandbox_create. ${e.message}`;
    case 'path_not_found':
      if (/\/v1\/volumes\//.test(e.message)) return `Path not found in the volume — check it with volume_ls. ${e.message}`;
      return null;
  }
  // A plain 404 on a volume route is about the thing the route names: a commit
  // or tag, a tag, or a mount. The sandbox itself answers sandbox_not_found.
  if (e.status === 404 && /\/volumes\b/.test(e.message)) {
    const detail = String(body.error ?? body.message ?? '');
    if (/^commit\b/i.test(detail)) {
      return `Commit or tag not found in this volume. A ref is a commit id (vc_…), a tag, or head: list them with volume_history. ${e.message}`;
    }
    if (/^tag\b/i.test(detail)) return `Tag not found in this volume. List versions with volume_history. ${e.message}`;
    if (/^mount\b/i.test(detail)) {
      return `No volume is mounted at that path in this sandbox (the sandbox exists). Check the mount path you gave at sandbox_create. ${e.message}`;
    }
  }
  return null;
}
