// The kind `cloud-providers` over a real Postgres. Run: bun test src/rekey/cloudProviders.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { encryptJson } from '../secrets';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('cloud-providers'), { pg } = rig, id = `cp_rk_${process.pid}`;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM cloud_providers WHERE id = ${id}`; await rig.down(); } }, 30_000);
const row = async () => (await pg`SELECT * FROM cloud_providers WHERE id = ${id}`)[0]!;

dbTest('the credentials of a provider open under the new key alone after a run, and nothing else changes', async () => {
  await pg`INSERT INTO cloud_providers (id, kind, name, secrets_enc) VALUES (${id}, 'x', 'rekey', ${pg.json(encryptJson({ token: 't' }) as any)})`;
  const was = await row();
  expect([opens(was.secrets_enc, null, KEYS.old), opens(was.secrets_enc)]).toEqual(['{"token":"t"}', null]);
  const r = await rig.run(), now = await row();
  expect([r.err, r.n.previous, opens(now.secrets_enc)]).toEqual(['', 0, '{"token":"t"}']);
  expect({ ...now, secrets_enc: 0 }).toEqual({ ...was, secrets_enc: 0 });
  await rig.run();
  expect(await row()).toEqual(now);
}, 30_000);
