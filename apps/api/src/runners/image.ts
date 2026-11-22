// Runners: every fact about the runner image a VM boots, in one place: the
// global template each OS image runs from, and whether it is built on this
// deployment. A rig finding that changes any of these is a change to this
// file only.

import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { templates } from '../db/schema';
import { runnerTemplateName } from './images/recipe';
import { IMAGES } from './labels';

/** The global template each x64 OS image runs from (images/recipe.ts names it; apps/api/scripts/runner-images.ts builds it). An image not here, or not built, cannot run. */
export const RUNNER_TEMPLATES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(IMAGES).filter(([, i]) => i.arch === 'x64').map(([image]) => [image, runnerTemplateName(image)]),
);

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
