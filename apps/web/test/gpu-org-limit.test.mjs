// Organization → Usage: the org's GPU limit as one block per GPU, and nothing at all for an org without GPUs.
import { afterEach, expect, test } from 'bun:test';
import { meOf, mountDashboard } from './dash-rig.mjs';
import { chrome, layout } from './layout-rig.mjs';

let page;
afterEach(async () => { await page?.close(); page = null; });

const open = async (features, gpus) => {
  const pool = { cpu: { used: 6, cap: 200 }, ramMb: { used: 2048, cap: 8192 }, diskGb: { used: 60, cap: 4000 }, ...(gpus ? { gpus } : {}) };
  page = await mountDashboard('organization', {
    '/v1/auth/me': meOf(features),
    '/v1/auth/orgs/quota': { tier: 't3', sandboxes: { used: 3, cap: null }, inflight: { used: 0, cap: 5 }, templates: { used: 7, cap: 50 }, pool },
  });
  const rows = [...page.node.querySelectorAll('[aria-labelledby="sg-usage"] .dx-srow, .dx-srow')];
  const row = rows.find(r => r.querySelector('.dx-srow-title')?.textContent === 'GPUs');
  return { titles: rows.map(r => r.querySelector('.dx-srow-title')?.textContent), row, pips: () => [...row.querySelectorAll('.gpu-pips i')].map(i => i.hasAttribute('data-on')) };
};

test('one block per GPU, filled for each in use', async () => {
  const o = await open({ gpuEnabled: true }, { used: 2, cap: 4 });
  expect(o.pips()).toEqual([true, true, false, false]);
  expect(o.row.textContent).toBe('GPUs2 / 4');
  expect(o.row.querySelector('.gpu-pips').hasAttribute('data-hot')).toBe(false);
  expect(o.titles.indexOf('GPUs')).toBe(o.titles.indexOf('Storage') + 1);
});

test('at the limit the blocks turn red; past it they stay as many as the limit', async () => {
  const o = await open({ gpuEnabled: true }, { used: 3, cap: 2 });
  expect(o.pips()).toEqual([true, true]);
  expect(o.row.querySelector('.gpu-pips').hasAttribute('data-hot')).toBe(true);
  expect(o.row.textContent).toBe('GPUs3 / 2');
  const says = ['aria-valuenow', 'aria-valuemax', 'aria-valuetext'].map(a => o.row.querySelector('[role=meter]').getAttribute(a));
  expect(says).toEqual(['2', '2', '3 of 2, 1 over the limit']);
});

test('an org without GPU access and without a GPU in use has no such row, and nothing else moved', async () => {
  const o = await open({}, { used: 0, cap: 2 });
  expect(o.row).toBeUndefined();
  expect(o.titles.slice(o.titles.indexOf('vCPU'))).toEqual(expect.arrayContaining(['vCPU', 'Memory', 'Storage', 'Sandboxes', 'Templates']));
});

test('an org still using GPUs after its access went sees them', async () => {
  expect((await open({}, { used: 1, cap: 2 })).pips()).toEqual([true, false]);
});

test('a server without a GPU limit shows no row, and a limit too long for blocks is a bar', async () => {
  expect((await open({ gpuEnabled: true })).row).toBeUndefined();
  await page.close();
  const o = await open({ gpuEnabled: true }, { used: 8, cap: 32 });
  expect(o.row.querySelector('.gpu-pips')).toBeNull();
  expect(o.row.textContent).toBe('GPUs8 / 32');
});

test.skipIf(!chrome)('the most blocks a limit gets fit beside their count, down to the smallest phone', async () => {
  const o = await open({ gpuEnabled: true }, { used: 12, cap: 16 });
  expect(o.pips()).toHaveLength(16);
  o.row.querySelector('.dx-meter').id = 'gpus';
  const got = await layout(page.node.innerHTML, [320, 375, 640, 768, 1360], '#gpus .gpu-pips i, #gpus .dx-meter-value');
  for (const [width, found] of Object.entries(got)) {
    const [blocks, [value]] = [found.slice(0, 16), found.slice(16)];
    expect([width, value.text, value.right <= Number(width), value.clipped]).toEqual([width, '12 / 16', true, false]);
    expect([width, blocks.every(b => b.width >= 2), blocks.at(-1).right <= value.left]).toEqual([width, true, true]);
  }
}, 60_000);
