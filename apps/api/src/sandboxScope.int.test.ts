// Integration tests for sandbox-scope MEMBERSHIP, against a REAL Postgres.
//
// `inScope` is the single decision behind every confined request: the route
// gate, the terminal PTY upgrade, list filtering and child creation all reduce
// to it. So the cases that matter are the ones where it must say NO — a
// sibling, a grandchild, another tenant's box, an id that does not exist.
//
// Note the grandchild case: the model is deliberately ONE level (a sandbox and
// its children). A grandchild is OUT of scope, and that is asserted rather than
// assumed, because "children" quietly becoming "descendants" would widen every
// key already issued.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { inScope } from './sandboxScope';

let pg: ReturnType<typeof postgres> | null = null;
let orgA = '', orgB = '', tpl = '';
let root = '', child = '', grandchild = '', sibling = '', otherOrgBox = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  tpl  = await makeTemplate(pg);

  root       = await makeSandbox(pg, { orgId: orgA, templateId: tpl });
  child      = await makeSandbox(pg, { orgId: orgA, templateId: tpl });
  grandchild = await makeSandbox(pg, { orgId: orgA, templateId: tpl });
  sibling    = await makeSandbox(pg, { orgId: orgA, templateId: tpl });   // same org, unrelated
  otherOrgBox = await makeSandbox(pg, { orgId: orgB, templateId: tpl });

  await pg`UPDATE sandboxes SET parent_id = ${root}  WHERE id = ${child}`;
  await pg`UPDATE sandboxes SET parent_id = ${child} WHERE id = ${grandchild}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN (${orgA}, ${orgB}))`;
  await pg`UPDATE sandboxes SET parent_id = NULL WHERE org_id IN (${orgA}, ${orgB})`;
  await pg`DELETE FROM sandboxes WHERE org_id IN (${orgA}, ${orgB})`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, orgA);
  await cleanupOrg(pg, orgB);
  await pg.end();
});

dbTest('the scoped sandbox itself is in scope', async () => {
  expect(await inScope(root, [root])).toBe(true);
});

dbTest('a direct child is in scope', async () => {
  expect(await inScope(child, [root])).toBe(true);
});

dbTest('a GRANDCHILD is OUT of scope — the model is one level', async () => {
  expect(await inScope(grandchild, [root])).toBe(false);
});

dbTest('an unrelated sandbox in the SAME org is out of scope', async () => {
  // The whole point of the feature: holding a key for one box must not hand you
  // the rest of the org.
  expect(await inScope(sibling, [root])).toBe(false);
});

dbTest("another tenant's sandbox is out of scope", async () => {
  expect(await inScope(otherOrgBox, [root])).toBe(false);
});

dbTest('a child is not in scope of its own sibling', async () => {
  expect(await inScope(child, [sibling])).toBe(false);
});

dbTest('the parent is NOT in scope of a key scoped to its child (no climbing up)', async () => {
  expect(await inScope(root, [child])).toBe(false);
});

dbTest('unknown ids and empty scopes fail CLOSED, and never throw', async () => {
  expect(await inScope('sbx_does_not_exist', [root])).toBe(false);
  expect(await inScope(root, [])).toBe(false);
  expect(await inScope('', [root])).toBe(false);
});
