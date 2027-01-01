// The kind `browser-profiles` over a real Postgres. Run: bun test src/rekey/browserProfiles.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { archiveAad, sealDataKey } from '../browsers/profileArchive';
import { profileAad } from '../browsers/profiles';
import { encryptWithAad, parseSecretKeys, secretsKeyId } from '../secrets';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('browser-profiles'), { pg } = rig, id = (n: number) => `bpf_rk${n}_${process.pid}`;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM browser_profiles WHERE org_id = ${rig.org}`; await rig.down(); } }, 30_000);
const rows = () => pg`SELECT * FROM browser_profiles WHERE org_id = ${rig.org} ORDER BY id`;
const state = (r: any) => r.state_enc && opens(r.state_enc, profileAad(r.org_id, r.id));
const deks = (r: any) => r.archives.map((a: any) => a.dek && opens(a.dek, archiveAad(r.org_id, r.id, a.version)));

dbTest('the state of a profile and the key of each archive open under the new key alone after a run, and the row says which key that is', async () => {
  const data = [1, 2].map((n) => Buffer.alloc(32, n)), large = JSON.stringify({ cookies: [], origins: 'x'.repeat(4 * 1024 * 1024 - 100) });
  const version = (n: number, v: number) => ({ version: v, bucket: 'b', key: `k${v}`, ...sealDataKey(data[v - 1]!, archiveAad(rig.org, id(n), v)), bytes: 5, files: 1 });
  const add = (n: number, text: string | null, archives: unknown) => pg`INSERT INTO browser_profiles (id, org_id, name, state_enc, archives)
    VALUES (${id(n)}, ${rig.org}, ${`p${n}`}, ${text && pg.json(encryptWithAad(text, profileAad(rig.org, id(n))) as any)}, ${pg.json(archives as any)})`;
  await add(1, large, []); await add(2, null, [version(2, 1), version(2, 2)]); await add(3, null, []);
  // One version that is nothing beside one that is.
  await add(4, 'four', [null, version(4, 2), { version: 3, bucket: 'b' }]);
  const was = await rows();
  expect([was.map(state), deks(was[1])]).toEqual([[null, null, null, null], [null, null]]);
  const r = await rig.run(), now = await rows(), fp = secretsKeyId(parseSecretKeys(KEYS.settled));
  expect([r.err, r.n.previous, r.lines.filter((l) => l.startsWith('UNREADABLE') && l.includes(`_${process.pid}`))]).toEqual(['', 0, [`UNREADABLE browser-profiles ${id(4)}: neither key opens it`]]);
  expect(now.map(state)).toEqual([large, null, null, 'four']);
  expect(deks(now[1])).toEqual(data.map((d) => d.toString('base64')));
  expect(now[1]!.archives.map((a: any) => [a.kid, was[1]!.archives[0].kid === a.kid])).toEqual([[fp, false], [fp, false]]);
  expect(now[3]!.archives).toEqual([null, { ...was[3]!.archives[1], dek: now[3]!.archives[1].dek, kid: fp }, was[3]!.archives[2]]);
  const rest = (x: any) => ({ ...x, state_enc: 0, archives: x.archives.map((a: any) => a && { ...a, dek: 0, kid: 0 }) });
  expect(now.map(rest)).toEqual(was.map(rest));
  expect(now[2]).toEqual(was[2]);
  await rig.run();
  expect(await rows()).toEqual(now);
}, 30_000);

dbTest('an archive with a number that would come back as another one: its profile stays as it is, state too, is named and counted', async () => {
  const key = Buffer.alloc(32, 7), version = { version: 1, bucket: 'b', key: 'k', ...sealDataKey(key, archiveAad(rig.org, id(5), 1)), files: 1 };
  await pg`INSERT INTO browser_profiles (id, org_id, name, state_enc, archives) VALUES (${id(5)}, ${rig.org}, 'p5', ${pg.json(encryptWithAad('five', profileAad(rig.org, id(5))) as any)},
    jsonb_build_array(${pg.json(version as any)}::jsonb || '{"bytes": 9007199254740993}'))`;
  const text = async () => (await pg`SELECT state_enc::text || archives::text AS t FROM browser_profiles WHERE id = ${id(5)}`)[0]!.t as string, was = await text();
  expect(was).toContain('9007199254740993');
  const r = await rig.run();
  expect([r.code, r.n.previous, await text()]).toEqual([1, 1, was]);
  expect(r.lines.filter((l) => l.startsWith(`FAILED browser-profiles ${id(5)}: something in it, like a number of more than 15 digits`)).length).toBeGreaterThan(0);
}, 30_000);
