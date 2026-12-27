// Which app a charge is for: on the billing feed (billingEvents.ts, include=app) and in the usage per sandbox (billing.ts).
import { sql } from 'drizzle-orm';
import { db } from '../db/client';

/** An app, on the charges of its VMs. */
export type ChargedApp = { id: string; slug: string };

/**
 * The app a sandbox is a VM of, in its metadata: put there by the create, for a VM a release makes (platform.ts makeVm),
 * and by nothing else. A caller's is dropped and a copy does not carry it (api/sandboxes.ts stripReservedMetadata,
 * UNCARRIED_METADATA). Not `app_id`, which is there too: that one is the caller's to write.
 */
export const APP_VM_KEY = 'platinum_app_id';

/**
 * The apps these sandboxes are VMs of, by sandbox id, for a page of them: a read of two primary keys each.
 *
 * Read from what outlives the VM, since app_vms forgets it as it is retired: its sandbox's row, kept 30 days after
 * the delete, and the app's, which a delete keeps. A VM from before the mark names no app.
 */
export async function appsOfSandboxes(orgId: string, sandboxIds: string[], ex: { execute: (q: any) => Promise<any> } = db): Promise<Map<string, ChargedApp>> {
  const ids = [...new Set(sandboxIds)];
  if (!ids.length) return new Map();
  const rows = await ex.execute(sql`
    SELECT s.id AS sandbox_id, a.id, a.slug
      FROM sandboxes s
      JOIN apps a ON a.id = s.metadata->>${APP_VM_KEY} AND a.org_id = s.org_id
     WHERE s.org_id = ${orgId} AND s.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`) as { sandbox_id: string; id: string; slug: string }[];
  return new Map(Array.from(rows).map((r) => [r.sandbox_id, { id: r.id, slug: r.slug }]));
}
