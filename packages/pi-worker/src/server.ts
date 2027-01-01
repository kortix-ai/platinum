// The worker's HTTP surface. Only the control plane calls it, with the
// session's worker token; clients reach it through /v1/sessions/:id/* there.
// On Platinum it also refuses every request from inside its own sandbox (the
// agent's commands run there), so even a command that found the token cannot
// answer its own tool confirmations.
//
//   GET  /health                   liveness, no auth (the sandbox ready check)
//   GET  /v1/state                 status, waiting event ids, last seq
//   POST /v1/events                {"events": [...]} → the persisted events, in order
//   POST /v1/sync                  {"rev"}: unless on it already, read the session's configuration again and run on it → {"applied": "now" | "when_idle"}
//   GET  /v1/events?after=&limit=  persisted events after a seq
//   GET  /v1/events/stream?after=&deltas=   SSE: replay after `after`, then live
//   GET|PUT|DELETE /v1/files?path=          the session's files (files.ts)
//   GET  /v1/logs?tail=                     the worker's log, newest last (log.ts)
//   GET  /v1/messages?before=&limit=        the session as messages, newest page first (messages.ts)
//   POST /v1/blobs, GET /v1/blobs/:id       large content by reference (blobs.ts)

import { timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import type { DeltaEvent, SessionEvent, WorkerBoot } from './protocol.ts';
import { BlobError, MAX_BLOB_BYTES } from './blobs.ts';
import { handleFiles } from './files.ts';
import type { Message } from './messages.ts';
import { ClientError, type WorkerRuntime } from './runtime.ts';

export const KEEPALIVE_MS = 15_000;
/** The reconnect delay a stream suggests to its client; sent first, so the stream opens at once behind any proxy. */
const RECONNECT_MS = 2000;
/** Messages per page by default, and at most; and about how many bytes of JSON a page holds. */
const MESSAGES_PAGE = 40;
const MESSAGES_PAGE_MAX = 200;
const MESSAGES_PAGE_BYTES = 2 * 1024 * 1024;

/** Answers kept for replay: a retried POST /v1/events with the same key gets the first answer, applied once. */
const IDEMPOTENCY_KEEP = 512;

/** Whether `ip` is one of this machine's own addresses. */
export function isLocalAddress(ip: string): boolean {
  const a = ip.replace(/^::ffff:/i, '');
  if (a === '::1' || a.startsWith('127.')) return true;
  return Object.values(networkInterfaces()).some((list) => list?.some((n) => n.address.replace(/^::ffff:/i, '') === a));
}

type PeerOf = (req: Request) => string | undefined;

export function createHandler(runtime: WorkerRuntime, token: string, opts: { refuseLocal?: boolean; reboot?: () => Promise<WorkerBoot> } = {}) {
  let syncing: Promise<unknown> = Promise.resolve();
  const answered = new Map<string, { status: number; body: unknown }>();
  const inFlight = new Map<string, Promise<{ status: number; body: unknown }>>();
  const authed = (req: Request) => {
    const got = Buffer.from(req.headers.get('authorization')?.replace(/^Bearer /i, '') ?? '');
    const want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  return async (req: Request, server?: { requestIP(r: Request): { address: string } | null } | PeerOf): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === '/health') return Response.json({ ok: true });
    if (opts.refuseLocal) {
      const peer = typeof server === 'function' ? server(req) : server?.requestIP(req)?.address;
      if (!peer || isLocalAddress(peer)) {
        runtime.logger.write('refused', { reason: 'from_inside', peer: peer ?? null, method: req.method, path: url.pathname });
        return json(403, { error: 'the worker answers the control plane only', code: 'forbidden' });
      }
    }
    if (!authed(req)) {
      runtime.logger.write('refused', { reason: 'bad_token', method: req.method, path: url.pathname });
      return json(401, { error: 'unauthorized', code: 'unauthorized' });
    }
    const t0 = Date.now();
    let res: Response;
    try { res = await route(req, url); }
    catch (e) {
      runtime.logger.error('request', e, { method: req.method, path: url.pathname });
      res = json(500, { error: String((e as any)?.message ?? e), code: 'worker_error' });
    }
    // A stream is logged when it opens; its length is the client's.
    runtime.logger.write('request', { method: req.method, path: url.pathname, status: res.status, ms: Date.now() - t0 });
    return res;
  };

  async function route(req: Request, url: URL): Promise<Response> {
    if (req.method === 'GET' && url.pathname === '/v1/messages') {
      const before = intParam(url, 'before', 0) || undefined;
      const limit = Math.min(Math.max(intParam(url, 'limit', MESSAGES_PAGE), 1), MESSAGES_PAGE_MAX);
      return Response.json({ ...runtime.messages.page(before, limit, MESSAGES_PAGE_BYTES), last_event_seq: runtime.log.lastSeq });
    }
    if (req.method === 'POST' && url.pathname === '/v1/blobs') {
      const declared = Number(req.headers.get('content-length') ?? 0);
      if (declared > MAX_BLOB_BYTES) return json(413, { error: `over the ${MAX_BLOB_BYTES} bytes a blob may hold`, code: 'blob_too_large' });
      try {
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (!bytes.byteLength) return json(400, { error: 'the body is the blob, and it is empty', code: 'invalid_request' });
        return json(201, runtime.blobs.put(bytes, req.headers.get('content-type') || 'application/octet-stream'));
      } catch (e) {
        if (e instanceof BlobError) return json(e.status, { error: e.message, code: e.code });
        throw e;
      }
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/blobs/')) {
      const got = runtime.blobs.get(decodeURIComponent(url.pathname.slice('/v1/blobs/'.length)));
      if (!got) return json(404, { error: 'no such blob in this session', code: 'blob_not_found' });
      return new Response(new Uint8Array(got.bytes), { headers: { 'content-type': got.mime_type, 'content-length': String(got.bytes.byteLength), 'cache-control': 'private, max-age=31536000, immutable' } });
    }
    if (req.method === 'GET' && url.pathname === '/v1/logs') {
      return Response.json({ lines: runtime.logger.tail(Math.min(Math.max(intParam(url, 'tail', 200), 1), 2000)) });
    }

    if (req.method === 'GET' && url.pathname === '/v1/state') {
      return Response.json({ status: runtime.status, pending_event_ids: runtime.pendingEventIds, last_seq: runtime.log.lastSeq });
    }
    if (req.method === 'POST' && url.pathname === '/v1/sync') {
      if (!opts.reboot) return json(404, { error: 'no such route', code: 'not_found' });
      // One at a time, each reading after the last is done: whatever order two
      // changes are announced in, the worker ends on the newest.
      const body: any = await req.json().catch(() => null);
      const mine = syncing.catch(() => {}).then(async () => (runtime.onRev(body?.rev) ? 'now' : runtime.reconfigure(await opts.reboot!())));
      syncing = mine;
      try { return json(200, { applied: await mine }); }
      catch (e) {
        if (e instanceof ClientError) return json(409, { error: e.message, code: e.code });
        throw e;
      }
    }
    if (req.method === 'POST' && url.pathname === '/v1/events') {
      const body: any = await req.json().catch(() => null);
      if (!body || !Array.isArray(body.events) || body.events.length === 0 || body.events.length > 50) {
        return json(400, { error: 'body must be {"events": [...]} with 1 to 50 events', code: 'invalid_request' });
      }
      const key = req.headers.get('idempotency-key');
      if (key && answered.has(key)) { const a = answered.get(key)!; return json(a.status, a.body); }
      if (key && inFlight.has(key)) { const a = await inFlight.get(key)!; return json(a.status, a.body); }
      const work = (async () => {
        try {
          return { status: 200, body: { data: await runtime.handle(body.events) } };
        } catch (e: any) {
          if (e instanceof ClientError) return { status: e.code === 'not_waiting' || e.code === 'config_refused' ? 409 : 400, body: { error: e.message, code: e.code } };
          runtime.logger.error('events', e);
          return { status: 500, body: { error: String(e?.message ?? e), code: 'worker_error' } };
        }
      })();
      if (key) inFlight.set(key, work);
      const a = await work;
      if (key) {
        inFlight.delete(key);
        answered.set(key, a);
        if (answered.size > IDEMPOTENCY_KEEP) answered.delete(answered.keys().next().value!);
      }
      return json(a.status, a.body);
    }
    if (req.method === 'GET' && url.pathname === '/v1/events') {
      const limit = Math.min(Math.max(intParam(url, 'limit', 100), 1), 1000);
      const types = url.searchParams.get('types')?.split(',').filter(Boolean);
      const last = runtime.log.lastSeq;
      if (url.searchParams.get('order') === 'desc') {
        // Newest first: the page before `before` (default: the end), still in seq order.
        const before = intParam(url, 'before', 0) || last + 1;
        const out: SessionEvent[] = [];
        let i = Math.min(before - 1, last);
        for (; i >= 1 && out.length < limit; i--) {
          const e = runtime.log.list(i - 1, 1)[0];
          if (!types || types.includes(e.type)) out.push(e);
        }
        out.reverse();
        return Response.json({ data: out, has_more: i >= 1, last_seq: last });
      }
      const after = intParam(url, 'after', 0);
      if (!types) {
        const data = runtime.log.list(after, limit);
        return Response.json({ data, has_more: (data.at(-1)?.seq ?? after) < last, last_seq: last });
      }
      const data: SessionEvent[] = [];
      let seq = after;
      for (const e of runtime.log.list(after, Number.MAX_SAFE_INTEGER)) {
        seq = e.seq;
        if (types.includes(e.type)) data.push(e);
        if (data.length >= limit) break;
      }
      return Response.json({ data, has_more: seq < last, last_seq: last });
    }
    if (url.pathname === '/v1/files') {
      const files = runtime.files;
      if (!files) return json(409, { error: 'this session has no computer', code: 'no_computer' });
      return handleFiles(files, req, url);
    }
    if (req.method === 'GET' && url.pathname === '/v1/events/stream') {
      const deltas = url.searchParams.get('deltas') === 'true';
      if (url.searchParams.get('view') === 'messages') return messageStream(runtime, intParam(url, 'after', 0), deltas, req.signal);
      return stream(runtime, intParam(url, 'after', 0), deltas, req.signal);
    }
    return json(404, { error: 'no such route', code: 'not_found' });
  }
}

function stream(runtime: WorkerRuntime, after: number, deltas: boolean, signal: AbortSignal): Response {
  const enc = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      // First, at once: a proxy that holds a response until its body starts
      // (Platinum's edge does) would otherwise hold an empty stream's headers
      // until the first keepalive. `retry:` is SSE's reconnect hint.
      ctrl.enqueue(enc.encode(`retry: ${RECONNECT_MS}\n\n`));
      const send = (e: SessionEvent | DeltaEvent) => {
        const id = 'seq' in e ? `id: ${e.seq}\n` : '';
        try { ctrl.enqueue(enc.encode(`${id}event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)); } catch { cleanup(); }
      };
      // Subscribe before the replay so nothing appended in between is missed;
      // anything at or below the replay's last seq is then skipped.
      let replayedTo = after;
      const live: (SessionEvent | DeltaEvent)[] = [];
      let replaying = true;
      const unsubscribe = runtime.log.subscribe((e) => {
        if (replaying) { live.push(e); return; }
        if ('seq' in e && e.seq <= replayedTo) return;
        if (!('seq' in e) && !deltas) return;
        send(e);
      });
      for (const e of runtime.log.list(after, Number.MAX_SAFE_INTEGER)) { send(e); replayedTo = e.seq; }
      replaying = false;
      for (const e of live) {
        if ('seq' in e ? e.seq > replayedTo : deltas) send(e);
      }
      const keepalive = setInterval(() => { try { ctrl.enqueue(enc.encode(': keepalive\n\n')); } catch { cleanup(); } }, KEEPALIVE_MS);
      cleanup = () => { clearInterval(keepalive); unsubscribe(); try { ctrl.close(); } catch { /* closed */ } };
      signal.addEventListener('abort', () => cleanup(), { once: true });
    },
    cancel() { cleanup(); },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' } });
}

/**
 * The session as whole messages: each frame is a message as it is now, with
 * `id:` its rev (the seq of the last event that changed it). On connect, every
 * message changed after `after` (a rev) is sent, oldest change first; then
 * each change as it happens. Resuming from the last id received misses
 * nothing, since a message is re-sent whenever it changes.
 */
function messageStream(runtime: WorkerRuntime, after: number, deltas: boolean, signal: AbortSignal): Response {
  const enc = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const frame = (s: string) => { try { ctrl.enqueue(enc.encode(s)); } catch { cleanup(); } };
      frame(`retry: ${RECONNECT_MS}\n\n`);
      const send = (m: Message) => frame(`id: ${m.rev}\nevent: message\ndata: ${JSON.stringify(m)}\n\n`);
      let sentTo = after;
      const pending: Message[] = [];
      let replaying = true;
      const off = runtime.messages.subscribe((m) => {
        if (replaying) { pending.push(m); return; }
        if (m.rev > sentTo) { sentTo = m.rev; send(m); }
      });
      const offDelta = deltas ? runtime.log.subscribe((e) => {
        if (!('seq' in e)) frame(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      }) : () => {};
      for (const m of runtime.messages.changedSince(after).sort((a, b) => a.rev - b.rev)) { send(m); sentTo = Math.max(sentTo, m.rev); }
      replaying = false;
      for (const m of pending) if (m.rev > sentTo) { sentTo = m.rev; send(m); }
      const keepalive = setInterval(() => frame(': keepalive\n\n'), KEEPALIVE_MS);
      cleanup = () => { clearInterval(keepalive); off(); offDelta(); try { ctrl.close(); } catch { /* closed */ } };
      signal.addEventListener('abort', () => cleanup(), { once: true });
    },
    cancel() { cleanup(); },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' } });
}

function intParam(url: URL, name: string, dflt: number): number {
  const v = Number(url.searchParams.get(name) ?? dflt);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : dflt;
}

function json(status: number, body: unknown) {
  return Response.json(body, { status });
}
