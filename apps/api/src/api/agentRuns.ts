// EXPERIMENTAL agent runs: start a coding agent in a sandbox, steer it, follow it.
//
//   POST /v1/sandboxes/:id/agent-runs                {agent?, prompt, model?, cwd?, idle_timeout_s?}
//   GET  /v1/sandboxes/:id/agent-runs[/:run]
//   GET  /v1/sandboxes/:id/agent-runs/:run/events    SSE; ?follow=false answers one JSON page
//   POST /v1/sandboxes/:id/agent-runs/:run/messages  {text}
//   POST /v1/sandboxes/:id/agent-runs/:run/cancel
//
// Under /v1/sandboxes, so scopes.ts grades reads as sandboxes:read and the rest
// as sandboxes:write, and a `sandbox:<id>` key stays in its sandbox. Behind the
// switch of hosted agents and the one of agent profiles (agentRunsEnabled): either off,
// every route here is a 404.
// The hosted agents of /v1/agents run PI inside a sandbox of their own; these
// routes drive the vendors' CLIs inside a sandbox the caller already has.

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { and, eq } from 'drizzle-orm';
import { ZodError } from 'zod';
import { agentRunsEnabled } from '../config';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { findProfile } from '../agentProfiles/service';
import { internalRequestRaw } from '../compat/core/dispatch';
import { acquireSandboxHold, sandboxHoldRefusalResponse, SANDBOX_HOLD_STREAM_GRACE_MS } from '../sandboxHolds';
import { GuestError, sandboxGuest, type Guest } from '../agentRuns/guest';
import {
  AgentRunError, cancelRun, followEvents, getRun, listRuns, MessageBody, readEvents, sendMessage, StartBody, startRun, type RunSandbox, type RunState,
} from '../agentRuns/service';
import { orgScope } from './_helpers';

type Env = { Variables: { auth: AuthCtx } };
const STREAM_MAX_MS = 30 * 60_000;
const KEEPALIVE_MS = 15_000;

const guestOf = (auth: AuthCtx, sandboxId: string): Guest => sandboxGuest(async (method, path, o = {}) => internalRequestRaw(auth, method, `/${sandboxId}${path}`, {
  query: o.query,
  ...(o.json !== undefined ? { body: JSON.stringify(o.json), contentType: 'application/json' } : {}),
  ...(o.bytes ? { body: o.bytes } : {}),
}));
let guestFor = guestOf;
export function setAgentRunGuestForTests(f: typeof guestOf | null): void { guestFor = f ?? guestOf; }

async function runSandbox(auth: AuthCtx, id: string): Promise<RunSandbox> {
  const [row] = await db.select({ orgId: sandboxes.orgId, env: sandboxes.envVars, metadata: sandboxes.metadata, deletedAt: sandboxes.deletedAt })
    .from(sandboxes).where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1);
  if (!row || row.deletedAt) throw new GuestError(404, { error: 'sandbox not found', code: 'sandbox_not_found' });
  const name = (row.metadata as Record<string, unknown> | null)?.agent_profile;
  return { env: row.env ?? {}, profile: typeof name === 'string' && row.orgId ? await findProfile(row.orgId, name) : null };
}

const view = (sandboxId: string, r: RunState) => ({ ...r, sandbox_id: sandboxId });

const handle = (fn: (c: any, guest: Guest, sandboxId: string, auth: AuthCtx) => Promise<Response>) => async (c: any, next: () => Promise<void>) => {
  const auth = c.get('auth') as AuthCtx;
  if (!agentRunsEnabled(auth.orgId, auth.role === 'admin')) return next();   // off: the app's own 404, as for any unknown path
  const id = c.req.param('id');
  // It becomes part of the sandbox routes' paths.
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return c.json({ error: 'sandbox not found', code: 'sandbox_not_found' }, 404);
  try { return await fn(c, guestFor(auth, id), id, auth); }
  catch (e) {
    if (e instanceof AgentRunError) return c.json({ error: e.message, code: e.code }, e.status);
    if (e instanceof GuestError) return c.json(e.body, e.status);
    if (e instanceof ZodError) return c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'invalid_request' }, 400);
    throw e;
  }
};
const json = async (c: any): Promise<unknown> => {
  try { return await c.req.json(); } catch { throw new AgentRunError(400, 'invalid_request', 'body must be JSON'); }
};

export const agentRunsRoute = new Hono<Env>()
  .post('/:id/agent-runs', handle(async (c, guest, id, auth) => {
    const body = StartBody.parse(await json(c));
    const run = await startRun(guest, await runSandbox(auth, id), body);
    await audit(c, 'sandbox.agent_run.start', { resourceType: 'sandbox', resourceId: id, metadata: { run: run.id, agent: run.agent, model: run.model } });
    return c.json(view(id, run), 201);
  }))
  .get('/:id/agent-runs', handle(async (c, guest, id) => c.json({ data: (await listRuns(guest)).map((r) => view(id, r)) })))
  .get('/:id/agent-runs/:run', handle(async (c, guest, id) => c.json(view(id, await getRun(guest, c.req.param('run'))))))
  .post('/:id/agent-runs/:run/messages', handle(async (c, guest, id) => {
    const sent = await sendMessage(guest, c.req.param('run'), MessageBody.parse(await json(c)));
    await audit(c, 'sandbox.agent_run.message', { resourceType: 'sandbox', resourceId: id, metadata: { run: sent.run_id, message: sent.id } });
    return c.json(sent, 202);
  }))
  .post('/:id/agent-runs/:run/cancel', handle(async (c, guest, id) => {
    const run = await cancelRun(guest, c.req.param('run'));
    await audit(c, 'sandbox.agent_run.cancel', { resourceType: 'sandbox', resourceId: id, metadata: { run: run.id, status: run.status } });
    return c.json(view(id, run));
  }))
  .get('/:id/agent-runs/:run/events', handle(async (c, guest, id, auth) => {
    const run = c.req.param('run');
    const raw = c.req.header('last-event-id') ?? c.req.query('after') ?? '0';
    if (!/^\d{1,15}$/.test(raw)) throw new AgentRunError(400, 'invalid_request', 'after must be the cursor of an event');
    if (c.req.query('follow') === 'false') {
      const page = await readEvents(guest, run, Number(raw));
      return c.json({ data: page.events, cursor: page.cursor, has_more: page.full });
    }
    // The first read is before the stream opens, so a wrong id is a 404 and not an event.
    await readEvents(guest, run, Number(raw));
    const hold = acquireSandboxHold(id, 'proc_stream', auth, STREAM_MAX_MS + SANDBOX_HOLD_STREAM_GRACE_MS);
    if (!hold.ok) return sandboxHoldRefusalResponse(hold);
    return streamSSE(c, async (stream) => {
      const until = Date.now() + STREAM_MAX_MS;
      let quietSince = Date.now();
      stream.onAbort(hold.release);
      try {
        for await (const e of followEvents(guest, run, Number(raw), () => stream.aborted || stream.closed || Date.now() >= until)) {
          if (e) await stream.writeSSE({ event: e.type, id: String(e.cursor), data: JSON.stringify(e) });
          else if (Date.now() - quietSince < KEEPALIVE_MS) continue;
          else await stream.write(': keepalive\n\n');
          quietSince = Date.now();
        }
      } catch (e) {
        // The status is spent: say why, and let the client resume from its last id.
        await stream.writeSSE({ event: 'stream_error', data: JSON.stringify({ type: 'stream_error', error: e instanceof Error ? e.message : String(e) }) });
      } finally { hold.release(); }
    });
  }));
