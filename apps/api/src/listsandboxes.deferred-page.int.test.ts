// A page of the sandbox list reads the wide columns of its own rows only.
//
// The OFFSET walks the ids (index-only on sandboxes_org_created_idx); the wide
// select then reads just the page's rows. Prod 2026-11-03: an org with 51,940
// live sandboxes paged its list and four requests in 20 min ran into the 30 s
// statement timeout; at offset 5,000 the old wide read was 1,666-2,429 ms
// (3,915 buffers from disk), the deferred page 3.3 ms (5 buffers).
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { NoopLogger } from 'drizzle-orm/logger';
import type { Logger } from 'drizzle-orm/logger';
import type { Sql } from 'postgres';
import type { AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: Sql | undefined;
let orgId = '', otherOrg = '', templateId = '';
const live: string[] = [];
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId, apiKeyId: null, role: 'org', scopes: [] });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  otherOrg = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  for (let i = 0; i < 25; i++) {
    const id = await makeSandbox(pg, { orgId, templateId });
    // distinct, known creation times: newest first is reverse insertion order
    await pg`UPDATE sandboxes SET created_at = now() - ${`${i} minutes`}::interval WHERE id = ${id}`;
    if (i % 6 === 5) await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
    else live.push(id);
  }
  await makeSandbox(pg, { orgId: otherOrg, templateId });   // another org's row never shows
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN ${pg([orgId, otherOrg])})`;
  await pg`DELETE FROM sandboxes WHERE org_id IN ${pg([orgId, otherOrg])}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await cleanupOrg(pg, otherOrg);
  await pg.end();
});

const list = async (q: string) => {
  const res = await app.request(`/v1/sandboxes?${q}`);
  expect(res.status, await res.clone().text()).toBe(200);
  const body = await res.json() as any;
  return (Array.isArray(body) ? body : body.rows) as Array<{ id: string }>;
};

dbTest('paging with offset returns every live row once, newest first, and nothing else', async () => {
  const seen: string[] = [];
  for (let off = 0; off < 30; off += 7) seen.push(...(await list(`limit=7&offset=${off}`)).map((r) => r.id));
  expect(seen).toEqual(live);   // live[] is newest-first: insertion i is i minutes old
});

dbTest('the wide select reads the page\'s ids only: the OFFSET is applied to the ids, not to wide rows', async () => {
  const proto: Logger = NoopLogger.prototype;
  const orig = proto.logQuery;
  const queries: string[] = [];
  proto.logQuery = function (query: string, params: unknown[]) { queries.push(query); return orig.call(this, query, params); };
  try {
    await list('limit=5&offset=10');
  } finally {
    proto.logQuery = orig;
  }
  const wide = queries.find((q) => /select [\s\S]*"metadata"[\s\S]* from "sandboxes"/i.test(q) && /order by/i.test(q));
  expect(wide, queries.join('\n---\n')).toBeTruthy();
  // the OFFSET lives inside the id subquery; the wide select itself has none
  expect(wide!).toMatch(/"sandboxes"\."id" in \(\s*SELECT id FROM sandboxes WHERE [\s\S]*LIMIT \$\d+ OFFSET \$\d+\s*\)/);
  const sub = wide!.search(/in \(\s*SELECT id FROM sandboxes/i);
  const offsets = [...wide!.matchAll(/\boffset\b/gi)].map((m) => m.index!);
  const outerOrder = wide!.toLowerCase().lastIndexOf('order by');
  expect(offsets.length).toBe(1);
  expect(offsets[0]).toBeGreaterThan(sub);
  expect(offsets[0]).toBeLessThan(outerOrder);
});
