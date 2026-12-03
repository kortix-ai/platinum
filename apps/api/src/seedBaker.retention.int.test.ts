import { afterAll, beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { desiredSnapshotNames, refreshStatefulTemplates, snapshotConfigForTemplate } from './seedBaker';

let pg: ReturnType<typeof intPg>;
let orgId = '';
const templates: string[] = [], sandboxes: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sandboxes) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of templates) await pg`DELETE FROM templates WHERE id = ${id}`;
  await cleanupOrg(pg, orgId);
  await refreshStatefulTemplates();
  await pg.end();
});

async function template(days: number) {
  const id = await makeTemplate(pg);
  templates.push(id);
  await pg`UPDATE templates SET org_id = ${orgId}, capture = 'stateful',
    created_at = now() - make_interval(days => ${days}) WHERE id = ${id}`;
  return id;
}

async function wanted(id: string, yes: boolean) {
  await refreshStatefulTemplates();
  expect((await desiredSnapshotNames()).includes(`stateful-${id}`)).toBe(yes);
  // Stateful configs resolve by template ID now (templates.name is only per-org
  // unique; cross-org same-named templates must not alias) — pass the id. The
  // factory sets name === id, so the name arg is the id here too.
  expect(snapshotConfigForTemplate(id, id) !== undefined).toBe(yes);
}

dbTest('idle stateful templates lose warm files without losing the catalogue entry', async () => {
  const id = await template(8);
  await wanted(id, false);
  const [row] = await pg`SELECT state FROM templates WHERE id = ${id}`;
  expect(row.state).toBe('ready');
  await pg`UPDATE templates SET last_used_at = now() WHERE id = ${id}`;
  await wanted(id, true);
});

dbTest('new stateful templates stay warm before their first spawn', async () => {
  await wanted(await template(0), true);
  await wanted(await template(6), true);
});

dbTest('stopped sandboxes retain old warm templates; archived ones do not', async () => {
  const id = await template(30);
  const sbx = await makeSandbox(pg, { orgId, templateId: id }, { state: 'stopped' });
  sandboxes.push(sbx);
  await wanted(id, true);
  await pg`UPDATE sandboxes SET state = 'archived' WHERE id = ${sbx}`;
  await wanted(id, false);
});

dbTest('the current global browser templates stay warm however long they sit idle; a previous recipe and an org copy age out', async () => {
  const { BROWSER_KINDS } = await import('./browsers/image');
  const desired = async () => { await refreshStatefulTemplates(); return desiredSnapshotNames(); };
  for (const { template: name, prefixes } of Object.values(BROWSER_KINDS)) {
    // Int files run in parallel: a browsers test may hold the live global row of this name. It is
    // the current recipe whatever its age, so it must be warm; only a row of our own is aged.
    const [live] = await pg`SELECT id FROM templates WHERE org_id IS NULL AND name = ${name} AND state NOT IN ('deprecated', 'failed')`;
    let current = live?.id as string | undefined;
    if (!current) {
      current = await makeTemplate(pg);
      templates.push(current);
      await pg`UPDATE templates SET name = ${name}, capture = 'stateful', last_used_at = NULL,
        created_at = now() - make_interval(days => 30) WHERE id = ${current}`;
    }
    const previous = await makeTemplate(pg);
    templates.push(previous);
    await pg`UPDATE templates SET name = ${`${prefixes[0]}00000000-00000000`}, capture = 'stateful', last_used_at = NULL,
      created_at = now() - make_interval(days => 30) WHERE id = ${previous}`;
    const orgCopy = await template(30);
    await pg`UPDATE templates SET name = ${name} WHERE id = ${orgCopy}`;
    const names = await desired();
    expect(names).toContain(`stateful-${current}`);
    expect(names).not.toContain(`stateful-${previous}`);
    expect(names).not.toContain(`stateful-${orgCopy}`);
  }
});
