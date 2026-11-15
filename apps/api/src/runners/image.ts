// Runners: every fact about the runner image a VM boots, in one place: the
// global template each OS image runs from, and whether it is built on this
// deployment. A rig finding that changes any of these is a change to this
// file only.

import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { templates } from '../db/schema';

/** The global template each x64 OS image runs from (runner 2.337.0, Node 22.23.3). An image not here, or not built, cannot run. */
export const RUNNER_TEMPLATES: Readonly<Record<string, string>> = {
  '2404': 'platinum-runner-2404-2.337.0-22.23.3',
  '2204': 'platinum-runner-2204-2.337.0-22.23.3',
};

/** The ready global template id per image key. */
export async function readyRunnerTemplates(): Promise<Map<string, string>> {
  const names = Object.values(RUNNER_TEMPLATES);
  const rows = await db.select({ id: templates.id, name: templates.name }).from(templates)
    .where(and(isNull(templates.orgId), inArray(templates.name, names), eq(templates.state, 'ready')));
  const byName = new Map(rows.map((r) => [r.name, r.id]));
  const out = new Map<string, string>();
  for (const [image, name] of Object.entries(RUNNER_TEMPLATES)) {
    const id = byName.get(name);
    if (id) out.set(image, id);
  }
  return out;
}
