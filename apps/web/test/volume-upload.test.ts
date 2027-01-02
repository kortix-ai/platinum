import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadPlan, type HashedItem, type VolApi } from '../lib/volumes';

const item = (path: string, blocks: string[]): HashedItem => ({ path, blocks, file: new File([new Uint8Array(blocks.length)], path) }) as HashedItem;
const lost = (extra = {}) => Object.assign(new Error('upload not found or expired'), { status: 404, body: { code: 'not_found', ...extra } });

/** A gateway that keeps blocks for good and a plan in memory only; `put` and `commit` may fail a call. */
function gateway(o: { put?: (n: number) => unknown; commit?: (plan: number) => unknown; plan?: () => unknown } = {}) {
  const stored = new Set<string>(), asked: string[][] = [], sent: string[] = [];
  let plans = 0;
  const api: VolApi = {
    post: async (p, body) => {
      if (p.endsWith('/files/upload')) {
        plans++;
        const e = o.plan?.(); if (e) throw e;
        const missing = (body.files as Array<{ blocks: string[] }>).flatMap((f) => f.blocks).filter((b) => !stored.has(b));
        asked.push(missing);
        return { upload_id: `up_${plans}`, missing };
      }
      const e = o.commit?.(plans); if (e) throw e;
      return { commit_id: 'vc_1', plan: p.split('/').at(-2) };
    },
    put: async (p) => {
      sent.push(p);
      const e = o.put?.(sent.length);
      await new Promise((done) => setTimeout(done, 1));
      if (e) throw e;
      stored.add(p.split('/').at(-1)!);
    },
  };
  return { api, asked, sent, plans: () => plans };
}
const blocks = Array.from({ length: 40 }, (_, i) => `b${i}`);

test('an upload whose plan the gateway lost is planned again and sends only what is not stored', async () => {
  const g = gateway({ put: (n) => (n === 20 ? lost() : null) });
  assert.deepEqual(await uploadPlan(g.api, 'data', [item('a', blocks)], [], false), { commit_id: 'vc_1', plan: 'up_2' });
  assert.equal(g.plans(), 2);
  // No block started after the failure, and none that landed is sent again.
  assert.ok(g.asked[1]!.length > 0);
  assert.equal(g.sent.length, blocks.length + 1);

  const c = gateway({ commit: (plan) => (plan === 1 ? lost() : null) });
  assert.deepEqual(await uploadPlan(c.api, 'data', [item('a', blocks)], [], false), { commit_id: 'vc_1', plan: 'up_2' });
  assert.equal(c.sent.length, blocks.length);
});

test('it gives up after three plans with nothing new stored, and never plans again for another refusal', async () => {
  const stuck = gateway({ commit: () => lost() });
  await assert.rejects(uploadPlan(stuck.api, 'data', [item('a', blocks)], [], false), { status: 404 });
  assert.equal(stuck.plans(), 5); // the blocks went with the first, and the second had less left
  for (const o of [{ plan: () => lost() }, { commit: () => lost({ committed: true }) }, { commit: () => Object.assign(new Error('exists'), { status: 409, body: { code: 'path_exists' } }) }]) {
    const g = gateway(o);
    await assert.rejects(uploadPlan(g.api, 'data', [item('a', ['x'])], [], false), Error);
    assert.equal(g.plans(), 1);
  }
});
