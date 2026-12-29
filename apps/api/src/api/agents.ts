// EXPERIMENTAL Platinum Agents API: hosted PI agents.
//
//   /v1/agents      define an agent (model, system prompt, tools, MCP servers,
//                   skills, PI extensions); every change that matters is a new
//                   immutable version
//   /v1/sessions    run one: a sandbox per session where PI runs and its tools
//                   act, its transcript on a state volume
//   /agent-worker/v1  what the worker itself calls, with its session token
//
// Handlers are thin: validate, then agents/service.ts. FLAG-GATED: server.ts
// 404s all three namespaces before any of this runs when flags.agents_enabled
// is off (or the org is switched off), and each route re-checks.

import { Hono } from 'hono';
import { z, ZodError } from 'zod';
import { audit } from '../audit';
import { guardObjectHeaders } from './volumeS3';
import { touchActivity } from '../sandboxProxy';
import type { AuthCtx } from '../auth';
import { agentsEnabled } from '../config';
import { sessionOverrideFields, updateZ } from '../agents/config';
import { BlobMismatch, JOURNAL_MAX_EVENTS, ingestJournal, messagesChangedSince, MESSAGES_PAGE, MESSAGES_PAGE_MAX, readBlob, readEvents, readMessages, storeJournalBlob } from '../agents/history';
import { ProvisionError } from '../agents/provisioner';
import {
  agentView, AgentsError, archiveAgent, createAgent, createSession, deleteSession, forkSession, getAgent, getSession,
  followLatest, listAgents, sandboxUp, sessionStatus, sessionLogs, workerRead, listSessions, listVersions, liveState, provisioner, provisionSession, restartSession, sessionForToken,
  sessionView, startSession, stopSession, updateAgent, updateSession, versionView, workerBoot, workerFetch,
  type SessionRow,
} from '../agents/service';

type Env = { Variables: { auth: AuthCtx } };

function fail(c: any, e: unknown) {
  if (e instanceof AgentsError) return c.json({ error: e.message, code: e.code, ...e.extra }, e.status);
  if (e instanceof ProvisionError) return c.json({ error: e.message, code: e.code }, e.status);
  if (e instanceof ZodError) {
    return c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'invalid_request' }, 400);
  }
  throw e;
}

const handle = (fn: (c: any) => Promise<Response>) => async (c: any) => {
  const auth = c.get('auth') as AuthCtx;
  if (!agentsEnabled(auth.orgId, auth.role === 'admin')) return c.json({ error: 'no such route', code: 'not_found' }, 404);
  try { return await fn(c); } catch (e) { return fail(c, e); }
};

/** A version number from the path or query: a positive integer, else a 400. Absent: undefined. */
function versionParam(v: string | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  if (!/^[1-9]\d{0,8}$/.test(v)) throw new AgentsError(400, 'invalid_request', `version must be a positive integer, not ${JSON.stringify(v).slice(0, 40)}`);
  return Number(v);
}

async function body(c: any): Promise<unknown> {
  try { return await c.req.json(); } catch { throw new AgentsError(400, 'invalid_request', 'body must be JSON'); }
}

const listQuery = (c: any) => ({
  limit: Math.min(Math.max(Number(c.req.query('limit') ?? 20) || 20, 1), 100),
  after: c.req.query('after') || undefined,
});

// ── /v1/agents ─────────────────────────────────────────────────────────────

export const agentsRoute = new Hono<Env>()
  .post('/', handle(async (c) => {
    const { agent, version } = await createAgent(c.get('auth'), await body(c));
    await audit(c, 'agent.create', { resourceType: 'agent', resourceId: agent.id, sync: true });
    return c.json(agentView(agent, version), 201);
  }))
  .get('/', handle(async (c) => {
    return c.json(await listAgents(c.get('auth'), { ...listQuery(c), includeArchived: c.req.query('include_archived') === 'true' }));
  }))
  .get('/:id', handle(async (c) => {
    const { agent, version } = await getAgent(c.get('auth'), c.req.param('id'), versionParam(c.req.query('version')));
    return c.json(agentView(agent, version));
  }))
  // POST, as the Managed Agents API does: an update may or may not mint a version.
  .post('/:id', handle(async (c) => {
    const patch = updateZ.parse(await body(c));
    const { agent, version, created } = await updateAgent(c.get('auth'), c.req.param('id'), patch);
    await audit(c, 'agent.update', { resourceType: 'agent', resourceId: agent.id, sync: true, metadata: { version: version.version, new_version: created } });
    return c.json(agentView(agent, version));
  }))
  .post('/:id/archive', handle(async (c) => {
    const { agent, version } = await archiveAgent(c.get('auth'), c.req.param('id'));
    await audit(c, 'agent.archive', { resourceType: 'agent', resourceId: agent.id, sync: true });
    return c.json(agentView(agent, version));
  }))
  .get('/:id/versions', handle(async (c) => c.json({ data: await listVersions(c.get('auth'), c.req.param('id')) })))
  .get('/:id/versions/:v', handle(async (c) => {
    const { version } = await getAgent(c.get('auth'), c.req.param('id'), versionParam(c.req.param('v'))!);
    return c.json(versionView(version));
  }));

// ── /v1/sessions ───────────────────────────────────────────────────────────

// An image is sent inline (base64, up to 10 MB), as a blob the client
// uploaded (POST /:id/blobs), or as a file in the session. However it is sent,
// it is recorded as a blob reference: the log never holds the bytes.
const contentZ = z.array(z.union([
  z.object({ type: z.literal('text'), text: z.string().max(1_000_000) }).strict(),
  z.object({ type: z.literal('image'), data: z.string().max(14_000_000), mime_type: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']) }).strict(),
  z.object({ type: z.literal('image'), blob: z.string().regex(/^sha256:[0-9a-f]{64}$/) }).strict(),
  z.object({ type: z.literal('image'), path: z.string().min(1).max(4096) }).strict(),
])).min(1).max(100);
/** The most one POST /:id/events may carry. Larger content goes up as a blob first. */
const EVENTS_BODY_MAX = 25 * 1024 * 1024;
const BLOB_BODY_MAX = 50 * 1024 * 1024;
const JOURNAL_BODY_MAX = 8 * 1024 * 1024;
const FILE_BODY_MAX = 100 * 1024 * 1024;

/**
 * Refuses a body by its declared size without buffering it. The body is read
 * to its end and dropped first: the server answers only once a request's body
 * is in, and a refusal sent before would leave the client waiting.
 */
async function declaredSize(c: any, max: number, code: string) {
  const n = Number(c.req.header('content-length') ?? 0);
  if (n <= max) return;
  const reader = (c.req.raw.body as ReadableStream<Uint8Array> | null)?.getReader();
  if (reader) for (;;) { const { done } = await reader.read(); if (done) break; }
  throw new AgentsError(413, code, `this request carries at most ${max} bytes; it says ${n}`);
}
/** How long one stream of a stopped session stays open before the client reconnects. */
const JOURNAL_STREAM_MAX_MS = 10 * 60_000;

// Validated here as well as in the worker, so a malformed event never wakes a worker.
const userEventZ = z.discriminatedUnion('type', [
  // client_id: the client's own id; the same id again is answered as recorded, never run twice.
  z.object({ type: z.literal('user.message'), content: contentZ, client_id: z.string().min(1).max(200).optional() }).strict(),
  z.object({ type: z.literal('user.interrupt') }).strict(),
  z.object({ type: z.literal('user.tool_confirmation'), tool_use_id: z.string().min(1).max(200), result: z.enum(['allow', 'deny']), deny_message: z.string().max(4000).optional() }).strict(),
  z.object({ type: z.literal('user.custom_tool_result'), custom_tool_use_id: z.string().min(1).max(200), content: contentZ, is_error: z.boolean().optional() }).strict(),
]);
const eventsBodyZ = z.object({ events: z.array(userEventZ).min(1).max(50) }).strict();

// A request's own fields, without the ones it left out.
const overridesOf = (i: z.output<z.ZodObject<typeof sessionOverrideFields>>) => ({ env: i.env, secrets: i.secrets, model: i.model, model_secret: i.model_secret, instructions: i.instructions });

const createSessionZ = z.object({
  ...sessionOverrideFields,
  agent: z.union([z.string().min(1), z.object({ type: z.literal('agent').optional(), id: z.string().min(1), version: z.number().int().min(1).optional() })]),
  title: z.string().max(500).nullish(),
  metadata: z.record(z.string().max(64), z.string().max(512)).optional(),
  // Sent once the worker is up: a non-empty list starts the agent at once.
  initial_events: z.array(userEventZ).max(50).optional(),
  // Volumes of the organization to mount besides the session's own: shared
  // with any session that mounts them, never deleted with this one.
  // pinned (default): the session keeps its version until moved. latest: a
  // message that finds it idle moves it to its agent's latest version first.
  version_policy: z.enum(['pinned', 'latest']).optional(),
  mounts: z.array(z.object({
    volume: z.string().min(1).max(128),
    path: z.string().min(2).max(512).regex(/^\/[\w./-]+$/, 'an absolute path of letters, digits, _ . / -'),
    read_only: z.boolean().optional(),
  }).strict()).max(8).optional(),
}).strict();

/**
 * The stream of a session whose sandbox is stopped, served from its journaled
 * events: what was recorded after `after`, then each event (or, for
 * view=messages, each changed message) as the journal brings it, checked once
 * a second. Text deltas are the live worker's alone.
 */
function journalStream(s: SessionRow, after: number, messages: boolean, signal: AbortSignal,
  goLive: (after: number) => Promise<Response | null>): Response {
  const enc = new TextEncoder();
  let stopped = false;
  const body = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const write = (t: string) => { try { ctrl.enqueue(enc.encode(t)); } catch { stopped = true; } };
      write('retry: 2000\n\n');
      signal.addEventListener('abort', () => { stopped = true; try { ctrl.close(); } catch { /* closed */ } }, { once: true });
      let sent = after;
      let quiet = 0;
      const until = Date.now() + JOURNAL_STREAM_MAX_MS;
      // Once the session's sandbox is up (it woke, or was still starting when
      // the stream opened) the same response goes on with the worker's live
      // stream from the last event sent, so nothing is missed or repeated.
      // Ends when the session is deleted, or after JOURNAL_STREAM_MAX_MS.
      while (!stopped) {
        const status = await sessionStatus(s.id);
        if (status === 'deleted' || status === null || Date.now() > until) { try { ctrl.close(); } catch { /* closed */ } break; }
        if (status === 'ready') {
          const live = await goLive(sent).catch(() => null);
          if (live?.ok && live.body) {
            const reader = live.body.getReader();
            signal.addEventListener('abort', () => { void reader.cancel().catch(() => {}); }, { once: true });
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done || stopped) break;
                ctrl.enqueue(value);
              }
            } catch { /* the worker went away: the client reconnects with its last id */ }
            try { ctrl.close(); } catch { /* closed */ }
            break;
          }
        }
        if (messages) {
          for (const m of await messagesChangedSince(s, sent)) {
            write(`id: ${m.rev}\nevent: message\ndata: ${JSON.stringify(m)}\n\n`);
            sent = Math.max(sent, m.rev);
          }
        } else {
          for (;;) {
            const page = await readEvents(s, { after: sent, limit: 500, order: 'asc' });
            for (const e of page.data as any[]) {
              write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
              sent = e.seq;
            }
            if (!page.has_more) break;
          }
        }
        // A session still starting is about to be live: look again soon.
        await Bun.sleep(status === 'provisioning' ? 100 : 1000);
        if (++quiet % 15 === 0) write(': keepalive\n\n');
      }
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' } });
}

function filesQuery(c: any): string {
  const q = new URLSearchParams();
  q.set('path', c.req.query('path') ?? '.');
  return q.toString();
}

/** Copies a worker response through: status, JSON body, and for a stream the live body. */
function relay(res: Response, opts: { untrusted?: boolean } = {}): Response {
  const headers = new Headers();
  for (const h of ['content-type', 'cache-control', 'content-length', 'x-file-modified-at']) { const v = res.headers.get(h); if (v) headers.set(h, v); }
  const type = headers.get('content-type') ?? '';
  const essence = type.split(';')[0]!.trim().toLowerCase();
  if (essence === 'text/event-stream') headers.set('x-accel-buffering', 'no');
  // Bytes the agent or a client chose (blobs, files) never run in the API's
  // origin: served inert, and as an attachment unless a browser only shows
  // the type. A route that serves such bytes always asks for it (untrusted);
  // any other answer that is not the worker's own JSON or event stream gets it too.
  if (opts.untrusted || (essence !== 'application/json' && essence !== 'text/event-stream')) {
    const guarded = guardObjectHeaders({ 'content-type': type || 'application/octet-stream' });
    for (const [k, v] of Object.entries(guarded)) headers.set(k, v);
  }
  return new Response(res.body, { status: res.status, headers });
}

// POST /v1/sessions/:id. agent.version moves the session to another version of
// its agent (a number, or "latest"); title and metadata change at once.
const updateSessionZ = z.object({
  agent: z.object({ version: z.union([z.number().int().min(1), z.literal('latest')]) }).strict().optional(),
  version_policy: z.enum(['pinned', 'latest']).optional(),
  title: z.string().max(200).nullable().optional(),
  metadata: z.record(z.string().max(64), z.string().max(512).nullable()).optional(),
  ...sessionOverrideFields,
}).strict();

const forkZ = z.object({
  title: z.string().max(200).nullable().optional(),
  metadata: z.record(z.string().max(64), z.string().max(512).nullable()).optional(),
  ...sessionOverrideFields,
  initial_events: z.array(userEventZ).max(50).optional(),
}).strict();

const restartZ = z.object({
  agent: z.object({ version: z.union([z.number().int().min(1), z.literal('latest')]) }).strict().optional(),
}).strict();

/** A JSON body that may be left out: absent is {}. */
async function optionalBody(c: any): Promise<unknown> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw new AgentsError(400, 'invalid_request', 'body must be JSON'); }
}

/** Starts a new session's worker after the answer (a cold image build can take minutes), then sends its first events. */
function startInBackground(auth: AuthCtx, row: SessionRow, token: string, events?: z.output<typeof userEventZ>[]) {
  void provisionSession(auth, row, token).then(async (ready) => {
    if (!ready || !events?.length) return;
    await workerFetch(auth, row.id, '/v1/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ events }) })
      .then(async (r) => { if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 500)}`); })
      .catch((e) => console.error(`[agents] ${row.id}: initial events not delivered:`, e?.message ?? e));
  });
}

export const sessionsRoute = new Hono<Env>()
  .post('/', handle(async (c) => {
    const auth = c.get('auth');
    const input = createSessionZ.parse(await body(c));
    const { row, token } = await createSession(auth, {
      agent: typeof input.agent === 'string' ? input.agent : { id: input.agent.id, version: input.agent.version },
      title: input.title, metadata: input.metadata, mounts: input.mounts, version_policy: input.version_policy, ...overridesOf(input),
    });
    await audit(c, 'agent_session.create', { resourceType: 'agent_session', resourceId: row.id, sync: true, metadata: { agent_id: row.agentId, version: row.agentVersion } });
    startInBackground(auth, row, token, input.initial_events);
    return c.json(sessionView(row), 201);
  }))
  .get('/', handle(async (c) => c.json(await listSessions(c.get('auth'), { ...listQuery(c), agentId: c.req.query('agent_id') || undefined }))))
  .get('/:id', handle(async (c) => {
    const auth = c.get('auth');
    const s = await getSession(auth, c.req.param('id'));
    return c.json(sessionView(s, await liveState(auth, s)));
  }))
  .post('/:id', handle(async (c) => {
    const auth = c.get('auth');
    const input = updateSessionZ.parse(await body(c));
    const before = await getSession(auth, c.req.param('id'));
    const row = await updateSession(auth, before.id, { agent_version: input.agent?.version, version_policy: input.version_policy, title: input.title, metadata: input.metadata, ...overridesOf(input) });
    await audit(c, 'agent_session.update', { resourceType: 'agent_session', resourceId: row.id, sync: true, metadata: { from_version: before.agentVersion, version: row.agentVersion } });
    return c.json(sessionView(row));
  }))
  // Up now, without cutting a run: what a client calls before the user's first message.
  .post('/:id/start', handle(async (c) => {
    const auth = c.get('auth');
    const row = await startSession(auth, c.req.param('id'));
    await audit(c, 'agent_session.start', { resourceType: 'agent_session', resourceId: row.id, sync: true });
    return c.json(sessionView(row, await liveState(auth, row)));
  }))
  // A new session with this one's transcript, files and history as of now.
  .post('/:id/fork', handle(async (c) => {
    const auth = c.get('auth');
    const input = forkZ.parse(await optionalBody(c));
    const { row, token } = await forkSession(auth, c.req.param('id'), { title: input.title, metadata: input.metadata, ...overridesOf(input) });
    await audit(c, 'agent_session.fork', { resourceType: 'agent_session', resourceId: row.id, sync: true, metadata: { from: c.req.param('id'), at_seq: row.journalSeq } });
    startInBackground(auth, row, token, input.initial_events);
    return c.json(sessionView(row), 201);
  }))
  // Restart now; {"agent": {"version": "latest" | N}} moves the session first
  // (a restart cuts any run, so it need not be idle).
  .post('/:id/restart', handle(async (c) => {
    const auth = c.get('auth');
    const input = restartZ.parse(await optionalBody(c));
    const row = await restartSession(auth, c.req.param('id'), { agent_version: input.agent?.version });
    await audit(c, 'agent_session.restart', { resourceType: 'agent_session', resourceId: row.id, sync: true });
    return c.json(sessionView(row, await liveState(auth, row)));
  }))
  .post('/:id/events', handle(async (c) => {
    await declaredSize(c, EVENTS_BODY_MAX, 'body_too_large');
    const raw = await c.req.text();
    if (raw.length > EVENTS_BODY_MAX) {
      throw new AgentsError(413, 'body_too_large', `an events request carries at most ${EVENTS_BODY_MAX} bytes; upload large content with POST /v1/sessions/:id/blobs and send its blob id`);
    }
    let json: unknown;
    try { json = JSON.parse(raw); } catch { throw new AgentsError(400, 'invalid_request', 'body must be JSON'); }
    const parsed = eventsBodyZ.parse(json);
    await audit(c, 'agent_session.events', { resourceType: 'agent_session', resourceId: c.req.param('id'), metadata: { types: parsed.events.map((e) => e.type) } });
    if (parsed.events.some((e) => e.type === 'user.message')) await followLatest(c.get('auth'), c.req.param('id'));
    const res = await workerFetch(c.get('auth'), c.req.param('id'), '/v1/events', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(parsed),
    });
    return relay(res);
  }))
  // History reads never wake a session: from its worker when it is up (exact,
  // to the last event), else from the journaled copy (history.ts).
  .get('/:id/events', handle(async (c) => {
    const s = await getSession(c.get('auth'), c.req.param('id'));
    const q = new URLSearchParams();
    for (const k of ['after', 'before', 'limit', 'order', 'types']) { const v = c.req.query(k); if (v) q.set(k, v); }
    const live = await workerRead(c.get('auth'), s, `/v1/events?${q}`);
    if (live) return relay(live);
    const n = (k: string) => { const v = Number(c.req.query(k)); return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined; };
    return c.json(await readEvents(s, {
      after: n('after'), before: n('before'), limit: Math.min(n('limit') ?? 100, 1000),
      order: c.req.query('order') === 'desc' ? 'desc' : 'asc', types: c.req.query('types')?.split(',').filter(Boolean),
    }));
  }))
  // The session as messages, newest page first: ?before=<message seq>&limit= (40 by default, 200 at most).
  .get('/:id/messages', handle(async (c) => {
    const s = await getSession(c.get('auth'), c.req.param('id'));
    const q = new URLSearchParams();
    for (const k of ['before', 'limit']) { const v = c.req.query(k); if (v) q.set(k, v); }
    const live = await workerRead(c.get('auth'), s, `/v1/messages?${q}`);
    if (live) return relay(live);
    const before = Number(c.req.query('before')) || undefined;
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || MESSAGES_PAGE, 1), MESSAGES_PAGE_MAX);
    return c.json(await readMessages(s, before, limit));
  }))
  // Large content by reference: upload the bytes (the body; its content-type is kept), get {blob, mime_type, size}.
  .post('/:id/blobs', handle(async (c) => {
    await declaredSize(c, BLOB_BODY_MAX, 'blob_too_large');
    const bytes = await c.req.arrayBuffer();
    if (bytes.byteLength > BLOB_BODY_MAX) throw new AgentsError(413, 'blob_too_large', `a blob holds at most ${BLOB_BODY_MAX} bytes`);
    await audit(c, 'agent_session.blob_upload', { resourceType: 'agent_session', resourceId: c.req.param('id'), metadata: { bytes: bytes.byteLength } });
    return relay(await workerFetch(c.get('auth'), c.req.param('id'), '/v1/blobs', {
      method: 'POST', body: bytes, headers: { 'content-type': c.req.header('content-type') || 'application/octet-stream' },
    }));
  }))
  // A blob never changes: object storage first; a blob the journal has not
  // sent yet (just uploaded) from the worker, which is up then.
  .get('/:id/blobs/:blob', handle(async (c) => {
    const blob = c.req.param('blob');
    if (!/^sha256:[0-9a-f]{64}$/.test(blob)) throw new AgentsError(400, 'invalid_request', 'a blob id is sha256:<64 hex>');
    const s = await getSession(c.get('auth'), c.req.param('id'));
    const stored = await readBlob(s, blob);
    if (stored) {
      return new Response(stored.bytes as any, {
        headers: guardObjectHeaders({ 'content-type': stored.mime_type, 'content-length': String(stored.bytes.byteLength), 'cache-control': 'private, max-age=31536000, immutable' }),
      });
    }
    const live = await workerRead(c.get('auth'), s, `/v1/blobs/${encodeURIComponent(blob)}`);
    if (live) return relay(live, { untrusted: true });
    throw new AgentsError(404, 'blob_not_found', 'no such blob in this session');
  }))
  .get('/:id/events/stream', handle(async (c) => {
    const q = new URLSearchParams();
    // Last-Event-ID resumes a dropped stream exactly where it broke.
    const after = c.req.query('after') ?? c.req.header('last-event-id');
    if (after) q.set('after', after);
    if (c.req.query('deltas') === 'true') q.set('deltas', 'true');
    // view=messages: whole messages as they change (id: their rev) instead of events.
    if (c.req.query('view') === 'messages') q.set('view', 'messages');
    // A stopped session is not woken to be watched: its journaled history is
    // replayed and followed from the database until it wakes.
    const auth = c.get('auth');
    const id = c.req.param('id');
    const s = await getSession(auth, id);
    if (!(await sandboxUp(auth, s))) {
      return journalStream(s, Number(after) || 0, c.req.query('view') === 'messages', c.req.raw.signal, async (from) => {
        const now = await getSession(auth, id);
        if (!(await sandboxUp(auth, now))) return null;
        const lq = new URLSearchParams(q);
        lq.set('after', String(from));
        return workerFetch(auth, id, `/v1/events/stream?${lq}`, { signal: c.req.raw.signal, stream: true });
      });
    }
    return relay(await workerFetch(c.get('auth'), c.req.param('id'), `/v1/events/stream?${q}`, { signal: c.req.raw.signal, stream: true }));
  }))
  // The session's files: its working directory and its mounts (pi-worker files.ts).
  .get('/:id/files', handle(async (c) => {
    const res = await workerFetch(c.get('auth'), c.req.param('id'), `/v1/files?${filesQuery(c)}`);
    // A directory listing is the worker's JSON; a file is untrusted bytes, whatever its name says.
    return relay(res, { untrusted: res.ok && !(res.headers.get('content-type') ?? '').startsWith('application/json') }); 
  }))
  .put('/:id/files', handle(async (c) => {
    await declaredSize(c, FILE_BODY_MAX, 'file_too_large');
    const bytes = await c.req.arrayBuffer();
    if (bytes.byteLength > FILE_BODY_MAX) throw new AgentsError(413, 'file_too_large', `a file holds at most ${FILE_BODY_MAX} bytes here`);
    const res = await workerFetch(c.get('auth'), c.req.param('id'), `/v1/files?${filesQuery(c)}`, {
      method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' },
    });
    if (res.ok) await audit(c, 'agent_session.file_write', { resourceType: 'agent_session', resourceId: c.req.param('id'), metadata: { path: c.req.query('path') ?? '' } });
    return relay(res);
  }))
  .delete('/:id/files', handle(async (c) => {
    const res = await workerFetch(c.get('auth'), c.req.param('id'), `/v1/files?${filesQuery(c)}`, { method: 'DELETE' });
    if (res.ok) await audit(c, 'agent_session.file_delete', { resourceType: 'agent_session', resourceId: c.req.param('id'), metadata: { path: c.req.query('path') ?? '' } });
    return relay(res);
  }))
  // What explains a session: its lifecycle log and its worker's log. Never wakes it.
  .get('/:id/logs', handle(async (c) => {
    const tail = Math.min(Math.max(Number(c.req.query('tail') ?? 200) || 200, 1), 2000);
    return c.json(await sessionLogs(c.get('auth'), c.req.param('id'), tail));
  }))
  .post('/:id/stop', handle(async (c) => {
    const row = await stopSession(c.get('auth'), c.req.param('id'));
    await audit(c, 'agent_session.stop', { resourceType: 'agent_session', resourceId: row.id, sync: true });
    return c.json(sessionView(row));
  }))
  .delete('/:id', handle(async (c) => {
    await deleteSession(c.get('auth'), c.req.param('id'));
    await audit(c, 'agent_session.delete', { resourceType: 'agent_session', resourceId: c.req.param('id'), sync: true });
    return c.body(null, 204);
  }));

// ── /agent-worker/v1 (the worker's own calls) ──────────────────────────────

type WorkerEnv = { Variables: { session: SessionRow } };

export const agentWorkerRoute = new Hono<WorkerEnv>()
  .use('*', async (c, next) => {
    // Its own header first: `authorization` may carry a bound secret instead (pi-worker journal.ts tokenHeaders).
    const token = c.req.header('x-agent-token') ?? c.req.header('authorization')?.replace(/^Bearer /i, '') ?? '';
    const s = await sessionForToken(token);
    // One answer for every refusal: a probe learns nothing about which sessions exist.
    if (!s || !agentsEnabled(s.orgId, false)) return c.json({ error: 'unauthorized', code: 'unauthorized' }, 401);
    c.set('session', s);
    await next();
  })
  .get('/boot', async (c) => c.json(await workerBoot(c.get('session'))))
  // A run in flight: count it as activity, or auto-stop would stop a sandbox
  // that is busy with no client attached (sandboxProxy.ts touchActivity).
  // The worker's journal: its events (journal.ts), then the blobs they name that we lack.
  .post('/journal', async (c) => {
    if (Number(c.req.header('content-length') ?? 0) > JOURNAL_BODY_MAX) return c.json({ error: `a journal batch is at most ${JOURNAL_BODY_MAX} bytes`, code: 'body_too_large' }, 413);
    const raw = await c.req.text();
    if (raw.length > JOURNAL_BODY_MAX) return c.json({ error: `a journal batch is at most ${JOURNAL_BODY_MAX} bytes`, code: 'body_too_large' }, 413);
    let body: any;
    try { body = JSON.parse(raw); } catch { return c.json({ error: 'body must be JSON', code: 'invalid_request' }, 400); }
    if (!Array.isArray(body?.events) || body.events.length > JOURNAL_MAX_EVENTS) {
      return c.json({ error: `{"events": [...]} with at most ${JOURNAL_MAX_EVENTS} events`, code: 'invalid_request' }, 400);
    }
    return c.json(await ingestJournal(c.get('session'), body.events));
  })
  .put('/blobs/:blob', async (c) => {
    const blob = c.req.param('blob');
    if (!/^sha256:[0-9a-f]{64}$/.test(blob)) return c.json({ error: 'a blob id is sha256:<64 hex>', code: 'invalid_request' }, 400);
    if (Number(c.req.header('content-length') ?? 0) > BLOB_BODY_MAX) return c.json({ error: `a blob holds at most ${BLOB_BODY_MAX} bytes`, code: 'blob_too_large' }, 413);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength > BLOB_BODY_MAX) return c.json({ error: `a blob holds at most ${BLOB_BODY_MAX} bytes`, code: 'blob_too_large' }, 413);
    try { await storeJournalBlob(c.get('session'), blob, bytes, c.req.header('content-type') || 'application/octet-stream'); }
    catch (e) { if (e instanceof BlobMismatch) return c.json({ error: e.message, code: 'blob_mismatch' }, 400); throw e; }
    return c.json({ ok: true });
  })
  .post('/heartbeat', async (c) => {
    const s = c.get('session');
    if (s.sandboxId && provisioner().kind === 'platinum') touchActivity(s.sandboxId);
    return c.json({ ok: true });
  });
