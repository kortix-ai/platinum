import { create, fromBinary, fromJson, toBinary, toJson, type DescMessage } from '@bufbuild/protobuf';
import { isOrgTombstoned } from '../../orgTombstone';
import { getOrgSuspension } from '../../orgSuspension';
import { exec } from '../core/execService';
import * as files from '../core/fileService';
import type { NeutralFileEntry } from '../core/types';
import { CompatError, getSandbox } from '../core/sandboxService';
import { verifyEnvdAccessToken } from './accessToken';
import { revalidateEnvdAuth } from './revalidate';
import {
  ListDirRequestSchema, ListDirResponseSchema, MakeDirRequestSchema, MakeDirResponseSchema,
  MoveRequestSchema, MoveResponseSchema, RemoveRequestSchema, RemoveResponseSchema,
  StatRequestSchema, StatResponseSchema,
} from './filesystem_pb';
import { StartRequestSchema, StartResponseSchema } from './process_pb';

const encoder = new TextEncoder();

function envdError(status: number, message: string): Response {
  return Response.json({ code: status, message }, { status });
}

function decodeMessage<T extends DescMessage>(schema: T, req: Request, bytes: Uint8Array) {
  const contentType = req.headers.get('content-type') ?? '';
  let payload = bytes;
  if (contentType.includes('connect+')) {
    if (bytes.length < 5) throw new CompatError(400, 'invalid Connect envelope', 'invalid_argument');
    const length = new DataView(bytes.buffer, bytes.byteOffset + 1, 4).getUint32(0);
    if (length !== bytes.length - 5) throw new CompatError(400, 'invalid Connect envelope length', 'invalid_argument');
    payload = bytes.subarray(5);
  }
  if (contentType.includes('json')) {
    return fromJson(schema, JSON.parse(new TextDecoder().decode(payload)));
  }
  return fromBinary(schema, payload);
}

function frame(payload: Uint8Array, flags = 0): Uint8Array {
  const out = new Uint8Array(payload.length + 5);
  out[0] = flags;
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, 5);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function encodeMessage<T extends DescMessage>(schema: T, value: ReturnType<typeof create<T>>, json: boolean): Uint8Array {
  return json
    ? encoder.encode(JSON.stringify(toJson(schema, value)))
    : toBinary(schema, value);
}

function unary<T extends DescMessage>(req: Request, schema: T, value: Parameters<typeof create<T>>[1]): Response {
  const json = (req.headers.get('content-type') ?? '').includes('json');
  return new Response(encodeMessage(schema, create(schema, value), json), {
    headers: { 'content-type': json ? 'application/json' : 'application/proto', 'connect-protocol-version': '1' },
  });
}

// Max epoch-ms a protobuf Timestamp can represent (year 9999). Guard against a
// missing/garbage mtime so encoding the response can never throw.
const MAX_TS_MS = 253402300799000;
function entry(path: string, value: NeutralFileEntry) {
  const ms = value.mtimeMs;
  const modifiedTime = ms == null || !Number.isFinite(ms) || ms < 0 || ms > MAX_TS_MS ? undefined : {
    seconds: BigInt(Math.floor(ms / 1000)),
    nanos: Math.floor(ms % 1000) * 1_000_000,
  };
  return {
    name: value.name,
    type: value.isDir ? 2 : 1,
    path: path === '/' ? `/${value.name}` : `${path.replace(/\/$/, '')}/${value.name}`,
    size: BigInt(value.size),
    mode: typeof value.mode === 'number' ? value.mode : Number.parseInt(value.mode || '0', 8),
    permissions: typeof value.mode === 'string' ? value.mode : value.mode.toString(8),
    owner: 'root', group: 'root', modifiedTime, metadata: {},
  };
}

// The HTTP `/files` write response is parsed by the SDK as `WriteInfo` =
// { name, type: 'file'|'dir', path }. It must be plain JSON — the protobuf
// `entry()` above carries BigInt (size / mtime seconds), which `Response.json`
// (JSON.stringify) cannot serialize, so build a JSON-safe object here instead.
function writeInfoJson(target: string): Record<string, unknown> {
  const name = target.substring(target.lastIndexOf('/') + 1) || target;
  return { name, type: 'file', path: target.startsWith('/') ? target : `/${target}` };
}

async function handleFiles(req: Request, auth: any, sandboxId: string, url: URL): Promise<Response> {
  const path = url.searchParams.get('path') ?? '';
  if (req.method === 'GET') {
    const data = await files.readFile(auth, sandboxId, path);
    const range = req.headers.get('range');
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) return envdError(416, 'invalid byte range');
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
      if (start > end || start >= data.length) return envdError(416, 'range outside file');
      return new Response(data.slice(start, end + 1), { status: 206, headers: {
        'content-type': 'application/octet-stream', 'content-range': `bytes ${start}-${end}/${data.length}`,
      }});
    }
    return new Response(data, { headers: { 'content-type': 'application/octet-stream' } });
  }
  if (req.method === 'POST') {
    const contentType = req.headers.get('content-type') ?? '';
    const written: Array<Record<string, unknown>> = [];
    if (contentType.includes('multipart/form-data')) {
      const form = await req.formData();
      for (const value of form.getAll('file')) {
        if (!(value instanceof File)) continue;
        const target = path || value.name;
        await files.writeFile(auth, sandboxId, target, new Uint8Array(await value.arrayBuffer()));
        written.push(writeInfoJson(target));
      }
    } else {
      if (!path) throw new CompatError(400, 'path required', 'invalid_argument');
      await files.writeFile(auth, sandboxId, path, new Uint8Array(await req.arrayBuffer()));
      written.push(writeInfoJson(path));
    }
    return Response.json(written);
  }
  return envdError(405, 'method not allowed');
}

async function handleFilesystemRpc(req: Request, auth: any, sandboxId: string, method: string): Promise<Response> {
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (method === 'ListDir') {
    const input = decodeMessage(ListDirRequestSchema, req, bytes);
    const values = await files.listDir(auth, sandboxId, input.path || '/');
    return unary(req, ListDirResponseSchema, { entries: values.map((v) => entry(input.path || '/', v)) });
  }
  if (method === 'Stat') {
    const input = decodeMessage(StatRequestSchema, req, bytes);
    const value = await files.stat(auth, sandboxId, input.path);
    return unary(req, StatResponseSchema, { entry: entry(input.path.substring(0, input.path.lastIndexOf('/')) || '/', value) });
  }
  if (method === 'MakeDir') {
    const input = decodeMessage(MakeDirRequestSchema, req, bytes);
    await files.mkdir(auth, sandboxId, input.path);
    const value = await files.stat(auth, sandboxId, input.path);
    return unary(req, MakeDirResponseSchema, { entry: entry(input.path.substring(0, input.path.lastIndexOf('/')) || '/', value) });
  }
  if (method === 'Remove') {
    const input = decodeMessage(RemoveRequestSchema, req, bytes);
    await files.deleteFile(auth, sandboxId, input.path, { recurse: true });
    return unary(req, RemoveResponseSchema, {});
  }
  if (method === 'Move') {
    const input = decodeMessage(MoveRequestSchema, req, bytes);
    await exec(auth, sandboxId, ['mv', '--', input.source, input.destination]);
    const value = await files.stat(auth, sandboxId, input.destination);
    return unary(req, MoveResponseSchema, { entry: entry(input.destination.substring(0, input.destination.lastIndexOf('/')) || '/', value) });
  }
  return envdError(501, `filesystem method ${method} is not implemented`);
}

// The e2b SDK submits every command as `/bin/bash -l -c <script>`. The default
// rootfs is busybox with no /bin/bash, so run the inner script under the guest's
// own `sh` instead of a literal bash that would exit 127. Non-shell argv passes
// through unchanged.
function unwrapShellCommand(argv: string[]): string | string[] {
  const [head, ...rest] = argv;
  const isShell = head === '/bin/bash' || head === 'bash' || head === '/bin/sh' || head === 'sh';
  if (isShell) {
    const ci = rest.indexOf('-c');
    if (ci >= 0 && rest[ci + 1] != null) return rest[ci + 1];
  }
  return argv;
}

async function handleProcessStart(req: Request, auth: any, sandboxId: string): Promise<Response> {
  const input = decodeMessage(StartRequestSchema, req, new Uint8Array(await req.arrayBuffer()));
  if (!input.process?.cmd) throw new CompatError(400, 'process command required', 'invalid_argument');
  const result = await exec(auth, sandboxId, unwrapShellCommand([input.process.cmd, ...input.process.args]), {
    cwd: input.process.cwd,
    env: input.process.envs,
    timeoutMs: 300_000,
  });
  const responses = [
    create(StartResponseSchema, { event: { event: { case: 'start', value: { pid: 1 } } } }),
    ...(result.stdout ? [create(StartResponseSchema, { event: { event: { case: 'data', value: { output: { case: 'stdout', value: encoder.encode(result.stdout) } } } } })] : []),
    ...(result.stderr ? [create(StartResponseSchema, { event: { event: { case: 'data', value: { output: { case: 'stderr', value: encoder.encode(result.stderr) } } } } })] : []),
    create(StartResponseSchema, { event: { event: { case: 'end', value: {
      exitCode: result.exitCode, exited: true, status: result.exitCode === 0 ? 'exited' : 'failed', error: result.error,
    } } } }),
  ];
  const json = (req.headers.get('content-type') ?? '').includes('json');
  const payload = concat([
    ...responses.map((value) => frame(encodeMessage(StartResponseSchema, value, json))),
    frame(encoder.encode('{}'), 2),
  ]);
  return new Response(payload, { headers: {
    'content-type': json ? 'application/connect+json' : 'application/connect+proto',
    'connect-protocol-version': '1',
  }});
}

export async function handleEnvdRequest(
  req: Request,
  shortId: string,
  pathPrefix = '',
): Promise<Response> {
  const auth = verifyEnvdAccessToken(req.headers.get('x-access-token'), shortId);
  if (!auth) return envdError(401, 'Invalid sandbox access token');
  // The token stays cryptographically valid for its whole TTL, but the api key
  // it embeds may have been revoked or expired since mint. Re-check against the
  // live DB so a revoked key stops working immediately. Same 401 message/shape
  // as a bad token — no oracle that distinguishes "revoked" from "forged".
  if (!(await revalidateEnvdAuth(auth))) return envdError(401, 'Invalid sandbox access token');
  // Soft-deleted org: no writes, no execution. Enforced HERE rather than at the
  // Hono mount because the canonical vendor host routes call this function
  // directly from the Bun fetch handler, and the path-based route is registered
  // before the mount middleware — neither reaches an outer gate. Reads stay
  // open so a tenant can still retrieve files while winding down.
  if (req.method !== 'GET' && req.method !== 'HEAD' && await isOrgTombstoned(auth.orgId)) {
    return envdError(410, 'this organization has been deleted');
  }
  // Suspension rides along for exactly the reasons above: this function is
  // reached both from a path route registered BEFORE the mount middleware and
  // from the canonical vendor host handler in server.ts, so an outer gate never
  // sees these requests. Without it, a frozen tenant keeps a working exec and
  // file-write channel into every sandbox it already has — which is most of
  // what a freeze is supposed to stop.
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const susp = await getOrgSuspension(auth.orgId);
    if (susp) return envdError(403, `this organization is suspended: ${susp.reason}`);
  }
  try {
    await getSandbox(auth, shortId);
    const url = new URL(req.url);
    if (pathPrefix && url.pathname.startsWith(pathPrefix)) {
      url.pathname = url.pathname.slice(pathPrefix.length) || '/';
    }
    if (url.pathname === '/health') return Response.json({ status: 'ok' });
    if (url.pathname === '/files') return await handleFiles(req, auth, shortId, url);
    const fsMatch = /\/filesystem\.Filesystem\/([A-Za-z]+)$/.exec(url.pathname);
    if (fsMatch) return await handleFilesystemRpc(req, auth, shortId, fsMatch[1]);
    if (/\/process\.Process\/Start$/.test(url.pathname)) return await handleProcessStart(req, auth, shortId);
    return envdError(501, `envd operation ${req.method} ${url.pathname} is not implemented`);
  } catch (error) {
    if (error instanceof CompatError) return envdError(error.status, error.message);
    return envdError(500, error instanceof Error ? error.message : String(error));
  }
}
