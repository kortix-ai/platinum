// Billing → Usage: the GPU card and the GPU columns of Cost by sandbox, and none of it for an org without GPUs.
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { meOf, mountDashboard } from './dash-rig.mjs';

let page;
afterEach(async () => { await page?.close(); page = null; });

const day = (n) => new Date(Math.floor(Date.now() / 864e5) * 864e5 - n * 864e5).toISOString();
const sbx = (id, extra = {}) => ({ sandbox_id: id, sandbox_name: id, runner: null, cpu_hours: 10, ram_gb_hours: 20, disk_gb_hours: 30, requests: 4, cost_usd: 1.5, ...extra });
const USAGE = { since: day(30), total_usd: 555, sandboxes_created: 3, by_event: { 'sandbox.uptime/cpu': { units: 72000, micros: 648000 } } };

const open = async ({ features = {}, byEvent = {}, sandboxes = [sbx('web')], points = [], gpus } = {}) => {
  page = await mountDashboard('billing', {
    '/v1/auth/me': meOf(features), '/v1/auth/orgs/quota': { pool: gpus ? { gpus } : {} },
    '/v1/billing/usage': (url) => url.searchParams.get('series') ? { points }
      : url.searchParams.get('group') ? { by_sandbox: sandboxes, truncated: false } : { ...USAGE, by_event: { ...USAGE.by_event, ...byEvent } },
  });
  await act(async () => [...page.node.querySelectorAll('[role=tab]')].find(t => t.textContent === 'Usage').click());
  await page.settle();
  const table = [...page.node.querySelectorAll('table')].find(t => t.textContent.includes('core-h'));
  return {
    card: page.node.querySelector('.dx-gpu-card'),
    heads: [...table.querySelectorAll('th')].map(t => t.textContent.replace(/[\s↓↑]+$/, '')),
    rows: [...table.querySelectorAll('tbody tr')].map(r => [...r.querySelectorAll('td')].map(c => c.textContent.trim())),
  };
};

test('the card leads with the GPU cost, its hours and the GPUs in use', async () => {
  const u = await open({
    features: { gpuEnabled: true }, gpus: { used: 2, cap: 4 }, points: [{ bucket: day(1), gpu_hours: 12, cost_usd: 40 }],
    byEvent: { 'sandbox.uptime/gpu': { units: 184.5 * 3600, micros: 553_500_000 } },
    sandboxes: [sbx('train', { gpu_hours: 184.5, gpu_model: '10de:2330', cost_usd: 553.5 }), sbx('web')],
  });
  expect(u.card.querySelector('.dx-gpu-figure').textContent).toBe('$553.50');
  expect(u.card.textContent).toContain('184.5 GPU-hours in 30 days');
  expect(u.card.textContent).toContain('2 of 4 in use');
  expect(u.card.querySelectorAll('.gpu-pips i[data-on]')).toHaveLength(2);
  expect(u.card.querySelector('[role=img]')).not.toBeNull();
  expect(u.heads).toEqual(['sandbox', 'name', 'GPU', 'cpu · core-h', 'memory · GiB-h', 'disk · GiB-h', 'GPU · h', 'requests', 'cost']);
  expect(u.rows.map(r => [r[2], r[6]])).toEqual([['H100', '184.5'], ['—', '—']]);
  expect(page.text()).toContain('GPU compute');
});

test('GPUs without a price show their hours and say so', async () => {
  const u = await open({ features: { gpuEnabled: true }, sandboxes: [sbx('train', { gpu_seconds: 7200 })] });
  expect(u.card.querySelector('.dx-gpu-figure').textContent).toBe('2 h');
  expect(u.card.textContent).toContain('GPU-hours in 30 days, price not set');
  expect(u.card.textContent).not.toContain('$');
  expect(u.card.querySelector('[role=img]')).toBeNull();   // no hours by day from this server
  expect(u.card.textContent).not.toContain('in use');      // and no limit
  expect(u.rows[0][2]).toBe('GPU');
});

test('access and no GPU use yet: the card reads zero and claims nothing about the price', async () => {
  const u = await open({ features: { gpuEnabled: true }, gpus: { used: 0, cap: 2 } });
  expect(u.card.querySelector('.dx-gpu-figure').textContent).toBe('0 h');
  expect(u.card.textContent).not.toContain('price');
  expect(u.card.textContent).toContain('0 of 2 in use');
});

test('an org without GPU access or GPU use sees the page it had', async () => {
  const u = await open({ sandboxes: [sbx('web', { gpu_seconds: 0, gpu_hours: 0, gpu_model: null })] });
  expect(u.card).toBeNull();
  expect(u.heads).toEqual(['sandbox', 'name', 'cpu · core-h', 'memory · GiB-h', 'disk · GiB-h', 'requests', 'cost']);
  expect(u.rows[0]).toHaveLength(7);
  expect(page.node.innerHTML).not.toMatch(/dx-kpis-gpu|gpu-logo/);
  expect(page.calls.some(c => c.startsWith('/v1/auth/orgs/quota'))).toBe(false);
});

test('an org whose access was switched off still sees what its GPUs cost', async () => {
  const u = await open({ byEvent: { 'sandbox.uptime/gpu': { units: 3600, micros: 3_000_000 } } });
  expect(u.card.querySelector('.dx-gpu-figure').textContent).toBe('$3.00');
});
