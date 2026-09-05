import { Hono } from 'hono';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { audit } from '../audit';
import { db } from '../db/client';
import { juicefsFilesystemRecoveryEpochs } from '../db/schema';
import { juicefsDevelopmentEnvironment } from '../config';
import { JuicefsRecoveryResumeError, resumeJuicefsFilesystemRecovery } from '../juicefsQuotaRecovery';
import { JuicefsFilesystemAckRecoveryError, verifyJuicefsFilesystemRecoveryAck } from '../juicefsFilesystemAckRecovery';

const identity = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const Resume = z.object({ incident_id: identity, source_host_id: identity, lease_id: identity }).strict();

export const juicefsRecoveryAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .use('*', async (c, next) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'super-admin only', code: 'forbidden' }, 403);
    if (!juicefsDevelopmentEnvironment()) return c.json({ error: 'no such route', code: 'not_found' }, 404);
    await next();
  })
  .get('/juicefs/filesystem-recovery', async c => {
    const [epoch] = await db.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, 'development')).limit(1);
    return c.json({ recovery: epoch ?? null });
  })
  .post('/juicefs/filesystem-recovery/verify-ack', async c => {
    const parsed = Resume.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'exact incident_id, source_host_id and lease_id are required', code: 'bad_request' }, 400);
    try {
      const body = parsed.data;
      const result = await verifyJuicefsFilesystemRecoveryAck({ incidentId: body.incident_id, sourceHostId: body.source_host_id, leaseId: body.lease_id });
      await audit(c, 'juicefs.filesystem_recovery_ack_verify', { resourceType: 'juicefs_recovery', resourceId: body.incident_id,
        metadata: { source_host_id: body.source_host_id, queued: result.queued, verified: result.verified } });
      return c.json(result, result.queued ? 202 : 200);
    } catch (error) {
      if (error instanceof JuicefsFilesystemAckRecoveryError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  })
  .post('/juicefs/filesystem-recovery/resume', async c => {
    const parsed = Resume.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'exact incident_id, source_host_id and lease_id are required', code: 'bad_request' }, 400);
    try {
      const body = parsed.data;
      const result = await resumeJuicefsFilesystemRecovery({ incidentId: body.incident_id, sourceHostId: body.source_host_id, leaseId: body.lease_id });
      await audit(c, 'juicefs.filesystem_recovery_resume', { resourceType: 'juicefs_recovery', resourceId: body.incident_id,
        metadata: { source_host_id: body.source_host_id, resumed: result.resumed } });
      return c.json(result, result.resumed ? 202 : 200);
    } catch (error) {
      if (error instanceof JuicefsRecoveryResumeError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  });
