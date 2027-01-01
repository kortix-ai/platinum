import { expect, test } from 'bun:test';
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
      await Bun.sleep(1);
      if (e) throw e;
      stored.add(p.split('/').at(-1)!);
    },
  };
  return { api, asked, sent, plans: () => plans };
}
const blocks = Array.from({ length: 40 }, (_, i) => `b${i}`);

test('an upload whose plan the gateway lost is planned again and sends only what is not stored', async () => {
  const g = gateway({ put: (n) => (n === 20 ? lost() : null) });
  expect(await uploadPlan(g.api, 'data', [item('a', blocks)], [], false)).toEqual({ commit_id: 'vc_1', plan: 'up_2' });
  expect(g.plans()).toBe(2);
  // No block started after the failure, and none that landed is sent again.
  expect(g.asked[1]!.length).toBeGreaterThan(0);
  expect(g.sent.length).toBe(blocks.length + 1);

  const c = gateway({ commit: (plan) => (plan === 1 ? lost() : null) });
  expect(await uploadPlan(c.api, 'data', [item('a', blocks)], [], false)).toMatchObject({ plan: 'up_2' });
  expect(c.sent.length).toBe(blocks.length);
});

test('it gives up after three plans with nothing new stored, and never plans again for another refusal', async () => {
  const stuck = gateway({ commit: () => lost() });
  expect(await uploadPlan(stuck.api, 'data', [item('a', blocks)], [], false).catch((e) => e.status)).toBe(404);
  expect(stuck.plans()).toBe(5); // the blocks went with the first, and the second had less left
  for (const o of [{ plan: () => lost() }, { commit: () => lost({ committed: true }) }, { commit: () => Object.assign(new Error('exists'), { status: 409, body: { code: 'path_exists' } }) }]) {
    const g = gateway(o);
    expect(await uploadPlan(g.api, 'data', [item('a', ['x'])], [], false).catch((e) => e)).toBeInstanceOf(Error);
    expect(g.plans()).toBe(1);
  }
});
