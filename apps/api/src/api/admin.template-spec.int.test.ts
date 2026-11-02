// The admin LIST endpoints must not ship templates.build_spec.
//
// 2026-10-26: overview.json, polled by the panel every 5000 ms, had grown to
// 4.88 MB — 3.51 MB of it the 50-row templates list — and took 2.5-10 s on prod.
// Templates built by an image builder that inlines copied files carry ~790 KB
// of build_spec each, and the panel never renders it. The lists now serve
// buildSpecBytes instead; the full spec stays available per template.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeTemplate } from '../test/factories';
import { adminRoute } from './admin';

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';

// Large enough to be TOASTed out of line, and unmistakable on the wire.
const CANARY = 'this-build-step-must-never-be-served-by-a-list-endpoint';
const SPEC = { steps: Array.from({ length: 40 }, (_, i) => ({ type: 'run', cmd: `${CANARY}-${i}-${'x'.repeat(4000)}` })) };

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', apiKeyId: null }); await next(); });
app.route('/a', adminRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  TPL = await makeTemplate(pg);
  await pg`UPDATE templates SET build_spec = ${pg.json(SPEC)}, image = 'keep-me:latest' WHERE id = ${TPL}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg.end();
});

function rowOf(rows: any[]): any {
  const r = rows.find((x) => x.id === TPL);
  expect(r).toBeDefined();
  return r;
}

for (const [name, path, pick] of [
  ['overview.json', '/a/overview.json', (j: any) => j.templates],
  ['templates.json', '/a/templates.json', (j: any) => j.rows],
] as const) {
  dbTest(`${name} serves the spec's size, not the spec`, async () => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(CANARY);
    const row = rowOf(pick(JSON.parse(text)));
    expect('buildSpec' in row).toBe(false);
    expect(row.buildSpecBytes).toBeGreaterThan(0);
    // The columns the panel renders are still there.
    expect(row.image).toBe('keep-me:latest');
    expect(row.state).toBe('ready');
    expect(row.rootfsPath).toBe('/x/rootfs.ext4');
  });
}

dbTest('a template with no spec reports null size', async () => {
  await pg!`UPDATE templates SET build_spec = NULL WHERE id = ${TPL}`;
  try {
    const row = rowOf((await (await app.request('/a/templates.json')).json() as any).rows);
    expect(row.buildSpecBytes).toBeNull();
  } finally {
    await pg!`UPDATE templates SET build_spec = ${pg!.json(SPEC)} WHERE id = ${TPL}`;
  }
});

dbTest('build-spec.json serves one template\'s full spec on demand', async () => {
  const res = await app.request(`/a/templates/${TPL}/build-spec.json`);
  expect(res.status).toBe(200);
  const body: any = await res.json();
  expect(body.id).toBe(TPL);
  expect(body.buildSpec).toEqual(SPEC);
  expect((await app.request('/a/templates/tpl_does_not_exist/build-spec.json')).status).toBe(404);
});
