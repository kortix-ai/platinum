// Kortix's opaque provider relay. Placement and host binding are read afresh on
// every call; neither this process nor a host registration is binding authority.
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { z } from 'zod';
import type { AuthCtx } from './auth';
import { scopeAllows } from './scopes';
import { rateAllow } from './rateLimit';
import { createProxyAdmission } from '../../edge/src/clientAdmission';
import { releaseOnSettle, setServerRequestTimeout, disableRelayServerTimeout } from './responseStream';

export const RELAY_BODY_MAX = 1024 ** 3;
export const RELAY_HEADER_MAX = 128 * 1024;
export const RELAY_META_MAX = 65536;
const HEADER_MS = 30_000;
const IDLE_MS = 600_000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const Generation = z.string().regex(/^[1-9][0-9]{0,19}$/).refine((s) => BigInt(s) <= 18446744073709551615n);
const Identity = z.object({ v: z.literal(1), agent_instance_id: z.string().regex(ID), generation: Generation }).strict();
const Binding = Identity.extend({ sandbox_id: z.string().regex(ID) });
type Binding = z.infer<typeof Binding>;
export type RelaySnapshot = { id: string; orgId: string; hostId: string | null; state: string; deleted: string | null; lifecycle: string | null; runtime: string | null };
type RelayConfig = { origin: string; token: string; orgs: Set<string> };
export type RelayDependencies = {
  snapshot(id: string): Promise<RelaySnapshot | null>;
  readBinding(hostId: string, sandboxId: string, signal: AbortSignal): Promise<unknown>;
  config(): RelayConfig | null;
  forward(url: string, init: RequestInit): Promise<Response>;
};

export function relayConfig(env: Record<string, string | undefined> = process.env): RelayConfig | null {
  const origin = env.PT_KORTIX_RELAY_ORIGIN;
  const token = env.PLATINUM_SECRET_RELAY_TOKEN;
  if ((origin !== 'https://dev-api.kortix.com' && origin !== 'https://api.kortix.com') || !token || /[\s\x00-\x1f\x7f]/.test(token)) return null;
  const orgs = new Set((env.PT_KORTIX_RELAY_ORGS ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  return orgs.size ? { origin, token, orgs } : null;
}

const requestHeaders = ['content-type', 'x-kortix-relay', 'x-kortix-relay-meta', 'x-kortix-relay-probe', 'x-kortix-session-token', 'x-kortix-workspace-id', 'x-kortix-secret-identifier'];
const responseHeaders = ['content-type', 'retry-after', 'x-kortix-relay-status', 'x-kortix-relay-error', 'x-kortix-relay'];
const error = (status: number, code: string) => Response.json({ error: code, code }, { status, headers: { 'cache-control': 'no-store' } });
function headerFits(headers: Headers): boolean {
  let bytes = 0;
  for (const [k, v] of headers) bytes += Buffer.byteLength(k) + Buffer.byteLength(v) + 4;
  return bytes + 2 <= RELAY_HEADER_MAX && Buffer.byteLength(headers.get('x-kortix-relay-meta') ?? '') <= RELAY_META_MAX;
}
const allowedHeaders = (source: Headers, allow: string[]) => {
  const headers = new Headers();
  for (const key of allow) { const value = source.get(key); if (value !== null) headers.set(key, value); }
  return headers;
};
function declaredOver(headers: Headers) {
  const value = headers.get('content-length');
  return value !== null && (!/^[0-9]+$/.test(value) || Number(value) > RELAY_BODY_MAX);
}
function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { work.catch(() => {}); return Promise.reject(signal.reason); }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// A pull at a time, no aggregate buffer. Cancellation interrupts a pending
// read, the opposite direction and the network request, even AFTER headers.
export function relayBody(source: ReadableStream<Uint8Array>, signal: AbortSignal, fail: (reason: unknown) => void, touch: () => void, max = RELAY_BODY_MAX, end: () => void = () => {}): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let seen = 0;
  let ctl: ReadableStreamDefaultController<Uint8Array>;
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); try { ctl.error(signal.reason); } catch {} };
  const detach = () => signal.removeEventListener('abort', abort);
  return new ReadableStream({
    start(controller) { ctl = controller; signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort(); },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (signal.aborted) return;
        if (done) { detach(); end(); controller.close(); return; }
        seen += value.byteLength;
        if (seen > max) throw new Error('kortix relay body too large');
        touch(); controller.enqueue(value);
      } catch (e) { detach(); fail(e); void reader.cancel(e).catch(() => {}); try { controller.error(e); } catch {} }
    },
    async cancel(reason) { detach(); fail(reason ?? new Error('kortix relay cancelled')); await reader.cancel(reason).catch(() => {}); },
  }, { highWaterMark: 0 });
}

// One HTTP request, no redirect following, proxy environment, decompression or
// retry/replay of an opaque POST. A fresh agent also avoids stale pooled sockets.
export function forwardKortixRelay(url: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { method: 'POST', agent: false, maxHeaderSize: RELAY_HEADER_MAX, headers: Object.fromEntries(new Headers(init.headers)), signal: init.signal ?? undefined }, (res) => {
      const headers = new Headers();
      for (let n = 0; n < res.rawHeaders.length; n += 2) headers.append(res.rawHeaders[n], res.rawHeaders[n + 1]);
      const status = res.statusCode ?? 502;
      if ([204, 205, 304].includes(status)) { res.resume(); resolve(new Response(null, { status, headers })); }
      else resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
    });
    req.on('error', reject);
    // The signal remains attached to req through response completion; Node may
    // close req before an unread IncomingMessage, so destroy that body too.
    let body: Readable | undefined;
    if (init.body instanceof ReadableStream) {
      body = Readable.fromWeb(init.body);
      body.on('error', (e) => req.destroy(e));
      req.on('close', () => body?.destroy());
      body.pipe(req);
    } else req.end();
    req.on('response', (res) => {
      const abort = () => { res.destroy(); body?.destroy(); };
      init.signal?.addEventListener('abort', abort, { once: true });
      res.on('close', () => init.signal?.removeEventListener('abort', abort));
      if (init.signal?.aborted) abort();
    });
  });
}

export function createKortixRelay(deps: RelayDependencies) {
  // Per CP process, independent of previews/files and independent of open relay
  // streams. The production queue boundary also bounds pending fleet commands.
  const reads = createProxyAdmission({ maxActive: 64, maxPerSandbox: 8, maxPerIp: 0 });
  const streams = createProxyAdmission({ maxActive: 64, maxPerSandbox: 8, maxPerIp: 0 });
  const rateKey = `kortix-relay:${crypto.randomUUID()}:`;

  async function live(id: string, signal: AbortSignal, owner: { orgId: string } | { hostId: string }, lane: string): Promise<Binding | Response> {
    if (!ID.test(id)) return error(404, 'sandbox_not_found');
    let release: () => void;
    try { release = reads.acquire(id); } catch { return error(503, 'relay_binding_busy'); }
    const work = (async () => {
      const before = await deps.snapshot(id);
      signal.throwIfAborted();
      if (!before || ('orgId' in owner ? before.orgId !== owner.orgId : before.hostId !== owner.hostId)) return error(404, 'sandbox_not_found');
      if (before.state !== 'running' || before.deleted !== null || !before.hostId) return error(409, 'sandbox_not_running');
      const cfg = deps.config();
      if (!cfg || !cfg.orgs.has(before.orgId) || before.runtime !== 'microvm') return error(503, 'kortix_relay_unavailable');
      if (!rateAllow(rateKey + lane + ':' + id, 8, 8) || !rateAllow(rateKey + lane + ':fleet', 64, 64)) return error(503, 'relay_binding_busy');
      const hostAbort = new AbortController();
      const hostDeadline = setTimeout(() => hostAbort.abort(new Error('binding host deadline')), 3000);
      const hostSignal = AbortSignal.any([signal, hostAbort.signal]);
      let raw: unknown;
      try { raw = await untilAbort(deps.readBinding(before.hostId, id, hostSignal), hostSignal); }
      finally { clearTimeout(hostDeadline); }
      signal.throwIfAborted();
      const after = await deps.snapshot(id);
      signal.throwIfAborted();
      if (!after || after.orgId !== before.orgId || after.hostId !== before.hostId || after.state !== before.state || after.deleted !== before.deleted || after.lifecycle !== before.lifecycle || after.runtime !== before.runtime) return error(409, 'relay_binding_changed');
      const parsed = Binding.safeParse(raw);
      if (!parsed.success || parsed.data.sandbox_id !== id) return error(503, 'kortix_relay_unavailable');
      return parsed.data;
    })();
    // A DB call which ignores abort retains admission until it settles. A
    // timed-out HTTP caller cannot create an unbounded line of abandoned work.
    void work.finally(release).catch(() => {});
    return untilAbort(work, signal);
  }
  function publicAuth(auth: AuthCtx, method: string): Response | null {
    if (!auth || (auth.role !== 'org' && auth.role !== 'admin') || (auth.scopes && !scopeAllows(auth.scopes, 'sandboxes', method === 'GET' ? 'read' : 'write'))) return error(403, 'forbidden');
    return null;
  }
  async function publicCall(req: Request, auth: AuthCtx, id: string, verify: boolean) {
    const denied = publicAuth(auth, verify ? 'POST' : 'GET'); if (denied) return denied;
    const abort = new AbortController();
    const signal = AbortSignal.any([req.signal, abort.signal]);
    const timer = setTimeout(() => abort.abort(new Error('relay verification deadline')), 4500);
    try {
      let expected: z.infer<typeof Identity> | undefined;
      if (verify) {
        if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return error(400, 'invalid_relay_identity');
        const parse = async () => {
          if (Number(req.headers.get('content-length')) > 1024) return null;
          const bytes = req.body ? await new Response(relayBody(req.body, signal, (e) => abort.abort(e), () => {}, 1024)).text() : '';
          try { return Identity.safeParse(JSON.parse(bytes)); } catch { return null; }
        };
        const parsed = await untilAbort(parse(), signal);
        if (!parsed?.success) return error(400, 'invalid_relay_identity');
        expected = parsed.data;
      }
      const found = await live(id, signal, { orgId: auth.orgId }, 'public');
      if (found instanceof Response) return found;
      if (expected && (expected.agent_instance_id !== found.agent_instance_id || expected.generation !== found.generation)) return error(409, 'relay_binding_mismatch');
      return verify ? new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } }) : Response.json(found, { headers: { 'cache-control': 'no-store' } });
    } catch { return error(503, 'kortix_relay_unavailable'); }
    finally { clearTimeout(timer); }
  }

  return {
    binding: (req: Request, auth: AuthCtx, id: string) => publicCall(req, auth, id, false),
    verify: (req: Request, auth: AuthCtx, id: string) => publicCall(req, auth, id, true),
    async relay(req: Request, auth: AuthCtx, hostId: string, id: string, op: string, server?: unknown): Promise<Response> {
      if (auth?.role !== 'host' || auth.hostId !== hostId) return error(403, 'host_not_authorized');
      if (!['broker', 'relay', 'probe'].includes(op) || new URL(req.url).search) return error(400, 'invalid_relay_operation');
      if (!headerFits(req.headers)) return error(431, 'relay_headers_too_large');
      if (declaredOver(req.headers)) return error(413, 'relay_body_too_large');
      const identity = Identity.safeParse({ v: 1, agent_instance_id: req.headers.get('x-pt-relay-agent'), generation: req.headers.get('x-pt-relay-generation') });
      if (!identity.success) return error(400, 'invalid_relay_identity');
      let release: () => void;
      try { release = streams.acquire(id); } catch { return error(503, 'relay_streams_busy'); }
      const abort = new AbortController();
      const signal = AbortSignal.any([req.signal, abort.signal]);
      let timer: ReturnType<typeof setTimeout>;
      let settled = false;
      const finish = (reason?: unknown) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort); release();
        setServerRequestTimeout(server, req, 1);
        abort.abort(reason ?? new Error('relay complete'));
      };
      const onAbort = () => finish(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      const deadline = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => finish(new Error('relay idle deadline')), ms); };
      deadline(4500);
      try {
        signal.throwIfAborted();
        const found = await live(id, signal, { hostId }, 'relay');
        if (found instanceof Response) { finish(); return found; }
        if (identity.data.agent_instance_id !== found.agent_instance_id || identity.data.generation !== found.generation) { finish(); return error(409, 'relay_binding_mismatch'); }
        const cfg = deps.config();
        if (!cfg) { finish(); return error(503, 'kortix_relay_unavailable'); }
        // Bun's shared 60s socket timeout is shorter than this relay's 600s
        // bounded idle timer. Disable only this request's native timer; finish()
        // rearms it, and our timer cancels both bodies even under backpressure.
        disableRelayServerTimeout(server, req);
        const headers = allowedHeaders(req.headers, requestHeaders);
        headers.set('authorization', `Bearer ${cfg.token}`);
        headers.set('x-pt-relay-version', '1'); headers.set('x-pt-sandbox-id', id);
        headers.set('x-pt-relay-agent', found.agent_instance_id); headers.set('x-pt-relay-generation', found.generation);
        let gotHeaders = false;
        let uploading = req.body !== null;
        const touch = () => { if (uploading || gotHeaders) deadline(IDLE_MS); };
        const uploaded = () => { uploading = false; if (!gotHeaders) deadline(HEADER_MS); };
        deadline(uploading ? IDLE_MS : HEADER_MS);
        const upstream = await untilAbort(deps.forward(cfg.origin + '/v1/internal/provider-relay/platinum/' + op, {
          method: 'POST', redirect: 'manual', headers, signal,
          body: req.body ? relayBody(req.body, signal, finish, touch, RELAY_BODY_MAX, uploaded) : null,
        }), signal);
        gotHeaders = true; deadline(IDLE_MS);
        if (upstream.status >= 300 && upstream.status < 400) { void upstream.body?.cancel(); finish(); return error(502, 'relay_redirect_refused'); }
        if (!headerFits(upstream.headers) || declaredOver(upstream.headers)) { void upstream.body?.cancel(); finish(); return error(502, 'relay_response_too_large'); }
        const out = allowedHeaders(upstream.headers, responseHeaders);
        if (!upstream.body) { finish(); return new Response(null, { status: upstream.status, headers: out }); }
        return new Response(releaseOnSettle(relayBody(upstream.body, signal, finish, touch), () => finish()), { status: upstream.status, headers: out });
      } catch { finish(); return error(503, 'kortix_relay_unavailable'); }
    },
  };
}
