import { posix } from 'node:path';
import { isConnectionRefused, isConnectionReset } from '../hostAgentRestartRetry';

// Maps a guest file-op failure (the in-VM agent returns Go's error text, e.g.
// "remove /a: directory not empty") to the HTTP answer it deserves. Without
// this every refusal was a 500 "internal", so a caller could not tell "pass
// recurse=true" from a real server fault. The codes match the volume file API
// (docs/volumes.md "Error codes").
export type GuestFileErrorResponse = {
  status: 400 | 404 | 409 | 403 | 413 | 500 | 503 | 507;
  body: { error: string; code?: string; retryable?: boolean; retry_after?: number; max_bytes?: number };
};

// The caller's mistakes every file op can make: a path whose parent is a regular
// file, a directory where a file was expected, a missing path, no permission.
// null when the message is none of these — a real fault the caller keeps as 500.
export function guestFileErrorResponse(op: string, path: string, error: string | undefined): GuestFileErrorResponse | null {
  const msg = String(error ?? '');
  // The in-VM agent refuses a path whose volume a pull has unmounted (its
  // volhold.go): a write there would land on the root disk under the mount
  // point and vanish when the volume comes back. Checked first: the reason
  // can name a read-only placeholder.
  if (/^volume_busy:/.test(msg)) {
    return { status: 409, body: { error: msg.replace(/^volume_busy:\s*/, ''), code: 'volume_busy', retryable: true, retry_after: 2 } };
  }
  // The request waited for a pulled volume, and the volume was detached
  // instead of mounted again: the path no longer means what the caller meant.
  if (/^volume_detached:/.test(msg)) {
    return { status: 409, body: { error: msg.replace(/^volume_detached:\s*/, ''), code: 'volume_detached', retryable: false } };
  }
  if (/not a directory/i.test(msg)) {
    return { status: 409, body: { error: `cannot ${op} ${path}: a component of the path is a regular file, not a directory`, code: 'not_a_directory' } };
  }
  if (/is a directory/i.test(msg)) {
    return { status: 409, body: { error: `cannot ${op} ${path}: it is a directory`, code: 'not_a_file' } };
  }
  if (/no such file or directory/i.test(msg)) {
    return { status: 404, body: { error: `no such file or directory: ${path}`, code: 'path_not_found' } };
  }
  if (/permission denied|operation not permitted|read-only file system/i.test(msg)) {
    return { status: 403, body: { error: `cannot ${op} ${path}: ${msg}`, code: 'permission_denied' } };
  }
  // The guest's own disk is full (ENOSPC / EDQUOT). Only when the guest named the path
  // it was writing: the same words from the transport or the host (a full host spool,
  // a host data disk) are the platform's fault and stay a 500.
  if (/no space left on device|disk quota exceeded/i.test(msg) && namesPath(msg, path)) {
    return {
      status: 507,
      body: {
        error: `cannot ${op} ${path}: the sandbox's disk is full. Free space inside the sandbox, or grow its disk `
          + 'with POST /v1/sandboxes/:id/resize {"disk_gb": <larger>} (a running sandbox grows in place).',
        code: 'disk_full',
      },
    };
  }
  return null;
}

// True when the guest's error names the path the caller asked for, or a parent of
// it (Go reports "write /root/x: …", "mkdir /root: …").
function namesPath(msg: string, path: string): boolean {
  const target = posix.resolve('/', path);
  const named = msg.match(/(?:^|\s)(\/[^\s:]*):/g) ?? [];
  return named.some((m) => {
    const p = posix.resolve('/', m.trim().replace(/:$/, ''));
    return p === target || target.startsWith(p === '/' ? '/' : p + '/');
  });
}

// True when a delete of `path` would remove the guest's root: `/`, but also
// `//`, `/.`, `/./` and a relative `.`/`./`, which the agent's exact `/` check
// lets through to os.RemoveAll.
export function isGuestRoot(path: string): boolean {
  return posix.resolve('/', path) === '/';
}

export function guestDeleteErrorResponse(path: string, error: string | undefined): GuestFileErrorResponse {
  const msg = String(error ?? '');
  if (/directory not empty/i.test(msg)) {
    return { status: 409, body: { error: `directory ${path} is not empty; pass recurse=true to delete it and everything under it`, code: 'directory_not_empty' } };
  }
  if (msg === 'refusing') {
    return { status: 400, body: { error: 'refusing to delete the root directory', code: 'root_delete_refused' } };
  }
  return guestFileErrorResponse('delete', path, msg) ?? { status: 500, body: { error: msg || 'delete failed' } };
}

// One line for the journal when a file op turns into that 503. The answer says
// only "the host did not answer", and nothing else logged it: prod 2026-11-14
// 03:08:46-03:09:15, 13 CI-runner PUT /files on the fast host answered 503 in
// ~35 ms (refused connects) while process calls to the same host and agent
// succeeded, and no log on the CP or the host named the address or the error.
// The line carries the error's code, the address it dialed (Bun puts the URL in
// `path`) and its message; never the file path, which is the caller's data.
export function unreachableLogLine(op: string, sandboxId: string, e: unknown): string {
  const x = (e ?? {}) as { code?: unknown; path?: unknown; message?: unknown; name?: unknown };
  const code = String(x.code ?? x.name ?? 'unknown');
  const addr = typeof x.path === 'string' && x.path ? ` addr=${x.path.replace(/[?#].*$/, '')}` : '';
  const msg = String(x.message ?? e ?? '').replace(/\s+/g, ' ').slice(0, 160);
  return `[file-op] ${op} sbx=${sandboxId} -> 503 unavailable: ${code}${addr} ${msg}`;
}

// A guest reply over the 16 MiB RPC frame cap: invmAgent.ts's RpcReplyTooLarge,
// or the texts its throw sites use (the host agent's "oversized framed reply N"
// first of all) on an error that reached us some other way. The guest answered;
// the answer does not fit, so a retry gets the same refusal.
export function isRpcReplyTooLarge(e: unknown): boolean {
  const x = e as { name?: unknown; message?: unknown } | null | undefined;
  if (x?.name === 'RpcReplyTooLarge') return true;
  return /\boversized (?:framed reply|proxy reply(?: frame)?|JSON) \d+/.test(String(x?.message ?? e ?? ''));
}

// GET /files/list of a directory whose listing is over the reply cap. It used
// to wear the host agent's 502 and become 503 unavailable "Retry", which no
// retry could ever satisfy (prod 2026-11-16, ~80k long names, every try).
// Not retryable; it names the ways that do work.
export function listTooLargeResponse(path: string, maxBytes: number): GuestFileErrorResponse {
  return {
    status: 413,
    body: {
      error: `the listing of ${path} is larger than the ${maxBytes / (1024 * 1024)} MiB one file call can return, so it cannot be listed in one call, `
        + 'and asking again gets the same answer. List a subdirectory, find names with '
        + 'GET /v1/sandboxes/:id/files/find?path=…&pattern=…&max=… (up to 5000 results), '
        + 'or write the listing to a file with exec (`ls -1 <dir> > /tmp/ls.txt`) and download it.',
      code: 'list_too_large',
      retryable: false,
      max_bytes: maxBytes,
    },
  };
}

// A file op that never got an answer from the guest: the host agent refused or
// cut the connection (a restart: every host roll), the proxy could not reach
// the guest, or no answer came in time. None of these says anything about the
// file, so none may be a 404: a client would take an existing file for a
// missing one. 503, retryable. null for anything else, and null for a reply too
// large to carry: that 502 is the host agent's answer about the reply, not a
// host that did not answer.
export function guestUnreachableResponse(e: unknown): GuestFileErrorResponse | null {
  if (isRpcReplyTooLarge(e)) return null;
  const code = (e as { code?: unknown } | null | undefined)?.code;
  const msg = String((e as { message?: unknown } | null | undefined)?.message ?? e ?? '');
  const unreachable = isConnectionRefused(e) || isConnectionReset(e)
    || code === 'ConnectionClosed' || code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || code === 'EPIPE'
    || (e as { name?: unknown } | null | undefined)?.name === 'CrossRegionDialError'
    // Not write_file's: a write the proxy broke off may have reached the guest.
    || /^vsock(?:-rpc)? (?:read_file )?proxy 5\d\d\b/.test(msg)
    || /^vsock read_file: no ack within \d+ ms/.test(msg)
    || /vsock\.sock.*(?:ENOENT|ECONNREFUSED)|vsock CONNECT failed/.test(msg);
  if (!unreachable) return null;
  return {
    status: 503,
    body: {
      error: "the sandbox's host did not answer (its agent may be restarting); nothing is known about the path. Retry",
      code: 'unavailable', retryable: true, retry_after: 2,
    },
  };
}
