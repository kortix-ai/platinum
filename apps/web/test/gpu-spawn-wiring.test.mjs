// The dashboard gives the New sandbox form the GPUs on offer and the org's limit, and asks for neither without access.
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { meOf, mountDashboard } from './dash-rig.mjs';

let page;
afterEach(async () => { await page?.close(); page = null; });

// As the API sends it (org-limit-config.ts), with a plan too small for the GPU image.
const QUOTA = { pool: { gpus: { used: 1, cap: 2 } }, perSandbox: { maxCpu: 2, maxRamMb: 4096, maxDiskGb: 10, maxRootDiskGb: 10 } };

const openForm = async (features, me = {}, quota = QUOTA) => {
  page = await mountDashboard('sandboxes', {
    '/v1/auth/me': { ...meOf(features), ...me }, '/v1/templates': [], '/v1/runtimes': { runtimes: [] }, '/v1/sandboxes': { rows: [], total: 0, has_more: false },
    '/v1/gpu/capacity': { gpuTotal: 8, gpuAllocated: 3, gpuFree: 5, models: [{ type: 'l40s', total: 8, allocated: 3, free: 5, price_usd_hour: null }] },
    '/v1/auth/orgs/quota': quota,
  });
  const press = async (name) => { await act(async () => [...page.node.querySelectorAll('button')].find(b => b.textContent === name).click()); await page.settle(); };
  await press('New sandbox');
  return press;
};
const asked = () => page.calls.filter(c => c === '/v1/gpu/capacity' || c === '/v1/auth/orgs/quota');

test('with GPU access the form gets both', async () => {
  const press = await openForm({ gpuEnabled: true });
  await press('GPU');
  expect(asked().sort()).toEqual(['/v1/auth/orgs/quota', '/v1/gpu/capacity']);
  expect(page.node.querySelector('.gpu-line').textContent).toBe('L40S48 GB5 free');
  expect([...page.node.querySelectorAll('[aria-label="Number of GPUs"] button')].map(b => b.disabled)).toEqual([false, true]);
});

test('without it neither is asked for and there is no switch', async () => {
  await openForm({});
  expect(asked()).toEqual([]);
  expect(page.node.querySelector('[aria-label="Compute type"]')).toBeNull();
});

test('the plan\'s size limits reach the form, and hold no platform admin', async () => {
  await (await openForm({ gpuEnabled: true }))('GPU');
  expect(page.node.querySelector('[role=alert]').textContent).toContain('needs a bigger plan');
  await page.close();
  await (await openForm({ gpuEnabled: true }, { role: 'admin' }))('GPU');
  expect(page.node.querySelector('.gpu-line')).not.toBeNull();
  expect(page.node.querySelector('[role=alert]')).toBeNull();
});
