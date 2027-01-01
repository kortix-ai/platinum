// /v1/browsers/:id/live-url and /v1/browsers/:id/handoff: live links and the handoff
// (browsers/live.ts). Mounted beside browsersRoute, behind the same browsersGate (server.ts).
// The handoff's state is read on GET /v1/browsers/:id (its `handoff` field).
// Every mint, revoke, start and end is audited; a link is a credential.

import { Hono } from 'hono';
import { z } from 'zod';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { BrowserError } from '../browsers/service';
import {
  completeHandoff, createLiveUrl, revokeLiveUrl, startHandoff,
  HANDOFF_INSTRUCTIONS_MAX, HANDOFF_NOTE_MAX, HANDOFF_TIMEOUT_DEFAULT_S, HANDOFF_TIMEOUT_MAX_S, HANDOFF_TIMEOUT_MIN_S,
  LIVE_TTL_DEFAULT_S, LIVE_TTL_MAX_S, LIVE_TTL_MIN_S,
} from '../browsers/live';
import { HANDOFF_BLOCKS, LIVE_MODES, type HandoffBlock, type LiveMode } from '../browsers/liveScope';
import { ALLOWED_ORIGINS_MAX, originLimit, type OriginLimit } from '../browsers/liveOrigins';

const LiveBody = z.object({
  mode: z.enum(LIVE_MODES as unknown as [LiveMode, ...LiveMode[]]).default('view'),
  ttl_seconds: z.number().int().min(LIVE_TTL_MIN_S).max(LIVE_TTL_MAX_S).default(LIVE_TTL_DEFAULT_S),
  // A control or drive link limited to these origins (browsers/liveOrigins.ts): opt-in, off when absent.
  allowed_origins: z.array(z.string().max(300)).min(1).max(ALLOWED_ORIGINS_MAX).optional(),
  allow_subdomains: z.boolean().optional(),
}).strict();

const HandoffBody = z.object({
  instructions: z.string().max(HANDOFF_INSTRUCTIONS_MAX).optional(),
  timeout_seconds: z.number().int().min(HANDOFF_TIMEOUT_MIN_S).max(HANDOFF_TIMEOUT_MAX_S).default(HANDOFF_TIMEOUT_DEFAULT_S),
  block: z.enum(HANDOFF_BLOCKS as unknown as [HandoffBlock, ...HandoffBlock[]]).default('input'),
  // The person's link: "drive" is opt-in, so a handoff that does not ask for it hands out no navigation.
  mode: z.enum(['control', 'drive']).default('control'),
}).strict();

const CompleteBody = z.object({
  result: z.enum(['done', 'failed']).default('done'),
  note: z.string().max(HANDOFF_NOTE_MAX).optional(),
  // End only this handoff (hnd_…): 409 no_active_handoff when another one, or none, is active.
  handoff_id: z.string().regex(/^hnd_[0-9A-HJKMNP-TV-Z]{26}$/).optional(),
}).strict();

/** allowed_origins limits where a person sends the browser: a control or drive link's, never a view
 *  link's (it sends nothing). allow_subdomains only widens a list it is given. */
function liveLimit(mode: LiveMode, origins?: string[], subdomains?: boolean): OriginLimit | undefined {
  if (subdomains !== undefined && !origins) throw new BrowserError(400, 'bad_request', 'allow_subdomains: needs allowed_origins');
  if (!origins) return undefined;
  if (mode === 'view') throw new BrowserError(400, 'bad_request', 'allowed_origins: a view link cannot navigate; use mode "control" or "drive"');
  return originLimit(origins, subdomains === true);
}

const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' }, 400);
const on = (id: string, ok: boolean, metadata?: Record<string, unknown>) =>
  ({ resourceType: 'browser', resourceId: id, status: ok ? 'ok' as const : 'error' as const, ...(metadata ? { metadata } : {}) });

async function run(c: any, fn: () => Promise<unknown>): Promise<{ res: Response; body?: any }> {
  try { const body = await fn(); return { res: c.json(body, 200), body }; }
  catch (e) {
    if (e instanceof BrowserError) return { res: c.json({ error: e.message, code: e.code }, e.status as any) };
    throw e;
  }
}

export const browserLiveRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/:id/live-url', async (c) => {
    const id = c.req.param('id');
    const parsed = LiveBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const { mode, ttl_seconds, allowed_origins, allow_subdomains } = parsed.data;
    const { res, body } = await run(c, async () => {
      const limit = liveLimit(mode, allowed_origins, allow_subdomains);
      const link = await createLiveUrl(c.get('auth'), id, mode, ttl_seconds, undefined, limit);
      return limit ? { ...link, ...limit } : link;
    });
    const limited = body?.origin_rules ? { allowed_origins: body.allowed_origins, allow_subdomains: body.allow_subdomains, origin_rules: body.origin_rules } : {};
    await audit(c, 'browser.live_url', on(id, !!body, body ? { link_id: body.id, mode, ttl_seconds, ...limited } : { mode }));
    return res;
  })

  .delete('/:id/live-url/:link', async (c) => {
    const id = c.req.param('id'), link = c.req.param('link');
    const { res, body } = await run(c, () => revokeLiveUrl(c.get('auth'), id, link));
    await audit(c, 'browser.live_url_revoke', on(id, !!body, { link_id: link }));
    return res;
  })

  .post('/:id/handoff', async (c) => {
    const id = c.req.param('id');
    const parsed = HandoffBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const { res, body } = await run(c, () => startHandoff(c.get('auth'), id, parsed.data));
    await audit(c, 'browser.handoff', on(id, !!body, body
      ? { handoff_id: body.handoff.id, link_id: body.id, mode: body.mode, block: parsed.data.block, timeout_seconds: parsed.data.timeout_seconds }
      : { mode: parsed.data.mode, block: parsed.data.block }));
    return res;
  })

  .post('/:id/handoff/complete', async (c) => {
    const id = c.req.param('id');
    const parsed = CompleteBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    // A completion is recorded by live.ts endHandoff (as browser.handoff_complete), whoever ends it;
    // a refused one is recorded here.
    const { res, body } = await run(c, () => completeHandoff(c.get('auth'), id, parsed.data.result, parsed.data.note, parsed.data.handoff_id));
    if (!body) await audit(c, 'browser.handoff_complete', on(id, false));
    else (c as any).set('audited', true);
    return res;
  });
