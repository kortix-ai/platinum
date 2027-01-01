// The kind `browser-credentials` over a real Postgres. Run: bun test src/rekey/browserCredentials.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { credentialAad } from '../browsers/credentials';
import { encryptWithAad } from '../secrets';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('browser-credentials'), { pg } = rig, id = (n: number) => `bcr_rk${n}_${process.pid}`;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM browser_credentials WHERE org_id = ${rig.org}`; await rig.down(); } }, 30_000);
const rows = () => pg`SELECT * FROM browser_credentials WHERE org_id = ${rig.org} ORDER BY id`;
const read = (r: any, keys = KEYS.settled) => opens(r.secret_enc, credentialAad(r.org_id, r.id, r.origins, r.login_url), keys);

dbTest('a stored login opens under the new key alone after a run, in its own row only; one whose origins were changed is named and stays', async () => {
  const add = (n: number, origins: string[], login: string | null, sealedFor = origins) => pg`INSERT INTO browser_credentials (id, org_id, name, origins, login_url, secret_enc)
    VALUES (${id(n)}, ${rig.org}, ${`c${n}`}, ${pg.json(origins)}, ${login}, ${pg.json(encryptWithAad(`secret-${n}`, credentialAad(rig.org, id(n), sealedFor, login)) as any)})`;
  await add(1, ['https://a.test', 'https://b.test'], 'https://a.test/login'); await add(2, ['https://a.test'], null); await add(3, ['https://evil.test'], null, ['https://a.test']);
  const was = await rows();
  expect([was.map((r) => read(r, KEYS.old)), was.map((r) => read(r))]).toEqual([['secret-1', 'secret-2', null], [null, null, null]]);
  const r = await rig.run(), now = await rows();
  expect([r.err, r.code, r.lines.filter((l) => l.includes(id(3)))]).toEqual(['', 1, [`UNREADABLE browser-credentials ${id(3)}: neither key opens it`]]);
  expect(now.map((x) => read(x))).toEqual(['secret-1', 'secret-2', null]);
  expect(now[0]!.secret_enc.v).toBe(2);
  expect(now.map((x) => ({ ...x, secret_enc: 0 }))).toEqual(was.map((x) => ({ ...x, secret_enc: 0 })));
  expect(now[2]).toEqual(was[2]);
  await rig.run();
  expect(await rows()).toEqual(now);
}, 30_000);
