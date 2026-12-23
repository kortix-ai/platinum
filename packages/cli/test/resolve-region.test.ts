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
