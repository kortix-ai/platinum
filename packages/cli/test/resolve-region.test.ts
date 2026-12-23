// A name must not resolve from a list that lacks a region: the sandbox meant may be the one that is missing.
import { expect, test } from 'bun:test';
import { resolveSandboxId } from '../src/resolve';

const SBX = 'sbx_01JQXY7Z8Q0000000000000001';
function ctx(...pages: unknown[]) {
  let calls = 0;
  return { calls: () => calls, client: { get: async () => pages[calls++] } } as any;
}
const row = (name: string) => ({ id: SBX, name });
const regions = (...missing: string[]) => ({ asked: ['us-east'], unavailable: missing.map((region) => ({ region, error: '503' })) });

test('a name is refused while a region does not answer, found or not, on any page', async () => {
  for (const rows of [[row('web')], []]) {
    await expect(resolveSandboxId(ctx({ rows, regions: regions('us-east') }), 'web')).rejects.toThrow('no answer from us-east');
  }
  const full = Array.from({ length: 200 }, (_, i) => row(i ? `other-${i}` : 'web'));
  await expect(resolveSandboxId(ctx({ rows: full, regions: regions() }, { rows: [], regions: regions('us-east') }), 'web')).rejects.toThrow('no answer from us-east');
});

test('a name resolves when every region answered, and an id is never looked up', async () => {
  expect(await resolveSandboxId(ctx({ rows: [row('web')], regions: regions() }), 'web')).toBe(SBX);
  expect(await resolveSandboxId(ctx({ rows: [row('web')] }), 'web')).toBe(SBX);
  const c = ctx();
  expect([await resolveSandboxId(c, SBX), c.calls()]).toEqual([SBX, 0]);
});

test('a name is refused when the search stops before the last sandbox, whatever it found', async () => {
  // 5,001 sandboxes, two of them named web: the first and the last.
  const all = Array.from({ length: 5001 }, (_, i) => ({ id: `sbx_${i}`, name: i % 5000 ? `other-${i}` : 'web' }));
  const pages = (n: number, more: boolean) => Array.from({ length: 25 }, (_, p) => ({ rows: all.slice(p * 200, p * 200 + 200), has_more: more || p < n - 1 }));
  for (const name of ['web', 'nobody']) {
    await expect(resolveSandboxId(ctx(...pages(25, true)), name)).rejects.toThrow('only the first 5000 sandboxes were searched');
  }
  const exact = ctx(...pages(25, false));   // 5,000 sandboxes, all of them read
  expect([await resolveSandboxId(exact, 'web'), exact.calls()]).toEqual(['sbx_0', 25]);
});

test('has_more says where the list ends, and a bare array ends at its first short page', async () => {
  const full = Array.from({ length: 200 }, (_, i) => row(i ? `other-${i}` : 'web'));
  const last = ctx({ rows: full, has_more: false });
  expect([await resolveSandboxId(last, 'web'), last.calls()]).toEqual([SBX, 1]);
  const short = ctx({ rows: [row('other')], has_more: true }, { rows: [row('web')], has_more: false });
  expect([await resolveSandboxId(short, 'web'), short.calls()]).toEqual([SBX, 2]);
  const old = ctx(full, [row('other')]);
  expect([await resolveSandboxId(old, 'web'), old.calls()]).toEqual([SBX, 2]);
});
