// Templates in the API (apps/templates.ts has what a file may say).
// Run: bun test src/api/apps.templates.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from '../apps/testRig';
import { appTemplates, templateView } from '../apps/templates';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
beforeAll(async () => { if (DB_READY) await rig.up(); });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

dbTest('are listed for an organization that has Apps, and for no other', async () => {
  // Not read as the id of an app.
  expect(await rig.call('GET', '/templates')).toMatchObject({ status: 200, body: { templates: appTemplates().map(templateView) } });
  const { K, resetConfig, setConfig } = await import('../config');
  await resetConfig(K.APPS_ENABLED, 'templates-test');
  expect((await rig.call('GET', '/templates')).status).toBe(404);
  await setConfig(K.APPS_ENABLED, true, 'templates-test');
});
