// Vendor-neutral filesystem ops. Maps onto the native /:id/files* endpoints
// (vsock RPC into the guest). Small reads/writes; bulk transfer is a later
// concern. read/write are byte-accurate; list/stat/mkdir/delete/find are JSON.

import { internalRequest, internalRequestRaw } from './dispatch';
import { CompatError, resolveFullId } from './sandboxService';
import type { AuthCtx, NeutralFileEntry } from './types';

function check(status: number, bodyMsg?: string) {
  if (status >= 400) throw new CompatError(status, bodyMsg ?? `file op failed (${status})`, 'file_error');
}

export async function readFile(auth: AuthCtx, id: string, path: string): Promise<Uint8Array> {
  const full = await resolveFullId(auth, id);
  const r = await internalRequestRaw(auth, 'GET', `/${full}/files`, { query: { path } });
  check(r.status);
  return r.bytes;
}

export async function writeFile(auth: AuthCtx, id: string, path: string, data: Uint8Array | string): Promise<void> {
  const full = await resolveFullId(auth, id);
  const r = await internalRequestRaw(auth, 'PUT', `/${full}/files`, { body: data, query: { path } });
  check(r.status);
}

export async function deleteFile(auth: AuthCtx, id: string, path: string, opts?: { recurse?: boolean }): Promise<void> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest(auth, 'DELETE', `/${full}/files`, undefined, { path, recurse: opts?.recurse ? 'true' : undefined });
  check(res.status, (res.body as any)?.error);
}

export async function listDir(auth: AuthCtx, id: string, path: string): Promise<NeutralFileEntry[]> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest<any>(auth, 'GET', `/${full}/files/list`, undefined, { path });
  check(res.status, (res.body as any)?.error);
  const entries: any[] = res.body?.entries ?? res.body ?? [];
  return entries.map((e) => ({
    name: e.name,
    isDir: !!e.is_dir,
    size: e.size ?? 0,
    mode: e.mode ?? 0,
    mtimeMs: e.mtime_ms ?? (typeof e.mtime === 'number' ? e.mtime : undefined),
  }));
}

export async function stat(auth: AuthCtx, id: string, path: string): Promise<NeutralFileEntry> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest<any>(auth, 'GET', `/${full}/files/stat`, undefined, { path });
  check(res.status, (res.body as any)?.error);
  const e = res.body ?? {};
  return { name: path.split('/').pop() ?? path, isDir: !!e.is_dir, size: e.size ?? 0, mode: e.mode ?? 0, mtimeMs: e.mtime_ms ?? (typeof e.mtime === 'number' ? e.mtime : undefined) };
}

export async function mkdir(auth: AuthCtx, id: string, path: string): Promise<void> {
  const full = await resolveFullId(auth, id);
  // Native /files/mkdir reads `path` from the query string, not the body.
  const res = await internalRequest(auth, 'POST', `/${full}/files/mkdir`, undefined, { path });
  check(res.status, (res.body as any)?.error);
}

export async function find(auth: AuthCtx, id: string, path: string, pattern: string, opts?: { max?: number }): Promise<string[]> {
  const full = await resolveFullId(auth, id);
  const res = await internalRequest<any>(auth, 'GET', `/${full}/files/find`, undefined, { path, pattern, max: opts?.max });
  check(res.status, (res.body as any)?.error);
  return res.body?.matches ?? [];
}
