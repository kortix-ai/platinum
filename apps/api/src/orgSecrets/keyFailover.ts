// Several keys behind one placeholder: the control plane's half.
//
// A further key is an ordinary binding of its own secret, marked with the alias
// it stands in for (`fallback_for`) and its place in the order (`fallback_rank`).
// So rotation, revocation, the epoch bump and the lease cover it as they cover
// any binding, and the sandbox's env never names it (placeholderEnv.ts). The host
// decides per request which key is used (host-agent egressfailover.go) and
// reports what it found on its next lease request; recordKeyEvents stores that.

import { and, eq, gt, inArray, isNull, max } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { orgSecrets, sandboxSecretBindings } from './schema';

/** The alias a fallback gets when the caller names none. The '-' keeps it out
 *  of the names an env var can have, so it never meets a placeholder alias. */
export const fallbackAlias = (first: string, rank: number): string => `${first}-${rank + 1}`;

/**
 * One event of a host's lease request. Lenient on purpose: a malformed list is
 * dropped, never a reason to refuse the lease it rides on.
 */
export const KeyEvents = z.array(z.object({
  sandboxId: z.string().max(128),
  kind: z.enum(['exhausted', 'switched']),
  bindingId: z.string().max(64),
  fromBindingId: z.string().max(64).optional(),
  reason: z.enum(['out_of_credit', 'spend_limit']).optional(),
  cooldownSeconds: z.number().optional(),
})).max(256).optional().catch(undefined);
export type KeyEvent = NonNullable<z.infer<typeof KeyEvents>>[number];

type EventBinding = {
  id: string; sandboxId: string; orgId: string; secretId: string; envName: string; fallbackFor: string | null;
};

/**
 * Store what a host reported. `bindings` are the live bindings of sandboxes the
 * caller has already matched to that host, so an event naming any other binding
 * is ignored. Never throws: reporting must not cost a host its lease.
 */
export async function recordKeyEvents(events: readonly KeyEvent[], bindings: readonly EventBinding[], now: Date): Promise<void> {
  const byId = new Map(bindings.map((b) => [b.id, b]));
  const known = events.flatMap((e) => {
    const b = byId.get(e.bindingId);
    const from = e.fromBindingId ? byId.get(e.fromBindingId) : undefined;
    return b && b.sandboxId === e.sandboxId && (!from || from.sandboxId === b.sandboxId) ? [{ e, b, from }] : [];
  });
  if (!known.length) return;
  try {
    const { auditRaw } = await import('../audit');   // only the rare request that carries an event needs it
    const ids = [...new Set(known.flatMap(({ b, from }) => [b.secretId, ...(from ? [from.secretId] : [])]))];
    const names = new Map((await db.select({ id: orgSecrets.id, name: orgSecrets.name }).from(orgSecrets)
      .where(inArray(orgSecrets.id, ids))).map((s) => [s.id, s.name]));
    for (const { e, b, from } of known) {
      const env = b.fallbackFor ?? b.envName;
      if (e.kind === 'exhausted') {
        const until = new Date(now.getTime() + Math.min(3600, Math.max(1, e.cooldownSeconds ?? 600)) * 1000);
        await db.update(sandboxSecretBindings).set({ exhaustedUntil: until }).where(eq(sandboxSecretBindings.id, b.id));
        await auditRaw({
          orgId: b.orgId, action: 'secret.exhausted', resourceType: 'secret', resourceId: b.secretId,
          metadata: { name: names.get(b.secretId) ?? null, env, sandbox_id: b.sandboxId, reason: e.reason ?? null, until: until.toISOString() },
        });
      } else {
        await auditRaw({
          orgId: b.orgId, action: 'sandbox.key_switch', resourceType: 'sandbox', resourceId: b.sandboxId,
          metadata: {
            env, from: from ? names.get(from.secretId) ?? null : null, to: names.get(b.secretId) ?? null,
            from_secret_id: from?.secretId ?? null, to_secret_id: b.secretId,
          },
        });
      }
    }
  } catch (e: any) {
    console.warn(`[secrets] recording key events failed: ${e?.message ?? e}`);
  }
}

/** Of these secrets, the ones a sandbox of the org recently found out of
 *  credit, and until when they are passed over. This region's sandboxes only. */
export async function exhaustedSecrets(orgId: string, secretIds: readonly string[], now = new Date()): Promise<Map<string, Date>> {
  if (!secretIds.length) return new Map();
  const rows = await db.select({ id: sandboxSecretBindings.secretId, until: max(sandboxSecretBindings.exhaustedUntil) })
    .from(sandboxSecretBindings).where(and(
      inArray(sandboxSecretBindings.secretId, [...secretIds]), isNull(sandboxSecretBindings.revokedAt),
      eq(sandboxSecretBindings.orgId, orgId), gt(sandboxSecretBindings.exhaustedUntil, now),
    )).groupBy(sandboxSecretBindings.secretId);
  return new Map(rows.flatMap((r) => (r.until ? [[r.id, r.until] as const] : [])));
}
