// Which app a charge is for: on the billing feed (billingEvents.ts, include=app) and in the usage per sandbox (billing.ts).
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import type { AppRow } from './state';

/** An app, on the charges of its VMs. `pull_request`: the VM is of the app's preview for that one, by its number. */
export type ChargedApp = { id: string; slug: string; pull_request?: number };

/**
 * The app a sandbox is a VM of, in its metadata: put there by the create, for a VM a release makes (platform.ts makeVm),
 * and by nothing else. A caller's is dropped and a copy does not carry it (api/sandboxes.ts stripReservedMetadata,
 * UNCARRIED_METADATA). Not `app_id`, which is there too: that one is the caller's to write.
 */
export const APP_VM_KEY = 'platinum_app_id';
/** Beside it on a preview's VM: the number of its pull request. */
export const APP_PREVIEW_KEY = 'platinum_app_pull_request';
/** Beside it on the VM of a cron job's run: the job. No caller can write this one either, or it could keep a sandbox out of the audit log. */
export const APP_CRON_KEY = 'platinum_app_cron';

/**
 * Whether what a host says of this command stays out of the audit log: it made or deleted the VM of a cron job's run. That
 * has its history in app_cron_runs, and a job of every minute would push what people did out of the log. Whatever else is
 * done to such a VM was asked for by somebody, and is written as for any. unauditedSql: the same, asked of the database.
 */
export const unaudited = (op: string, metadata: unknown): boolean =>
  (op === 'sandbox.create' || op === 'sandbox.delete') && !!(metadata as Record<string, unknown> | null | undefined)?.[APP_CRON_KEY];
export const unauditedSql = (op: SQL, metadata: SQL): SQL<boolean> =>
  sql<boolean>`(${op} IN ('sandbox.create', 'sandbox.delete') AND COALESCE(${metadata}->>${APP_CRON_KEY}, '') <> '')`;

/** What marks the VMs of an app. A preview's are charged to the app it is of: its owner knows that one, and it is still there when the preview is gone. */
export const chargedTo = (a: Pick<AppRow, 'id' | 'previewOf' | 'previewNumber'>): Record<string, string | number> => ({
  [APP_VM_KEY]: a.previewOf ?? a.id, ...(a.previewNumber === null ? {} : { [APP_PREVIEW_KEY]: a.previewNumber }),
});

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
    SELECT s.id AS sandbox_id, a.id, a.slug, (s.metadata->>${APP_PREVIEW_KEY})::int AS pull_request
      FROM sandboxes s
      JOIN apps a ON a.id = s.metadata->>${APP_VM_KEY} AND a.org_id = s.org_id
     WHERE s.org_id = ${orgId} AND s.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`) as { sandbox_id: string; id: string; slug: string; pull_request: number | null }[];
  return new Map(Array.from(rows).map((r) => [r.sandbox_id, { id: r.id, slug: r.slug, ...(r.pull_request === null ? {} : { pull_request: r.pull_request }) }]));
}
