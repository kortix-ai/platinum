// The kinds `browser-proxies` and `browser-recordings` over a real Postgres. Run: bun test src/rekey/browserProxies.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { proxyAad } from '../browsers/proxy';
import { recordingAad } from '../browsers/recordingSeal';
import { encryptWithAad } from '../secrets';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, RekeyRig, opens } from './testRig';

const NAMES = ['browser-proxies', 'browser-recordings'], rig = new RekeyRig(NAMES[0]!), { pg } = rig, b = (n: number) => `brw_rk${n}_${process.pid}`, rec = (n: number) => `brec_rk${n}_${process.pid}`;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
afterAll(async () => { if (DB_READY) { for (const t of ['browser_recordings', 'browsers']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${rig.org}`; await rig.down(); } }, 30_000);
const tables = () => Promise.all([pg`SELECT * FROM browsers WHERE org_id = ${rig.org} ORDER BY id`, pg`SELECT * FROM browser_recordings WHERE org_id = ${rig.org} ORDER BY id`]);
const read = ([browsers, recordings]: Awaited<ReturnType<typeof tables>>, keys = KEYS.settled) =>
  [browsers.map((r) => r.proxy_enc && opens(r.proxy_enc, proxyAad(r.org_id, r.id), keys)), recordings.map((r) => r.key_enc && opens(r.key_enc, recordingAad(r.org_id, r.browser_id, r.id), keys))];

dbTest('the proxy of a browser and the key of a recording open under the new key alone after a run; a recording without a key gets none', async () => {
  const data = Buffer.alloc(32, 7).toString('base64'), upstream = '{"scheme":"http","host":"p.test","port":1,"username":"u","password":"p"}';
  for (const n of [1, 2]) await pg`INSERT INTO browsers (id, org_id, proxy_enc) VALUES (${b(n)}, ${rig.org}, ${n === 1 ? pg.json(encryptWithAad(upstream, proxyAad(rig.org, b(n))) as any) : null})`;
  for (const n of [1, 2]) await pg`INSERT INTO browser_recordings (id, org_id, browser_id, guest_id, started_at, last_at, bucket, expires_at, key_enc)
    VALUES (${rec(n)}, ${rig.org}, ${b(1)}, ${`g${n}`}, now(), now(), 'b', now() + interval '1 day', ${n === 1 ? pg.json(encryptWithAad(data, recordingAad(rig.org, b(1), rec(n))) as any) : null})`;
  const all = [[upstream, null], [data, null]], was = await tables();
  expect([read(was, KEYS.old), read(was)]).toEqual([all, [[null, null], [null, null]]]);
  const r = await rig.run(NAMES), now = await tables();
  expect([r.err, r.n.previous, read(now)]).toEqual(['', 0, all]);
  const rest = ([x, y]: typeof was) => [x.map((r) => ({ ...r, proxy_enc: 0 })), y.map((r) => ({ ...r, key_enc: 0 }))];
  expect(rest(now)).toEqual(rest(was));
  await rig.run(NAMES);
  expect(await tables()).toEqual(now);
}, 30_000);
