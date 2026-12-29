// The kind `build-tokens` over a real Postgres. Run: bun test src/rekey/buildTokens.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { tokenPayload } from '../buildToken';
import { makeHost } from '../test/factories';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, NOT_SEALED, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('build-tokens'), { pg } = rig, id = (n: number) => `cmd_rkb${n}_${process.pid}`, GIT = 'template.build_from_git';
let host = '';
beforeAll(async () => { if (DB_READY) { await rig.up(); host = await makeHost(pg); } }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM host_commands WHERE host_id = ${host}`; await pg`DELETE FROM hosts WHERE id = ${host}`; await rig.down(); } }, 30_000);
const add = (n: number, payload: object, status = 'pending', op = GIT) => pg`INSERT INTO host_commands (id, host_id, op, payload, status, picked_at, finished_at)
  VALUES (${id(n)}, ${host}, ${op}, ${JSON.stringify(payload)}::text::jsonb, ${status}, ${status === 'pending' ? null : new Date()}, ${status === 'failed' ? new Date() : null})`;
const rows = () => pg`SELECT * FROM host_commands WHERE host_id = ${host} ORDER BY id`;
const tokens = async (keys = KEYS.settled) => (await rows()).map((r) => r.payload.tokenSealed && opens(r.payload.tokenSealed, null, keys));

dbTest('the token of a build that waits, runs or has just ended opens under the new key alone after a run, and nothing else changes', async () => {
  const build = (token: string) => ({ templateId: 'tpl_x', repo: 'https://git.test/r', ...tokenPayload(token, true) });
  await add(1, build('one')); await add(2, build('two'), 'in_progress'); await add(3, { ...build('three'), appId: 'app_x' }, 'failed');
  // As a host that was given it leaves the row (buildToken.ts), to the microsecond. Without a 0 at the end, which JSON does not keep.
  await pg`UPDATE host_commands SET payload = payload || jsonb_build_object('tokenGiven', extract(epoch FROM picked_at)::text, 'givenAt', trim_scale(extract(epoch FROM clock_timestamp()))) WHERE id = ${id(2)}`;
  // A public repository, a token that is not sealed, and another command that happens to have such a field.
  await add(4, { templateId: 'tpl_x', token: '' }); await add(5, { templateId: 'tpl_x', token: 'as it is' }); await add(6, { tokenSealed: 'x' }, 'pending', 'sandbox.exec');
  const was = await rows(), text = () => pg`SELECT (payload - 'tokenSealed')::text AS t FROM host_commands WHERE host_id = ${host} ORDER BY id`, beside = await text();
  expect((await tokens()).slice(0, 3)).toEqual([null, null, null]);
  const r = await rig.run(), now = await rows();
  expect([r.err, r.n.previous, r.lines.filter((l) => l.includes(`_${process.pid}`))]).toEqual(['', 0, []]);
  expect((await tokens()).slice(0, 3)).toEqual(['one', 'two', 'three']);
  expect(await text()).toEqual(beside);
  expect(now.map((x) => ({ ...x, payload: 0 }))).toEqual(was.map((x) => ({ ...x, payload: 0 })));
  expect(now.slice(3)).toEqual(was.slice(3));
  await rig.run();
  expect(await rows()).toEqual(now);
}, 30_000);

dbTest('a build that is tried again at that moment, under another id, is done too', async () => {
  await add(10, tokenPayload('again', true));
  const change = await pg.reserve();
  try {
    await change`BEGIN`;
    await change`UPDATE host_commands SET id = ${id(11)}, payload = payload || '{"retryMovedFrom": {"hostId": "h"}}' WHERE id = ${id(10)}`;
    const running = rig.ended(rig.start());
    await rig.waits('host_commands');
    await change`COMMIT`;
    const r = await running;
    expect([r.err, r.n.previous]).toEqual(['', 0]);
  } catch (e) { await change`ROLLBACK`; throw e; } finally { change.release(); }
  const [c] = await pg`SELECT payload FROM host_commands WHERE id = ${id(11)}`;
  expect([opens(c!.payload.tokenSealed), c!.payload.retryMovedFrom]).toEqual(['again', { hostId: 'h' }]);
}, 30_000);

dbTest('what is no sealed value there counts as unreadable and stays', async () => {
  const one = await rig.run();
  for (const [i, odd] of NOT_SEALED.entries()) await add(20 + i, { tokenSealed: odd });
  const was = await rows(), r = await rig.run();
  expect([r.code, r.n.unreadable - one.n.unreadable, await rows()]).toEqual([1, NOT_SEALED.length, was]);
}, 30_000);
