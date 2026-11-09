// Volumes follow object storage, with no global switch:
//
//   - without PT_S3_* every volume route answers 503 unavailable naming PT_S3_*;
//   - with it they answer, unless the org's override says volV1: false (404),
//     and volV1: true changes nothing;
//   - stored rows for the retired flags.volumes_enabled / flags.vol_v1_enabled
//     are ignored on load and every other key still loads.
import { afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY } from '../test/integration';
import { db } from '../db/client';
import { K, cfgJson, effectiveConfig, loadConfig, orgVolumesEnabled, resetConfig, setConfig, volumesAvailable } from '../config';
import { useFakeObjectStorage, withoutObjectStorage } from '../test/objectStorage';
import { volumesRoute } from './volumes';

const RETIRED = ['flags.volumes_enabled', 'flags.vol_v1_enabled'];
const ORG = `org_volgate_${crypto.randomUUID().slice(0, 8)}`;
const ACTOR = 'volumes.objectStorage.int';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_volgate', userId: null, scopes: null }); await next(); });
app.route('/v1/volumes', volumesRoute);

afterAll(async () => {
  if (!DB_READY) return;
  await db.execute(sql`DELETE FROM app_config WHERE key IN (${RETIRED[0]}, ${RETIRED[1]})`);
  await resetConfig(K.ORG_OVERRIDES, ACTOR);
  await loadConfig();
});

dbTest('without object storage every volume route is 503 naming PT_S3_*', async () => {
  const restore = withoutObjectStorage();
  try {
    expect(volumesAvailable()).toBe(false);
    for (const [path, init] of [['/v1/volumes', {}], ['/v1/volumes/limits', {}], ['/v1/volumes', { method: 'POST', body: '{"name":"x"}' }]] as const) {
      const res = await app.request(path, init as RequestInit);
      expect(res.status).toBe(503);
      const body = await res.json() as any;
      expect(body.code).toBe('unavailable');
      expect(body.error).toContain('PT_S3_BUCKET');
    }
  } finally { restore(); }
});

dbTest('with object storage the routes answer; an org override volV1: false is 404 and true is a no-op', async () => {
  const restore = useFakeObjectStorage();
  try {
    await loadConfig();
    expect(orgVolumesEnabled(ORG)).toBe(true);
    expect((await app.request('/v1/volumes')).status).toBe(200);

    await setConfig(K.ORG_OVERRIDES, { [ORG]: { volV1: false } }, ACTOR);
    expect(orgVolumesEnabled(ORG)).toBe(false);
    expect((await app.request('/v1/volumes')).status).toBe(404);

    await setConfig(K.ORG_OVERRIDES, { [ORG]: { volV1: true } }, ACTOR);
    expect(orgVolumesEnabled(ORG)).toBe(true);
    expect((await app.request('/v1/volumes')).status).toBe(200);
  } finally {
    await resetConfig(K.ORG_OVERRIDES, ACTOR);
    restore();
  }
});

dbTest('stored rows for the retired volume flags are ignored and the rest of the config still loads', async () => {
  for (const k of RETIRED) {
    await db.execute(sql`
      INSERT INTO app_config (key, value, updated_by, updated_at)
      VALUES (${k}, 'false'::jsonb, ${ACTOR}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`);
  }
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { volMaxCount: 3 } }, ACTOR);
  await loadConfig();
  const keys = effectiveConfig().map((e) => e.key);
  for (const k of RETIRED) expect(keys).not.toContain(k);
  expect(cfgJson<Record<string, any>>(K.ORG_OVERRIDES)[ORG].volMaxCount).toBe(3);

  // Off in storage, yet volumes follow object storage alone.
  const restore = useFakeObjectStorage();
  try { expect(orgVolumesEnabled(ORG)).toBe(true); } finally { restore(); }
  const none = withoutObjectStorage();
  try { expect(orgVolumesEnabled(ORG)).toBe(false); } finally { none(); }
});
