import { create, fromBinary, fromJson, toBinary, toJson, type DescMessage } from '@bufbuild/protobuf';
import { isOrgTombstoned } from '../../orgTombstone';
import { getOrgSuspension } from '../../orgSuspension';
import { exec } from '../core/execService';
import { MAX_EXEC_TIMEOUT_MS } from '../../api/sandboxes';
import * as files from '../core/fileService';
import * as procs from '../core/processService';
import { ProcsUnsupportedError, type NeutralProc } from '../core/processService';
import type { AuthCtx, NeutralFileEntry } from '../core/types';
import { CompatError, getSandbox } from '../core/sandboxService';
import { readRpcBody, withAdmittedBody } from '../core/uploadBody';
import { verifyEnvdAccessToken } from './accessToken';
import { revalidateEnvdAuth } from './revalidate';
import {
  ListDirRequestSchema, ListDirResponseSchema, MakeDirRequestSchema, MakeDirResponseSchema,
  MoveRequestSchema, MoveResponseSchema, RemoveRequestSchema, RemoveResponseSchema,
  StatRequestSchema, StatResponseSchema,
} from './filesystem_pb';
import {
  CloseStdinRequestSchema, CloseStdinResponseSchema,
  ConnectRequestSchema, ConnectResponseSchema,
  ListRequestSchema, ListResponseSchema,
  SendInputRequestSchema, SendInputResponseSchema,
  SendSignalRequestSchema, SendSignalResponseSchema,
  Signal, StartRequestSchema, StartResponseSchema,
  StreamInputRequestSchema, StreamInputResponseSchema,
  UpdateRequestSchema, UpdateResponseSchema,
  type ProcessSelector,
} from './process_pb';

const encoder = new TextEncoder();

// `?wait=1` deliberately trades streaming for one buffered response, but that
// must not turn a chatty command into an unbounded control-plane allocation.
// One MiB keeps the compatibility escape hatch useful without making hundreds
// of concurrent buffered commands a multi-gigabyte CP allocation. Larger output
// must use the normal streaming response.
const MAX_BUFFERED_CONNECT_BYTES = 1024 * 1024;
const MAX_PROCESS_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PROCESS_TIMEOUT_MS = 300_000;

function envdError(status: number, message: string): Response {
  return Response.json({ code: status, message }, { status });
}

// Decode one already-de-enveloped message. The codec is chosen by content-type
// exactly as the Connect spec says: `application/connect+json` and
// `application/json` both mean JSON, everything else means binary protobuf.
function decodePayload<T extends DescMessage>(schema: T, req: Request, payload: Uint8Array) {
  if ((req.headers.get('content-type') ?? '').includes('json')) {
    return fromJson(schema, JSON.parse(new TextDecoder().decode(payload)));
  }
  return fromBinary(schema, payload);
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
  return decodePayload(schema, req, payload);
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
    // Buffered under a body-budget lease (core/uploadBody.ts), as a native upload is.
    if (contentType.includes('multipart/form-data')) {
      await withAdmittedBody(req, 3, async (bytes) => {
        const form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData();
        for (const value of form.getAll('file')) {
          if (!(value instanceof File)) continue;
          const target = path || value.name;
          await files.writeFile(auth, sandboxId, target, new Uint8Array(await value.arrayBuffer()));
          written.push(writeInfoJson(target));
        }
      });
    } else {
      if (!path) throw new CompatError(400, 'path required', 'invalid_argument');
      await withAdmittedBody(req, 1, (bytes) => files.writeFile(auth, sandboxId, path, bytes));
      written.push(writeInfoJson(path));
    }
    return Response.json(written);
  }
  return envdError(405, 'method not allowed');
}

async function handleFilesystemRpc(req: Request, auth: any, sandboxId: string, method: string): Promise<Response> {
  const bytes = await readRpcBody(req);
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

// ── process RPCs ────────────────────────────────────────────────────────────
//
// Eight RPCs on one service, all of them Connect-framed, all of them served on
// top of MANAGED processes (core/processService.ts → native /:id/processes →
// the guest's proc_* verbs). Before those existed, only Start was implemented
// and it could not do what its own wire shape promises: it ran the command to
// completion through /exec — which SIGKILLs the process group when the RPC
// returns — then emitted `start` (with a hardcoded pid 1), every output frame,
// and `end` in a single burst. So a background command was really a foreground
// one, its pid addressed nothing, output arrived only after the process was
// already dead, and Connect/SendInput/SendSignal/CloseStdin/Update had nothing
// to address at all: they 501'd at the catch-all.
//
// The framing below is unchanged and deliberately so: getting a Connect
// envelope wrong does not fail loudly, it makes a vendor client hang or decode
// garbage. Streaming RPCs (Start, Connect) write `frame(message)` per event and
// close with the flags=2 end-of-stream frame; unary RPCs answer with a bare
// message via unary() exactly as the filesystem RPCs do.

// Vendor selectors address a process by PID (or tag); the platform keys on the
// guest's opaque handle. `tag` has no representation in the guest's registry —
// proc_start takes no tag and proc_list returns none — so a tagged Start
// remembers the mapping here, in the CP process that served it.
//
// This is deliberately a cache and not a store: a tag resolved by a different CP
// instance, or after a restart, misses and answers a clean 404 rather than
// something wrong. It is safe to key on the HANDLE (never the pid): handles are
// unique per agent boot and never recycled, so a stale entry resolves to a
// garbage-collected process and 404s, whereas a stale pid could resolve to an
// unrelated process that inherited the number.
const TAG_CACHE_MAX = 1024;
const tagHandles = new Map<string, string>();
const tagKey = (sandboxId: string, tag: string) => `${sandboxId.toLowerCase()}\u0000${tag}`;

function rememberTag(sandboxId: string, tag: string, handle: string): void {
  const key = tagKey(sandboxId, tag);
  // Insertion-ordered eviction: the map is bounded so a client that mints a
  // fresh tag per command cannot grow it without limit.
  if (!tagHandles.has(key) && tagHandles.size >= TAG_CACHE_MAX) {
    const oldest = tagHandles.keys().next().value;
    if (oldest !== undefined) tagHandles.delete(oldest);
  }
  tagHandles.set(key, handle);
}

/** Resolve a vendor selector to a live registry record.
 *
 *  Always re-reads the registry: it is the only place that knows whether the
 *  process is still running, whether it is a PTY (which decides how its output
 *  is framed), and — for a pid — which handle it currently belongs to. */
async function selectProcess(auth: AuthCtx, sandboxId: string, sel: ProcessSelector | undefined): Promise<NeutralProc> {
  if (sel?.selector.case === 'pid') {
    return await procs.findByPid(auth, sandboxId, sel.selector.value);
  }
  if (sel?.selector.case === 'tag') {
    const tag = sel.selector.value;
    const handle = tagHandles.get(tagKey(sandboxId, tag));
    if (handle) {
      const found = (await procs.listProcesses(auth, sandboxId)).find((p) => p.handle === handle);
      if (found) return found;
    }
    throw new CompatError(404, `no process tagged '${tag}' in this sandbox`, 'not_found');
  }
  throw new CompatError(400, 'process selector required (pid or tag)', 'invalid_argument');
}

// Connect's own error codes. The status is the one the neutral layer already
// decided; this only names it in the vocabulary a generated Connect client
// sorts on, so `unimplemented` stays distinguishable from `internal` and a
// stopped sandbox reads as a precondition rather than a crash.
function connectCode(status: number): string {
  if (status === 400) return 'invalid_argument';
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 409) return 'failed_precondition';
  if (status === 410) return 'not_found';
  if (status === 413 || status === 429) return 'resource_exhausted';
  if (status === 501) return 'unimplemented';
  if (status === 504) return 'deadline_exceeded';
  return 'internal';
}

// The end-of-stream frame (flags=2) is JSON in BOTH codecs — that is what the
// Connect spec says, and it is the only way to report a failure that happened
// after the 200 was already committed. An empty `{}` is a clean end.
function endStreamFrame(error?: unknown): Uint8Array {
  if (error === undefined) return frame(encoder.encode('{}'), 2);
  const status = error instanceof CompatError ? error.status : 500;
  const message = error instanceof Error ? error.message : String(error);
  return frame(encoder.encode(JSON.stringify({ error: { code: connectCode(status), message } })), 2);
}

/** Serve a server-streaming RPC from an async iterable of message inits.
 *
 *  Frames are written as they are produced, which is the entire point: the old
 *  Start buffered the whole run and emitted it at once, so a caller watching a
 *  build saw nothing for minutes and a caller running a server saw nothing ever.
 *
 *  `buffered` reproduces exactly that old shape — one Response body carrying
 *  every frame — for an intermediary that cannot do chunked transfer. It is an
 *  opt-in escape hatch (`?wait=1`), never the default, and the bytes it emits
 *  are byte-identical to what the streaming path writes over time. */
function connectStream<T extends DescMessage>(
  req: Request, schema: T,
  messages: AsyncIterable<Parameters<typeof create<T>>[1]>,
  buffered = false,
): Response | Promise<Response> {
  const json = (req.headers.get('content-type') ?? '').includes('json');
  const headers = {
    'content-type': json ? 'application/connect+json' : 'application/connect+proto',
    'connect-protocol-version': '1',
  };
  const encodeOne = (value: Parameters<typeof create<T>>[1]) =>
    frame(encodeMessage(schema, create(schema, value), json));

  if (buffered) {
    return (async () => {
      const parts: Uint8Array[] = [];
      let total = 0;
      try {
        for await (const value of messages) {
          const part = encodeOne(value);
          total += part.length;
          if (total > MAX_BUFFERED_CONNECT_BYTES) {
            return envdError(413,
              `buffered Connect response exceeded ${MAX_BUFFERED_CONNECT_BYTES} bytes; remove ?wait=1 and consume the streaming response`);
          }
          parts.push(part);
        }
        const end = endStreamFrame();
        if (total + end.length > MAX_BUFFERED_CONNECT_BYTES) {
          return envdError(413,
            `buffered Connect response exceeded ${MAX_BUFFERED_CONNECT_BYTES} bytes; remove ?wait=1 and consume the streaming response`);
        }
        parts.push(end);
      } catch (e) {
        parts.push(endStreamFrame(e));
      }
      return new Response(concat(parts), { headers });
    })();
  }

  const iterator = messages[Symbol.asyncIterator]();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          controller.enqueue(endStreamFrame());
          controller.close();
          return;
        }
        controller.enqueue(encodeOne(next.value));
      } catch (e) {
        // The status is spent — the client was told 200 the moment the headers
        // went out — so the failure has to travel in the end frame instead.
        controller.enqueue(endStreamFrame(e));
        controller.close();
      }
    },
    // The client hung up. Returning the generator runs its `finally`, which is
    // what stops the poll loop behind it; without this a closed vendor stream
    // would keep costing one RPC per interval for the life of the process.
    cancel() { void iterator.return?.(undefined); },
  });
  return new Response(stream, { headers });
}

// Connect carries the caller's RPC deadline in this header. The E2B SDK sends
// its command timeout here for BOTH foreground and background starts. Raw and
// older clients that omit it retain the old route's 300 s safety deadline;
// background callers that want an unbounded server explicitly send 0. The
// deadline belongs to the managed process, not to this HTTP connection, so a
// dropped response does not leak a forever-process and a reconnect still works.
function processTimeoutMs(req: Request): number {
  const raw = req.headers.get('connect-timeout-ms');
  if (raw == null || raw === '') return DEFAULT_PROCESS_TIMEOUT_MS;
  if (!/^\d+$/.test(raw)) throw new CompatError(400, 'Connect-Timeout-Ms must be a non-negative integer', 'invalid_argument');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > MAX_PROCESS_TIMEOUT_MS) {
    throw new CompatError(400, `Connect-Timeout-Ms must be between 0 and ${MAX_PROCESS_TIMEOUT_MS}`, 'invalid_argument');
  }
  return value;
}

// ProcessEvent constructors. Wrapped rather than inlined because all four are
// nested three levels deep (`{event:{event:{case,value}}}`) and a `case` typo
// there encodes a message with no event at all — which a client reads as an
// empty frame rather than as an error.
const startEvent = (pid: number) => ({ event: { event: { case: 'start' as const, value: { pid } } } });
const dataEvent = (output: 'stdout' | 'stderr' | 'pty', value: Uint8Array) =>
  ({ event: { event: { case: 'data' as const, value: { output: { case: output, value } } } } });
const keepaliveEvent = () => ({ event: { event: { case: 'keepalive' as const, value: {} } } });
const endEvent = (exitCode: number, error?: string) => ({
  event: { event: { case: 'end' as const, value: {
    exitCode, exited: true, status: exitCode === 0 ? 'exited' : 'failed', error,
  } } },
});

// A stream cut short by the duration cap is not an exit: the process is still
// running and still readable through Connect. Saying so in an error frame is
// the only honest option — an `end` event would tell the client the process
// finished with whatever exit code we invented for it.
class StreamCapReached extends CompatError {
  constructor(handle: string) {
    super(504, `output stream duration cap reached — the process is still running; reattach with Connect (handle ${handle})`, 'stream_cap');
  }
}

/** The shared Start/Connect event stream: `start`, then the process's output as
 *  it appears, then `end`.
 *
 *  PTY-mode output is framed as `pty` rather than `stdout`, because that is the
 *  field the vendor's terminal client reads; the guest merges both streams onto
 *  stdout in PTY mode, so nothing is lost by the rename (and a stray stderr byte
 *  is still forwarded rather than dropped). */
async function* processEventStream(
  auth: AuthCtx, sandboxId: string, proc: { handle: string; pid: number; pty: boolean },
  opts: { stdoutOffset?: number; stderrOffset?: number; signal?: AbortSignal } = {},
) {
  yield startEvent(proc.pid);
  for await (const ev of procs.tailProcess(auth, sandboxId, proc.handle, {
    ...opts,
    // Vendor clients sit behind the same proxies everything else does; a
    // keepalive event (a real message, which this protocol has, rather than an
    // SSE comment) keeps an idle server's stream from being reaped at 60s.
    keepaliveMs: 15_000,
  })) {
    if (ev.type === 'stdout') yield dataEvent(proc.pty ? 'pty' : 'stdout', ev.data);
    else if (ev.type === 'stderr') yield dataEvent(proc.pty ? 'pty' : 'stderr', ev.data);
    else if (ev.type === 'keepalive') yield keepaliveEvent();
    else if (ev.type === 'exit') yield endEvent(ev.exitCode, ev.timedOut ? 'process timed out' : undefined);
    else if (ev.type === 'end') throw new StreamCapReached(proc.handle);
    else if (ev.type === 'error') throw new CompatError(502, ev.message, 'guest_error');
  }
}

// The pre-managed-process Start, kept verbatim as the degradation path for a
// guest whose agent has no proc_* verbs (an older template that has not been
// rebuilt). It runs the command to completion through /exec and emits every
// frame at once, with the same hardcoded pid 1 — wrong, but it is what this
// endpoint has always done, and the alternative for those sandboxes is a 501 on
// a call that used to work. Never reached on a current guest.
async function legacyProcessStart(req: Request, auth: AuthCtx, sandboxId: string, input: { process?: { cmd: string; args: string[]; envs: Record<string, string>; cwd?: string } }): Promise<Response> {
  const result = await exec(auth, sandboxId, unwrapShellCommand([input.process!.cmd, ...input.process!.args]), {
    cwd: input.process!.cwd,
    env: input.process!.envs,
    // /exec holds the HTTP request open for the whole command, so this path is
    // bounded by what the edge will wait for, not by the 300s a managed process
    // gets. 300s here only ever produced an edge error page.
    timeoutMs: MAX_EXEC_TIMEOUT_MS,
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

async function handleProcessStart(req: Request, auth: AuthCtx, sandboxId: string, url: URL): Promise<Response> {
  const input = decodeMessage(StartRequestSchema, req, await readRpcBody(req));
  if (!input.process?.cmd) throw new CompatError(400, 'process command required', 'invalid_argument');

  // The vendor SDK submits every command as `/bin/bash -l -c <script>`; the
  // default rootfs is busybox with no bash, so the inner script is unwrapped
  // and the native route wraps it in the guest's own `sh -c`. Non-shell argv
  // passes through as argv, untouched.
  const cmd = unwrapShellCommand([input.process.cmd, ...input.process.args]);
  const pty = input.pty != null;
  const size = input.pty?.size;

  let started: { handle: string; pid: number; pty: boolean };
  try {
    started = await procs.startProcess(auth, sandboxId, {
      cmd,
      cwd: input.process.cwd,
      env: input.process.envs,
      ...(pty ? { pty: true } : {}),
      ...(pty && size?.cols ? { cols: size.cols } : {}),
      ...(pty && size?.rows ? { rows: size.rows } : {}),
      // The SDK's RPC deadline is also the process deadline. It survives a
      // disconnected Start response, unlike a request-scoped abort, and a
      // background caller can still request 0 explicitly for no deadline.
      timeoutMs: processTimeoutMs(req),
    });
  } catch (e) {
    if (e instanceof ProcsUnsupportedError) return await legacyProcessStart(req, auth, sandboxId, input);
    throw e;
  }
  if (input.tag) rememberTag(sandboxId, input.tag, started.handle);

  return connectStream(
    req, StartResponseSchema,
    processEventStream(auth, sandboxId, { ...started, pty }, { signal: req.signal }),
    url.searchParams.get('wait') === '1',
  );
}

// Reattach to a process this connection did not start and replay from the
// beginning of what the ring still holds. This is what makes a dropped Start
// stream recoverable, and it is why a cancelled Start must NOT kill its process.
async function handleProcessConnect(req: Request, auth: AuthCtx, sandboxId: string, url: URL): Promise<Response> {
  const input = decodeMessage(ConnectRequestSchema, req, await readRpcBody(req));
  const proc = await selectProcess(auth, sandboxId, input.process);
  return connectStream(
    req, ConnectResponseSchema,
    // Offset 0 = "everything still buffered". The vendor's ConnectRequest has
    // no offset field, so a client that needs exact resumption uses the native
    // /processes/:handle/logs endpoint, which does.
    processEventStream(auth, sandboxId, proc, { signal: req.signal }),
    url.searchParams.get('wait') === '1',
  );
}

// Client-streaming stdin. The request body is a sequence of Connect frames:
// a `start` event naming the process, then `data` events carrying bytes.
const MAX_REQUEST_FRAME_BYTES = 4 * 1024 * 1024;

async function* readRequestFrames(req: Request): AsyncGenerator<Uint8Array> {
  if (!req.body) return;
  const reader = req.body.getReader();
  let buf: Uint8Array = new Uint8Array(0);
  for (;;) {
    const { value, done } = await reader.read();
    if (value?.length) buf = concat([buf, value]);
    for (;;) {
      if (buf.length < 5) break;
      const length = new DataView(buf.buffer, buf.byteOffset + 1, 4).getUint32(0);
      // A length prefix is a promise about bytes that have not arrived yet, so
      // it is refused before it can be used to make us buffer indefinitely.
      if (length > MAX_REQUEST_FRAME_BYTES) {
        throw new CompatError(400, `Connect frame of ${length} bytes exceeds the ${MAX_REQUEST_FRAME_BYTES}-byte limit`, 'invalid_argument');
      }
      if (buf.length < 5 + length) break;
      yield buf.subarray(5, 5 + length);
      buf = buf.subarray(5 + length);
    }
    if (done) break;
  }
}

function inputBytes(input: { input: { case?: string; value?: Uint8Array } } | undefined): Uint8Array {
  const value = input?.input?.value;
  if (!input?.input?.case || value == null) {
    throw new CompatError(400, 'process input required (stdin or pty)', 'invalid_argument');
  }
  return value;
}

async function handleStreamInput(req: Request, auth: AuthCtx, sandboxId: string): Promise<Response> {
  let handle: string | null = null;
  for await (const payload of readRequestFrames(req)) {
    const msg = decodePayload(StreamInputRequestSchema, req, payload);
    if (msg.event.case === 'start') {
      handle = (await selectProcess(auth, sandboxId, msg.event.value.process)).handle;
      continue;
    }
    if (msg.event.case === 'keepalive') continue;
    if (msg.event.case === 'data') {
      // Ordering is the whole reason this RPC is client-streaming, so each
      // write is awaited before the next frame is read. Batching them would
      // reorder keystrokes on a PTY.
      if (!handle) throw new CompatError(400, 'StreamInput data arrived before its start event', 'invalid_argument');
      await procs.writeProcessStdin(auth, sandboxId, handle, inputBytes(msg.event.value.input));
    }
  }
  if (!handle) throw new CompatError(400, 'StreamInput requires a start event naming the process', 'invalid_argument');
  const json = (req.headers.get('content-type') ?? '').includes('json');
  // Client-streaming answers are framed like a server stream of exactly one
  // message, end frame included — NOT like a unary reply.
  return new Response(concat([
    frame(encodeMessage(StreamInputResponseSchema, create(StreamInputResponseSchema, {}), json)),
    endStreamFrame(),
  ]), { headers: {
    'content-type': json ? 'application/connect+json' : 'application/connect+proto',
    'connect-protocol-version': '1',
  }});
}

// The vendor enum carries only SIGTERM/SIGKILL today; both are forwarded as the
// numbers the guest takes. UNSPECIFIED is refused rather than defaulted — the
// caller asking to signal a process without saying which signal is a bug in
// their code, and picking one for them could kill something they meant to poke.
function signalNumber(signal: Signal): number {
  if (signal === Signal.SIGTERM) return 15;
  if (signal === Signal.SIGKILL) return 9;
  throw new CompatError(400, 'signal required (SIGTERM or SIGKILL)', 'invalid_argument');
}

async function handleProcessRpc(req: Request, auth: AuthCtx, sandboxId: string, method: string, url: URL): Promise<Response> {
  if (method === 'Start')  return await handleProcessStart(req, auth, sandboxId, url);
  if (method === 'Connect') return await handleProcessConnect(req, auth, sandboxId, url);
  if (method === 'StreamInput') return await handleStreamInput(req, auth, sandboxId);

  if (method === 'List') {
    // ListRequest is an empty message, so decoding it only validates the
    // envelope — and an empty body is legal here (a Connect GET carries its
    // message in the query string, and some clients send no body at all for a
    // request with no fields). Parsing '' as JSON would be a 500 for a
    // perfectly well-formed call.
    const raw = await readRpcBody(req);
    if (raw.length) decodeMessage(ListRequestSchema, req, raw);
    let running: NeutralProc[];
    try {
      // Exited-but-retained records are filtered out here: the vendor's
      // ProcessInfo has no notion of a finished process, so returning one would
      // show a client a process it can neither signal nor read to completion.
      running = (await procs.listProcesses(auth, sandboxId)).filter((p) => p.running);
    } catch (e) {
      // An agent with no registry has no processes. That is a true answer, and
      // a truer one than 501 for a client that is only asking what is running.
      if (!(e instanceof ProcsUnsupportedError)) throw e;
      running = [];
    }
    const byHandle = new Map<string, string>();
    for (const [key, handle] of tagHandles) {
      if (key.startsWith(`${sandboxId.toLowerCase()}\u0000`)) byHandle.set(handle, key.slice(sandboxId.length + 1));
    }
    return unary(req, ListResponseSchema, {
      processes: running.map((p) => ({
        pid: p.pid,
        // cmd/args are split back apart the way the vendor models them: argv[0]
        // is the command, the rest are its arguments. envs/cwd are not reported
        // by the guest's registry, so they are left at their zero values rather
        // than echoed back as something this server does not actually know.
        config: { cmd: p.cmd[0] ?? '', args: p.cmd.slice(1), envs: {} },
        ...(byHandle.has(p.handle) ? { tag: byHandle.get(p.handle) } : {}),
      })),
    });
  }

  if (method === 'SendInput') {
    const input = decodeMessage(SendInputRequestSchema, req, await readRpcBody(req));
    const proc = await selectProcess(auth, sandboxId, input.process);
    await procs.writeProcessStdin(auth, sandboxId, proc.handle, inputBytes(input.input));
    return unary(req, SendInputResponseSchema, {});
  }

  if (method === 'SendSignal') {
    const input = decodeMessage(SendSignalRequestSchema, req, await readRpcBody(req));
    const proc = await selectProcess(auth, sandboxId, input.process);
    // `group` is left unset so the guest's own default (the whole process
    // group) applies: signalling only the direct child leaves a shell's real
    // work running and reparented, which is the bug this RPC exists to avoid.
    await procs.signalProcess(auth, sandboxId, proc.handle, signalNumber(input.signal));
    return unary(req, SendSignalResponseSchema, {});
  }

  if (method === 'CloseStdin') {
    const input = decodeMessage(CloseStdinRequestSchema, req, await readRpcBody(req));
    const proc = await selectProcess(auth, sandboxId, input.process);
    // Empty write + close: the only way to make an EOF-terminated reader
    // (sort, cat, a REPL fed a script) finish.
    await procs.writeProcessStdin(auth, sandboxId, proc.handle, new Uint8Array(0), true);
    return unary(req, CloseStdinResponseSchema, {});
  }

  if (method === 'Update') {
    const input = decodeMessage(UpdateRequestSchema, req, await readRpcBody(req));
    const proc = await selectProcess(auth, sandboxId, input.process);
    const size = input.pty?.size;
    // Update is a general "change this process" RPC whose only populated field
    // in the current schema is the PTY size. Anything else is refused as
    // unimplemented rather than silently accepted: answering 200 to a request
    // that changed nothing is the worst of the three options.
    if (!size) {
      throw new CompatError(501, 'Update supports only a PTY size change; no other field is actionable on this server', 'unsupported_feature');
    }
    if (!size.cols || !size.rows) {
      throw new CompatError(400, 'pty size requires both cols and rows', 'invalid_argument');
    }
    await procs.resizeProcess(auth, sandboxId, proc.handle, size.cols, size.rows);
    return unary(req, UpdateResponseSchema, {});
  }

  return envdError(501, `process method ${method} is not implemented`);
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
    const procMatch = /\/process\.Process\/([A-Za-z]+)$/.exec(url.pathname);
    if (procMatch) return await handleProcessRpc(req, auth, shortId, procMatch[1], url);
    return envdError(501, `envd operation ${req.method} ${url.pathname} is not implemented`);
  } catch (error) {
    if (error instanceof CompatError) return envdError(error.status, error.message);
    return envdError(500, error instanceof Error ? error.message : String(error));
  }
}
