// The kind `agent-sessions` over a real Postgres. Run: bun test src/rekey/agentSessions.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { encrypt } from '../secrets';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, NOT_SEALED, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('agent-sessions'), { pg } = rig, id = (n: number) => `ses_rk${n}_${process.pid}`, agent = `agt_rk_${process.pid}`;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM agent_sessions WHERE org_id = ${rig.org}`; await pg`DELETE FROM agents WHERE org_id = ${rig.org}`; await rig.down(); } }, 30_000);
const rows = () => pg`SELECT * FROM agent_sessions WHERE org_id = ${rig.org} ORDER BY id`;
const read = async (keys: Record<string, string>) => (await rows()).map((r) => [r.env_enc, r.worker_token_enc, r.worker_preview_token_enc].map((e) => e && opens(e, null, keys)));

dbTest('the variables and both tokens of a session open under the new key alone after a run, and nothing else of it changes', async () => {
  await pg`INSERT INTO agents (id, org_id, name, latest_version) VALUES (${agent}, ${rig.org}, 'rekey', 1)`;
  const add = (n: number, env: string | null, preview: string | null) => pg`INSERT INTO agent_sessions (id, org_id, agent_id, agent_version, worker_token_hash, env_enc, worker_token_enc, worker_preview_token_enc)
    VALUES (${id(n)}, ${rig.org}, ${agent}, 1, ${`hash-${id(n)}`}, ${env && pg.json(encrypt(env) as any)}, ${pg.json(encrypt(`token-${n}`) as any)}, ${preview && pg.json(encrypt(preview) as any)})`;
  await add(1, '{"A":"1"}', 'preview-1'); await add(2, null, null);
  const all = [['{"A":"1"}', 'token-1', 'preview-1'], [null, 'token-2', null]], was = await rows();
  expect([await read(KEYS.old), await read(KEYS.settled)]).toEqual([all, [[null, null, null], [null, null, null]]]);
  const r = await rig.run();
  expect([r.err, r.n.previous, await read(KEYS.settled)]).toEqual(['', 0, all]);
  const rest = (x: any) => ({ ...x, env_enc: 0, worker_token_enc: 0, worker_preview_token_enc: 0 }), now = await rows();
  expect(now.map(rest)).toEqual(was.map(rest));
  await rig.run();
  expect(await rows()).toEqual(now);
}, 30_000);

dbTest('beside something that is no sealed value the others are sealed again, and the row counts as unreadable', async () => {
  for (const [i, odd] of NOT_SEALED.entries()) await pg`INSERT INTO agent_sessions (id, org_id, agent_id, agent_version, worker_token_hash, env_enc, worker_token_enc, worker_preview_token_enc)
    VALUES (${id(10 + i)}, ${rig.org}, ${agent}, 1, ${`hash-${id(10 + i)}`}, ${JSON.stringify(odd)}::text::jsonb, ${pg.json(encrypt(`token-${i}`) as any)}, null)`;
  const r = await rig.run(), odd = await pg`SELECT worker_token_enc, env_enc::text AS env FROM agent_sessions WHERE id = ANY(${NOT_SEALED.map((_, i) => id(10 + i))}) ORDER BY id`;
  expect([r.code, r.n.previous, r.lines.filter((l) => l.startsWith('UNREADABLE') && l.includes(`_${process.pid}`)).length]).toEqual([1, 0, NOT_SEALED.length]);
  expect(odd.map((o) => [opens(o.worker_token_enc), JSON.parse(o.env)])).toEqual(NOT_SEALED.map((e, i) => [`token-${i}`, e]));
}, 30_000);
