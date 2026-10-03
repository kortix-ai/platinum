// Maps a guest file-op failure (the in-VM agent returns Go's error text, e.g.
// "remove /a: directory not empty") to the HTTP answer it deserves. Without
// this every refusal was a 500 "internal", so a caller could not tell "pass
// recurse=true" from a real server fault.
export type GuestFileErrorResponse = { status: 404 | 409 | 403 | 500; body: { error: string; code?: string } };

export function guestDeleteErrorResponse(path: string, error: string | undefined): GuestFileErrorResponse {
  const msg = String(error ?? '');
  if (/directory not empty/i.test(msg)) {
    return { status: 409, body: { error: `directory ${path} is not empty; pass recurse=true to delete it and everything under it`, code: 'directory_not_empty' } };
  }
  if (/no such file or directory/i.test(msg)) {
    return { status: 404, body: { error: `no such file or directory: ${path}`, code: 'path_not_found' } };
  }
  if (/permission denied|operation not permitted|read-only file system/i.test(msg)) {
    return { status: 403, body: { error: `cannot delete ${path}: ${msg}`, code: 'permission_denied' } };
  }
  return { status: 500, body: { error: msg || 'delete failed' } };
}
