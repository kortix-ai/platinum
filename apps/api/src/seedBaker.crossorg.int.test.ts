// Cross-org isolation of warm (capture='stateful') snapshots.
//
// THE BUG this pins: the warm-snapshot resolver keyed stateful configs by
// template NAME (statefulResolved: Map<name, cfg>, refreshed region-wide with
// no org filter and no deterministic order) and snapshotConfigForTemplate(name)
// resolved by name alone. templates.name is only per-org unique, so two orgs
// owning same-named ready stateful templates aliased to ONE map entry — the
// last one the unordered query happened to write. A spawn then resolved the
// snapshotName `stateful-<id>` of whichever org won the race and the host
// enqueued sandbox.restore_clone of ANOTHER org's warm VM: its rootfs, its
// guest RAM, and its baked captureEnv. Cross-org disclosure.
//
// The fix: statefulResolved is keyed by template id, snapshotConfigForTemplate
// takes the id and resolves stateful by it, and the spawn site re-asserts the
// resolved config's templateId === the org-scoped template before restoring
// (defense in depth). An index could NOT have prevented this: the collision is
// cross-org, and per-org name uniqueness is a legitimate feature (two orgs may
// own the same content-hash name). The existing per-org backstop
// (templates_org_name_live_idx, migration 0013) only stops WITHIN-org dups; the
// second describe() below pins that it still holds and that it permits exactly
// the cross-org pair this disclosure rode on.
//
// RED ON MAIN: the resolve-by-id assertions below return the WRONG (other org's)
// snapshotName when the resolver keys by name — one org's config overwrites the
// other's in the map, so the two spawns resolve the SAME stateful-<id>.

import { afterAll, beforeAll, expect, describe } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from './test/factories';
import { bakeSourceWhere, refreshStatefulTemplates, snapshotConfigForTemplate } from './seedBaker';
import { db } from './db/client';
import { templates } from './db/schema';
import { sql } from 'drizzle-orm';

const COLLIDE = 'collide-stateful-tpl';

let pg: ReturnType<typeof intPg>;
let orgA = '', orgB = '';
const made: string[] = [];

async function statefulTemplate(orgId: string, name: string, state = 'ready'): Promise<string> {
  const id = await makeTemplate(pg);
  made.push(id);
  await pg`UPDATE templates SET org_id = ${orgId}, name = ${name}, capture = 'stateful',
            state = ${state}, created_at = now() WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of made) await pg`DELETE FROM templates WHERE id = ${id}`;
  await cleanupOrg(pg, orgA);
  await cleanupOrg(pg, orgB);
  await refreshStatefulTemplates();
  await pg.end();
});

describe('cross-org stateful snapshot resolution', () => {
  dbTest('a spawn resolves ONLY its own org template, never a same-named sibling', async () => {
    const idA = await statefulTemplate(orgA, COLLIDE);
    const idB = await statefulTemplate(orgB, COLLIDE);
    await refreshStatefulTemplates();

    const cfgA = snapshotConfigForTemplate(COLLIDE, idA);
    const cfgB = snapshotConfigForTemplate(COLLIDE, idB);

    // Each org gets its OWN snapshot — the whole point.
    expect(cfgA?.snapshotName).toBe(`stateful-${idA}`);
    expect(cfgA?.templateId).toBe(idA);
    expect(cfgB?.snapshotName).toBe(`stateful-${idB}`);
    expect(cfgB?.templateId).toBe(idB);

    // The isolation property stated plainly: org A's spawn can never carry org
    // B's snapshotName (which is what the host restores). RED when keyed by name
    // — both resolve to the single surviving map entry, so these are equal.
    expect(cfgA?.snapshotName).not.toBe(cfgB?.snapshotName);
    expect(cfgA?.snapshotName).not.toBe(`stateful-${idB}`);
    expect(cfgB?.snapshotName).not.toBe(`stateful-${idA}`);
  });

  dbTest('a by-name lookup WITHOUT an id never guesses a stateful snapshot', async () => {
    const idA = await statefulTemplate(orgA, 'solo-stateful-tpl');
    await refreshStatefulTemplates();
    // With the id it resolves…
    expect(snapshotConfigForTemplate('solo-stateful-tpl', idA)?.snapshotName).toBe(`stateful-${idA}`);
    // …without it, no by-name guess (the secure default — a caller that cannot
    // name the id is not entitled to a stateful snapshot).
    expect(snapshotConfigForTemplate('solo-stateful-tpl')).toBeUndefined();
  });
});

describe('the warm bake boots the template it names', () => {
  dbTest("a newer same-named template in another org is never baked with the victim's capture_env", async () => {
    // Before: the bake took the newest ready row with the NAME, any org. Org B derives a template under org A's
    // stateful name; B's image would boot with A's capture_env and be saved as A's stateful-<id> snapshot.
    const victim = await statefulTemplate(orgA, 'bake-victim-tpl');
    await Bun.sleep(5);
    const attacker = await statefulTemplate(orgB, 'bake-victim-tpl');
    await refreshStatefulTemplates();
    const cfg = snapshotConfigForTemplate('bake-victim-tpl', victim)!;
    expect(cfg.templateId).toBe(victim);
    const [picked] = await db.select({ id: templates.id }).from(templates)
      .where(bakeSourceWhere(cfg)).orderBy(sql`created_at DESC`).limit(1);
    expect(picked?.id).toBe(victim);
    expect(picked?.id).not.toBe(attacker);
    // A platform pool (no templateId) never resolves an org's template by name.
    const [pool] = await db.select({ id: templates.id }).from(templates)
      .where(bakeSourceWhere({ template: 'bake-victim-tpl' })).limit(1);
    expect(pool).toBeUndefined();
    expect(snapshotConfigForTemplate('kortix-computer', undefined, orgB)).toBeUndefined();
    expect(snapshotConfigForTemplate('kortix-computer', undefined, null)?.snapshotName).toBe('warm-kortix-16g');
  });
});

describe('per-org name backstop (templates_org_name_live_idx, 0013)', () => {
  dbTest('a second LIVE row with the same (org, name) is rejected', async () => {
    const name = 'uniq-probe-tpl';
    await statefulTemplate(orgA, name);                 // first ready row — OK

    // A second ready row for the SAME org+name must violate the partial unique
    // backstop that already guards this on main (migration 0013).
    const dupId = await makeTemplate(pg);
    made.push(dupId);
    let threw = '';
    try {
      await pg`UPDATE templates SET org_id = ${orgA}, name = ${name}, state = 'ready' WHERE id = ${dupId}`;
    } catch (e: any) {
      threw = `${e?.code ?? ''} ${e?.message ?? e}`;
    }
    expect(threw).toContain('23505');                        // unique_violation
    expect(threw).toContain('templates_org_name_live_idx');  // the existing backstop

    // Another ORG may hold the same name — per-org, not global.
    const idB = await statefulTemplate(orgB, name);
    expect(idB).toBeTruthy();

    // And a DEAD row (deprecated/failed) may reuse the name within the same org
    // — the predicate excludes them, so rebuild lineages don't collide.
    await pg`UPDATE templates SET state = 'deprecated', org_id = ${orgA}, name = ${name} WHERE id = ${dupId}`;
    const [row] = await pg`SELECT state FROM templates WHERE id = ${dupId}`;
    expect(row.state).toBe('deprecated');
  });
});
