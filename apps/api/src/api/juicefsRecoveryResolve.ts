/**
 * The operator surface for a Shared Volume delete parked awaiting manual
 * recovery.
 *
 * Every existing admin JuiceFS surface is either read-only (admin.ts's
 * `/juicefs/*` summaries) or a RE-DRIVE: `/juicefs/operations/:id/resolve`
 * `action=resume` sends the operation back at the host, and its `abandon`
 * branch is a hard 409 on purpose — releasing an attachment lease no one
 * verified is worse than leaving it held. Neither helps a delete whose host
 * keeps answering "recovery phase remains unproven": resume re-parks it, and
 * there is nothing to release.
 *
 * What was missing is the third thing: an operator who has LOOKED at the
 * filesystem stating what they found, and the control plane applying exactly
 * that. On 2026-09-19 three such deletes parked on the dev rig, held three of
 * one organization's five volume slots, and were cleared by hand-written SQL,
 * because this route did not exist.
 *
 * DESIGN NOTES
 *   - Not gated on `juicefsDevelopmentEnvironment()`, unlike its neighbour
 *     juicefsRecoveryAdmin.ts. That gate is right for filesystem-recovery
 *     surfaces that only mean anything in the Development namespace; it is
 *     wrong here, because a parked delete is a durable operator obligation and
 *     hiding the only route that discharges it behind an environment flag is
 *     precisely how three volumes ended up needing hand-SQL.
 *   - The operator states the outcome. There is no default, no "auto", and no
 *     inference from the host's redacted error text.
 *   - Idempotent by end state, and it refuses an operation that is not parked.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthCtx } from '../auth';
import { audit } from '../audit';
import { JuicefsParkedResolutionError, listParkedJuicefsOperations } from '../juicefsParkedRecovery';
import { resolveParkedJuicefsOperation } from '../juicefsParkedResolution';

const Resolve = z.object({
  // Spelled as a claim about the filesystem, not as an action on a row, so the
  // audit entry records what the operator ASSERTED rather than what they
  // clicked. `namespace_removed` settles the delete; `namespace_retained`
  // abandons it and returns the volume to service.
  outcome: z.enum(['namespace_removed', 'namespace_retained']),
  // Free-text operator context (ticket id, what they checked). Bounded and
  // stored only on the audit row, never on a tenant-visible field.
  note: z.string().max(500).optional(),
}).strict();

export const juicefsRecoveryResolveRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .use('*', async (c, next) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'super-admin only', code: 'forbidden' }, 403);
    await next();
  })
  /** Everything currently parked, oldest obligation first. */
  .get('/juicefs/parked-operations', async (c) => {
    const raw = Number(c.req.query('limit'));
    const operations = await listParkedJuicefsOperations({ limit: Number.isFinite(raw) ? raw : undefined });
    return c.json({ operations, count: operations.length });
  })
  .post('/juicefs/parked-operations/:id/resolve', async (c) => {
    const operationId = c.req.param('id');
    const parsed = Resolve.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({
        error: 'outcome must be exactly one of namespace_removed (the export is gone; settle the delete) or namespace_retained (the export is still there; abandon the delete)',
        code: 'bad_request',
      }, 400);
    }
    try {
      const result = await resolveParkedJuicefsOperation({ operationId, outcome: parsed.data.outcome });
      // sync: true — this is the only record that a human, not a receipt,
      // decided a tenant's volume was gone. It must not be lost to a buffered
      // flush if the process dies right after the transaction commits.
      await audit(c, 'juicefs.parked_operation_resolved', {
        orgId: result.org_id,
        resourceType: 'juicefs_volume_operation',
        resourceId: result.operation_id,
        metadata: {
          outcome: result.outcome,
          applied: result.applied,
          volume_id: result.volume_id,
          volume_state: result.volume_state,
          volume_slot_freed: result.volume_slot_freed,
          note: parsed.data.note ?? null,
        },
        sync: true,
      });
      return c.json({ ok: true, ...result }, 200);
    } catch (error) {
      if (error instanceof JuicefsParkedResolutionError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      throw error;
    }
  });
