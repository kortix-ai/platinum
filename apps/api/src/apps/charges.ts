// Which app a charge is for: on the billing feed (billingEvents.ts, include=app) and in the usage per sandbox (billing.ts).
import { sql } from 'drizzle-orm';
import { db } from '../db/client';

/** An app, on the charges of its VMs. */
export type ChargedApp = { id: string; slug: string };

/**
 * The apps these sandboxes are VMs of, by sandbox id, for a page of them: a read of three primary keys each.
 *
 * An app's VM, its release command's too, is made from the image of one of the app's releases (templates.app_id,
 * which no request can set) and carries the app's id from its create (platform.ts vmCreateBody). It takes both: a
 * sandbox made by hand from that image is not the app's, and metadata is the caller's to write. Nor is a copy of a
 * VM, which carries both and says what it was copied from.
 *
 * Read from what outlives the VM, since app_vms forgets it as it is retired: its sandbox's row, kept 30 days after
 * the delete with the image it was made from, and the app's, which a delete keeps.
 */
export async function appsOfSandboxes(orgId: string, sandboxIds: string[], ex: { execute: (q: any) => Promise<any> } = db): Promise<Map<string, ChargedApp>> {
  const ids = [...new Set(sandboxIds)];
  if (!ids.length) return new Map();
  const rows = await ex.execute(sql`
    SELECT s.id AS sandbox_id, a.id, a.slug
      FROM sandboxes s
      JOIN templates t ON t.id = s.template_id
      JOIN apps a ON a.id = t.app_id AND a.org_id = s.org_id
     WHERE s.org_id = ${orgId} AND s.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
       AND s.metadata->>'app_id' = a.id AND NOT s.metadata ?| array['clonedFrom', 'forkedFrom']`) as { sandbox_id: string; id: string; slug: string }[];
  return new Map(Array.from(rows).map((r) => [r.sandbox_id, { id: r.id, slug: r.slug }]));
}
