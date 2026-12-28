// The kind `browser-signing-keys` over a real Postgres. Run: bun test src/rekey/browserSigningKeys.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { keyAad } from '../browsers/signingKeys';
import { encryptWithAad } from '../secrets';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('browser-signing-keys'), { pg } = rig, kid = (n: number) => `kid${n}-${process.pid}`;
let other = '';
beforeAll(async () => { if (DB_READY) { await rig.up(); other = await makeOrg(pg); } }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM browser_signing_keys WHERE org_id = ANY(${[rig.org, other]})`; await cleanupOrg(pg, other); await rig.down(); } }, 30_000);
const rows = () => pg`SELECT * FROM browser_signing_keys WHERE org_id = ANY(${[rig.org, other]}) ORDER BY kid, org_id = ${other}`;
const read = (r: any, keys = KEYS.settled) => opens(r.private_key_enc, keyAad(r.org_id, r.kid), keys);

dbTest('the keys open under the new key alone after a run, two organizations with the same key included, also one row at a time', async () => {
  for (const [org, n] of [[rig.org, 1], [other, 1], [rig.org, 2], [other, 2], [other, 3]] as const) await pg`INSERT INTO browser_signing_keys (org_id, kid, x, private_key_enc, source, signature_agent, agent_type, directory_id, lineage)
    VALUES (${org}, ${kid(n)}, 'x', ${pg.json(encryptWithAad(`${org === other ? 'other' : 'own'}-${n}`, keyAad(org, kid(n))) as any)}, 'uploaded', 'https://a.test', 'own', 'wbd_x', ${kid(n)})`;
  const all = ['own-1', 'other-1', 'own-2', 'other-2', 'other-3'], was = await rows();
  expect([was.map((r) => read(r, KEYS.old)), was.map((r) => read(r))]).toEqual([all, all.map(() => null)]);
  const r = await rig.run([], KEYS.rotating, 1), now = await rows();
  expect([r.err, r.n.previous, now.map((x) => read(x))]).toEqual(['', 0, all]);
  expect(now.map((x) => ({ ...x, private_key_enc: 0 }))).toEqual(was.map((x) => ({ ...x, private_key_enc: 0 })));
  await rig.run();
  expect(await rows()).toEqual(now);
}, 30_000);
