import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { flushChainShas, FlushChainUnreadable, type FlushChainIO } from './flushChainHeld';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const P = 'it/vol/org_a/vol_1/';
const chain = `${P}flushchain/mnt_1/g3/`;
const seq = (n: number) => String(n).padStart(20, '0');

/** A chain of three flushes (epochs 1, 2, 2), the last with a part, plus a seal on top. */
function fixture() {
  const objs = new Map<string, Uint8Array>();
  const blocks = new Map<string, Uint8Array>();
  const put = (m: Record<string, string>, parts?: string[]) => {
    const raw = enc({ v: 1, blocks: m, ...(parts ? { parts } : {}) });
    const s = createHash('sha256').update(raw).digest('hex');
    blocks.set(s, raw);
    return s;
  };
  const part = put({ 7: sha('b7') });
  const m1 = put({ 0: sha('b0') });
  const m2 = put({ 1: sha('b1'), 2: '' });
  const m3 = put({}, [part]);
  objs.set(`${chain}${seq(1)}`, enc({ v: 1, kind: 'flush', seq: 1, head: m1, epoch: 1 }));
  objs.set(`${chain}${seq(2)}`, enc({ v: 1, kind: 'flush', seq: 2, head: m2, epoch: 2 }));
  objs.set(`${chain}${seq(3)}`, enc({ v: 1, kind: 'flush', seq: 3, head: m3, epoch: 2 }));
  objs.set(`${chain}${seq(4)}`, enc({ v: 1, kind: 'seal', seq: 4, by: 'host/g4' }));
  objs.set(`${chain}c/vc_1`, enc({ v: 1, epoch: 1 }));
  let landed: string[] = [];
  const io: FlushChainIO = {
    async *list(prefix) { for (const key of [...objs.keys()].sort()) if (key.startsWith(prefix)) yield { key }; },
    get: async (key) => objs.get(key) ?? null,
    readBlock: async (s) => blocks.get(s) ?? null,
    newestLanded: async (_v, ids) => ids.find((id) => landed.includes(id)) ?? null,
  };
  return { io, objs, blocks, m1, m2, m3, part, land: (id: string) => { landed = [id]; } };
}

describe('flushChainShas', () => {
  test('holds every manifest, part and block of an uncommitted chain', async () => {
    const f = fixture();
    const out = new Set<string>();
    await flushChainShas(f.io, 'vol_1', P, out);
    expect([...out].sort()).toEqual([f.m1, f.m2, f.m3, f.part, sha('b0'), sha('b1'), sha('b7')].sort());
  });

  test('stops at the epoch a landed commit holds', async () => {
    const f = fixture();
    f.land('vc_1'); // its marker names epoch 1
    const out = new Set<string>();
    await flushChainShas(f.io, 'vol_1', P, out);
    expect(out.has(f.m1)).toBe(false);
    expect(out.has(sha('b0'))).toBe(false);
    expect(out.has(f.m2) && out.has(sha('b1')) && out.has(f.m3) && out.has(sha('b7'))).toBe(true);
  });

  test('a marker of a commit that never landed holds nothing back', async () => {
    const f = fixture();
    const out = new Set<string>();
    await flushChainShas(f.io, 'vol_1', P, out);
    expect(out.has(f.m1)).toBe(true);
  });

  test('a manifest not in the store yet is skipped; an unreadable one aborts', async () => {
    const f = fixture();
    f.blocks.delete(f.m2);
    const out = new Set<string>();
    await flushChainShas(f.io, 'vol_1', P, out);
    expect(out.has(f.m2)).toBe(false);
    expect(out.has(f.m3)).toBe(true);
    f.blocks.set(f.m1, new TextEncoder().encode('{not json'));
    await expect(flushChainShas(f.io, 'vol_1', P, new Set())).rejects.toBeInstanceOf(FlushChainUnreadable);
  });
});
