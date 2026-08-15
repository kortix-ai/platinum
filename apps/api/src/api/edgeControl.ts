import { Hono } from 'hono';
import { sql } from '../db/client';
import { deriveEdgeControlToken, edgeBearerMatches, requireEdgeSecret } from '../edgeControlAuth';

type ResumeDispatch = (sandboxId: string) => Promise<Response>;

export function makeEdgeControlRoute(resume: ResumeDispatch) {
  const route = new Hono();
  const expectedBearer = deriveEdgeControlToken(requireEdgeSecret());

  route.use('*', async (c, next) => {
    if (!edgeBearerMatches(c.req.header('authorization'), expectedBearer)) {
      return c.json({ error: 'edge credential required' }, 401);
    }
    await next();
  });

  route.get('/sandboxes/:id', async (c) => {
    const id = c.req.param('id');
    if (!/^sbx_[A-Za-z0-9]+$/.test(id)) return c.json({ error: 'invalid sandbox id' }, 400);
    const rows = await sql`
      SELECT id, internal_ip, exposed_ports, org_id, deleted_at, state, metadata
        FROM sandboxes
       WHERE lower(id) = lower(${id})
       LIMIT 1
    ` as any[];
    const row = rows[0];
    if (!row) return c.json({ error: 'not found' }, 404);
    return c.json({
      id: row.id,
      internalIp: row.internal_ip,
      exposedPorts: row.exposed_ports ?? [],
      orgId: row.org_id,
      state: row.state,
      deletedAt: row.deleted_at,
      metadata: { exposures: row.metadata?.exposures ?? {} },
    });
  });

  route.post('/sandboxes/:id/resume', async (c) => {
    const id = c.req.param('id');
    if (!/^sbx_[A-Za-z0-9]+$/.test(id)) return c.json({ error: 'invalid sandbox id' }, 400);
    return resume(id);
  });

  route.post('/token-revocations/check', async (c) => {
    const announcedLength = c.req.header('content-length');
    if (announcedLength && (!/^\d+$/.test(announcedLength) || Number(announcedLength) > 8_192)) {
      return c.json({ error: 'request body too large' }, 413);
    }
    let body: unknown;
    try {
      const reader = c.req.raw.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > 8_192) {
            await reader.cancel();
            return c.json({ error: 'request body too large' }, 413);
          }
          chunks.push(value);
        }
      }
      const payload = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { payload.set(chunk, offset); offset += chunk.byteLength; }
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
    } catch {
      return c.json({ error: 'invalid json' }, 400);
    }
    const token = typeof body === 'object' && body !== null ? (body as any).token : undefined;
    if (typeof token !== 'string' || token.length < 8 || token.length > 8_192) {
      return c.json({ error: 'invalid token' }, 400);
    }
    const rows = await sql`SELECT 1 FROM token_revocations WHERE token = ${token} LIMIT 1` as any[];
    return c.json({ revoked: rows.length > 0 });
  });

  return route;
}
