// The session's files over HTTP: what the control plane serves as
// /v1/sessions/:id/files. Every operation runs through the session's computer,
// so as the agent user: a path the agent cannot reach (the transcript on
// /state, root's files) is out of reach here too. Paths are relative to the
// working directory or absolute, and must be inside it or inside one of the
// session's mounts.
//
//   GET    /v1/files?path=   a directory: {"type":"directory","entries":[...]}; a file: its bytes
//   PUT    /v1/files?path=   the body becomes the file (parent directories made)
//   DELETE /v1/files?path=   a file or a directory tree

import { posix } from 'node:path';
import type { Computer } from './computer.ts';

/** The most one file read or written through the API may hold. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

export interface FilesContext {
  computer: Computer;
  cwd: string;
  mounts: { path: string; read_only: boolean }[];
}

class FilesError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const within = (path: string, root: string) => path === root || path.startsWith(root === '/' ? '/' : `${root}/`);

/** The absolute path asked for, the root it is under, and whether that root may be written. */
export function resolveFilePath(ctx: Omit<FilesContext, 'computer'>, raw: string | null): { path: string; root: string; writable: boolean } {
  const asked = raw?.trim() || '.';
  if (asked.includes('\0')) throw new FilesError(400, 'invalid_path', 'path contains a NUL byte');
  const path = posix.resolve(ctx.cwd, asked);
  const roots = [{ path: ctx.cwd, read_only: false }, ...ctx.mounts];
  // The deepest root wins: a mount inside the working directory is its own.
  const root = roots.filter((r) => within(path, r.path)).sort((a, b) => b.path.length - a.path.length)[0];
  if (!root) {
    throw new FilesError(403, 'outside_files', `${path} is outside the session's files (${roots.map((r) => r.path).join(', ')})`);
  }
  return { path, root: root.path, writable: !root.read_only };
}

export async function readBoundedBody(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await req.body?.cancel().catch(() => {});
    return null;
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

async function assertNoSymlinkComponents(c: Computer, root: string, target: string): Promise<void> {
  if (target === root) return;
  const rel = root === '/' ? target.slice(1) : target.slice(root.length + 1);
  if (!rel) return;
  let cur = root;
  for (const seg of rel.split('/')) {
    if (!seg) continue;
    cur = cur === '/' ? `/${seg}` : `${cur}/${seg}`;
    const st = await c.stat(cur);
    if (!st) break;
    if (st.type === 'symlink') {
      throw new FilesError(403, 'outside_files', `${cur} is a symlink`);
    }
  }
}

export async function handleFiles(ctx: FilesContext, req: Request, url: URL): Promise<Response> {
  try {
    const { path, root, writable } = resolveFilePath(ctx, url.searchParams.get('path'));
    const c = ctx.computer;
    if (req.method === 'GET') {
      await assertNoSymlinkComponents(c, root, path);
      const st = await c.stat(path);
      if (!st) return json(404, { error: `no such file or directory: ${path}`, code: 'not_found' });
      if (st.type === 'directory') return Response.json({ type: 'directory', path, entries: await c.list(path) });
      if (st.size > MAX_FILE_BYTES) return json(413, { error: `${path} is ${st.size} bytes, over the ${MAX_FILE_BYTES} the API serves`, code: 'file_too_large' });
      const bytes = await c.readFile(path);
      return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.byteLength), 'x-file-modified-at': st.modified_at } });
    }
    if (req.method === 'PUT' || req.method === 'DELETE') {
      if (!writable) return json(403, { error: `${root} is mounted read-only`, code: 'read_only' });
      if (req.method === 'DELETE') {
        if (path === root) return json(400, { error: `${root} itself cannot be deleted; delete what is in it`, code: 'invalid_path' });
        await assertNoSymlinkComponents(c, root, posix.dirname(path));
        if (!(await c.stat(path))) return json(404, { error: `no such file or directory: ${path}`, code: 'not_found' });
        await c.remove(path);
        return json(200, { deleted: path });
      }
      const raw = await readBoundedBody(req, MAX_FILE_BYTES);
      if (raw === null) return json(413, { error: `over the ${MAX_FILE_BYTES} bytes a file may hold here`, code: 'file_too_large' });
      const body = Buffer.from(raw);
      await assertNoSymlinkComponents(c, root, path);
      const st = await c.stat(path);
      if (st?.type === 'directory') return json(409, { error: `${path} is a directory`, code: 'is_directory' });
      await c.writeFile(path, body);
      const after = await c.stat(path);
      return json(200, { type: 'file', path, size: after?.size ?? body.byteLength, modified_at: after?.modified_at });
    }
    return json(405, { error: 'GET, PUT or DELETE', code: 'method_not_allowed' });
  } catch (e: any) {
    if (e instanceof FilesError) return json(e.status, { error: e.message, code: e.code });
    if (e?.code === 'EACCES') return json(403, { error: e.message, code: 'permission_denied' });
    if (e?.code === 'ENOENT') return json(404, { error: e.message, code: 'not_found' });
    if (e?.code === 'EISDIR') return json(409, { error: e.message, code: 'is_directory' });
    throw e;
  }
}

function json(status: number, body: unknown) {
  return Response.json(body, { status });
}
