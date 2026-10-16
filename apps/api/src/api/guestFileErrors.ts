import { posix } from 'node:path';

// Maps a guest file-op failure (the in-VM agent returns Go's error text, e.g.
// "remove /a: directory not empty") to the HTTP answer it deserves. Without
// this every refusal was a 500 "internal", so a caller could not tell "pass
// recurse=true" from a real server fault. The codes match the volume file API
// (docs/volumes.md "Error codes").
export type GuestFileErrorResponse = { status: 400 | 404 | 409 | 403 | 500; body: { error: string; code?: string } };

// The caller's mistakes every file op can make: a path whose parent is a regular
// file, a directory where a file was expected, a missing path, no permission.
// null when the message is none of these — a real fault the caller keeps as 500.
export function guestFileErrorResponse(op: string, path: string, error: string | undefined): GuestFileErrorResponse | null {
  const msg = String(error ?? '');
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
  return null;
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
