// The kind `captcha-solutions` over a real Postgres. Run: bun test src/rekey/captchaSolutions.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { solutionAad } from '../browsers/captcha';
import { encryptWithAad } from '../secrets';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('captcha-solutions'), { pg } = rig, id = (n: number) => `cap_rk${n}_${process.pid}`;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM browser_captcha_solves WHERE org_id = ${rig.org}`; await rig.down(); } }, 30_000);
const rows = () => pg`SELECT * FROM browser_captcha_solves WHERE org_id = ${rig.org} ORDER BY id`;
const read = (r: any, keys = KEYS.settled) => r.solution_enc && opens(r.solution_enc, solutionAad(r.org_id, r.id), keys);

dbTest('a solution that nobody dropped is counted, however old it is, and opens under the new key alone after a run', async () => {
  const add = (n: number, sealed: unknown) => pg`INSERT INTO browser_captcha_solves (id, org_id, browser_id, type, mode, status, solution_enc, created_at, settled_at)
    VALUES (${id(n)}, ${rig.org}, 'brw_x', 'turnstile', 'auto', 'solved', ${sealed as any}, now() - interval '40 days', now() - interval '40 days')`;
  await add(1, pg.json(encryptWithAad('{"token":"t"}', solutionAad(rig.org, id(1))) as any)); await add(2, null);
  const was = await rows(), looked = await rig.run(['--dry-run']);
  expect([looked.code, looked.n.previous >= 1, was.map((r) => read(r, KEYS.old)), was.map((r) => read(r))]).toEqual([1, true, ['{"token":"t"}', null], [null, null]]);
  expect(await rows()).toEqual(was);
  const r = await rig.run(), now = await rows();
  expect([r.err, r.n.previous, now.map((x) => read(x))]).toEqual(['', 0, ['{"token":"t"}', null]]);
  expect(now.map((x) => ({ ...x, solution_enc: 0 }))).toEqual(was.map((x) => ({ ...x, solution_enc: 0 })));
  await rig.run();
  expect(await rows()).toEqual(now);
}, 30_000);
