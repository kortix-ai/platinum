// Billing → Usage: the GPU card and the GPU columns of Cost by sandbox, and none of it for an org without GPUs.
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { meOf, mountDashboard } from './dash-rig.mjs';
import { chrome, layout } from './layout-rig.mjs';
import { gpuTotal } from '../lib/gpu.ts';

let page;
afterEach(async () => { await page?.close(); page = null; });

const day = (n) => new Date(Math.floor(Date.now() / 864e5) * 864e5 - n * 864e5).toISOString();
// The fields apps/api/src/billing.ts sends (getOrgUsageBySandbox, getOrgUsageSeries), GPU ones for a server that has them.
const sbx = (id, { gpuSeconds = 0, model = null, gpuCost = 0, cost = 1.5 } = {}) => ({
  sandbox_id: id, sandbox_name: id, runner: null, cpu_seconds: 36000, requests: 4, gpu_seconds: gpuSeconds, gpu_hours: +(gpuSeconds / 3600).toFixed(4),
  gpu_model: model, gpu_cost_usd: gpuCost, cpu_hours: 10, ram_gb_hours: 20, disk_gb_hours: 30, residential_bytes: 0, cost_usd: cost,
});
const point = (n, extra = {}) => ({ bucket: day(n), cpu_seconds: 3600, ram_gib_seconds: 7200, requests: 4, cost_usd: 40, ...extra });
const USAGE = { since: day(30), total_usd: 555, sandboxes_created: 3, by_event: { 'sandbox.uptime/cpu': { units: 72000, micros: 648000 } } };

const open = async ({ features = {}, byEvent = {}, sandboxes = [sbx('web')], points = [point(1)], truncated = false, usage = {}, gpus } = {}, box) => {
  page = await mountDashboard('billing', {
    '/v1/auth/me': meOf(features), '/v1/auth/orgs/quota': { pool: gpus ? { gpus } : {} },
    '/v1/billing/usage': (url) => url.searchParams.get('series') ? { points }
      : url.searchParams.get('group') ? (sandboxes ? { since: day(30), truncated, runners: { sandboxes: 0, cost_usd: 0 }, by_sandbox: sandboxes } : undefined) : { ...USAGE, ...usage, by_event: { ...USAGE.by_event, ...byEvent } },
  });
  // A size for the chart, which happy-dom has none of.
  if (box) page.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: box.width, bottom: box.height, ...box });
  await act(async () => [...page.node.querySelectorAll('[role=tab]')].find(t => t.textContent === 'Usage').click());
  await page.settle();
  const table = [...page.node.querySelectorAll('table')].find(t => t.textContent.includes('core-h'));
  return {
    card: page.node.querySelector('.dx-gpu-card'),
    heads: !table ? [] : [...table.querySelectorAll('th')].map(t => t.textContent.replace(/[\s↓↑]+$/, '')),
    rows: !table ? [] : [...table.querySelectorAll('tbody tr')].map(r => [...r.querySelectorAll('td')].map(c => c.textContent.trim())),
  };
};

test('the card leads with the GPU cost, its hours and the GPUs in use', async () => {
  const u = await open({
    features: { gpuEnabled: true }, gpus: { used: 2, cap: 4 }, points: [point(1, { gpu_seconds: 43200 })],
    byEvent: { 'sandbox.uptime/gpu': { units: 184.5 * 3600, micros: 553_500_000 } },
    sandboxes: [sbx('train', { gpuSeconds: 184.5 * 3600, model: 'h100', gpuCost: 553.5, cost: 560 }), sbx('web')],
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
  const u = await open({ features: { gpuEnabled: true }, sandboxes: [sbx('train', { gpuSeconds: 7200 })] });
  expect(u.card.querySelector('.dx-gpu-figure').textContent).toBe('2 h');
  expect(u.card.textContent).toContain('GPU-hours in 30 days, price not set');
  expect(u.card.textContent).not.toContain('$');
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
  const u = await open({ sandboxes: [sbx('web')] });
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

test('the chart is there only when the server sends GPU time by day', async () => {
  const gpu = { features: { gpuEnabled: true }, byEvent: { 'sandbox.uptime/gpu': { units: 3600, micros: 3_000_000 } } };
  expect((await open({ ...gpu, points: [point(2), point(1)] })).card.querySelector('[role=img]')).toBeNull();
  await page.close();
  const u = await open({ ...gpu, points: [point(2), point(1, { gpu_seconds: 3600 })] });
  expect(u.card.querySelector('[role=img]').getAttribute('aria-label')).toBe('GPU-hours per day, last 30 days');
  expect(u.card.textContent).not.toContain('Some days');
  await page.close();
  // null: a day from before the server kept GPU time, which is not a day without any.
  const old = await open({ ...gpu, points: [point(2, { gpu_seconds: null }), point(1, { gpu_seconds: 3600 })] });
  expect(old.card.textContent).toContain('Some days could not be counted and show no bar.');
});

test('hovering a day tells its hours, and nothing for a day that could not be counted', async () => {
  const u = await open({ features: { gpuEnabled: true }, points: [point(9, { gpu_seconds: null }), point(3, { gpu_seconds: 7200 })] }, { width: 620, height: 132 });
  const chart = u.card.querySelector('.recharts-wrapper');
  const DAYS = 31;
  const hover = async (n) => {   // the day n days ago, of the days that share the width
    await act(async () => chart.dispatchEvent(new page.window.MouseEvent('mousemove', { bubbles: true, clientX: 620 * (DAYS - n - 0.5) / DAYS, clientY: 60 })));
    await page.settle();
    return u.card.querySelector('.recharts-tooltip-wrapper').textContent;
  };
  expect(await hover(3)).toBe(day(3).slice(5, 10) + 'GPU : 2 GPU-hours');
  expect(await hover(4)).toBe(day(4).slice(5, 10) + 'GPU : 0 GPU-hours');
  expect(await hover(9)).toBe(day(9).slice(5, 10));
});

test('hours come from the whole org, and a list cut at 200 sandboxes says there may be more', async () => {
  const features = { gpuEnabled: true };
  const priced = sbx('train', { gpuSeconds: 7200, model: 'h100', gpuCost: 6 }), free = sbx('try', { gpuSeconds: 7200 });
  const all = await open({ features, truncated: true, sandboxes: [priced], byEvent: { 'sandbox.uptime/gpu': { units: 36000, micros: 30_000_000 } } });
  expect(all.card.textContent).toContain('$30.00≥ 10 GPU-hours in 30 days');   // the money is all of it, the hours may not be
  await page.close();
  const some = await open({ features, truncated: true, sandboxes: [free] });
  expect(some.card.querySelector('.dx-gpu-figure').textContent).toBe('≥ 2 h');
  expect(some.card.textContent).toContain('GPU time without a price is only known for your 200 costliest sandboxes. There may be more.');
  await page.close();
  const days = await open({ features, truncated: true, sandboxes: [free], points: [point(1, { gpu_seconds: 36000 })] });
  expect(days.card.querySelector('.dx-gpu-figure').textContent).toBe('10 h');
  expect(days.card.textContent).not.toContain('There may be more');
  await page.close();
  const failed = await open({ features, sandboxes: null });
  expect(failed.card.querySelector('.dx-gpu-figure').textContent).toBe('—');
});

test('200 sandboxes without a GPU say nothing about the others: never a bare zero', async () => {
  const u = await open({ features: { gpuEnabled: true }, truncated: true, sandboxes: Array.from({ length: 200 }, (_, i) => sbx('cpu-' + i)) });
  expect(u.card.querySelector('.dx-gpu-figure').textContent).toBe('—');
  expect(u.card.textContent).toContain('There may be more.');
});

test('which answer the total comes from', () => {
  const rows = (truncated, ...by_sandbox) => ({ truncated, by_sandbox });
  const paid = { gpu_seconds: 100, gpu_cost_usd: 1 }, free = { gpu_seconds: 100, gpu_cost_usd: 0 };
  expect(gpuTotal({ units: 100, bySandbox: rows(false, paid, free) })).toEqual({ seconds: 200, partial: false });
  expect(gpuTotal({ units: 500, bySandbox: rows(true, paid) })).toEqual({ seconds: 500, partial: true });
  expect(gpuTotal({ units: 500, bySandbox: rows(true, paid, free) })).toEqual({ seconds: 500, partial: true });
  // The days are the whole org's, a zero included.
  expect(gpuTotal({ bySandbox: rows(true), points: [{ gpu_seconds: 0 }] })).toEqual({ seconds: 0, partial: false });
  expect(gpuTotal({ bySandbox: rows(true), points: [{ gpu_seconds: 700 }, { gpu_seconds: null }] })).toEqual({ seconds: 700, partial: true });
  expect(gpuTotal({ bySandbox: rows(true), points: [{}] })).toEqual({ seconds: 0, partial: true });
  expect(gpuTotal({ units: 500, bySandbox: rows(true, paid, free), points: [{ gpu_seconds: 700 }] })).toEqual({ seconds: 700, partial: false });
  expect(gpuTotal({ units: 500, bySandbox: null })).toEqual({ seconds: 500, partial: true });
});

test.skipIf(!chrome)('the GPU card fits a phone: its figure, 16 blocks and their count', async () => {
  await open({ features: { gpuEnabled: true }, gpus: { used: 12, cap: 16 }, byEvent: { 'sandbox.uptime/gpu': { units: 12_345_678 * 3600, micros: 1e12 } } });
  const got = await layout(page.node.innerHTML, [320, 375, 768, 1024, 1440], '.dx-gpu-card, .dx-gpu-figure, .dx-gpu-note, .dx-gpu-now, .dx-gpu-now i, .dx-gpu-now span');
  for (const [width, found] of Object.entries(got)) {
    expect(found.filter(e => e.text === '12 of 16 in use').length).toBeGreaterThan(0);
    const inner = found[0].right - 20;   // the card's padding
    expect([width, found.slice(1).filter(e => e.clipped || e.width < 2 || e.right > inner + 1).map(e => e.text)]).toEqual([width, []]);
    expect([width, found[0].right <= Number(width)]).toEqual([width, true]);
  }
}, 60_000);

test.skipIf(!chrome)('large totals are never cut off, in any of the five tiles', async () => {
  await open({
    features: { gpuEnabled: true }, gpus: { used: 12, cap: 16 },
    usage: { total_usd: 1234567.89, sandboxes_created: 1234567 },
    byEvent: Object.fromEntries(['cpu', 'ram_gib', 'storage', 'gpu'].map(k => ['sandbox.uptime/' + k, { units: 12_345_678 * 3600, micros: 1e12 }])),
  });
  const got = await layout(page.node.innerHTML, [320, 375, 768, 1024, 1279, 1280, 1440], '.dx-kpis-gpu .dx-kpi-value');
  for (const [width, found] of Object.entries(got)) {
    expect(found.map(e => e.text)).toEqual(['$1,234,567.89', '1,234,567', '12,345,678', '12,345,678', '12,345,678']);
    expect([width, found.filter(e => e.clipped || e.left < 0 || e.right > Number(width)).map(e => e.text)]).toEqual([width, []]);
  }
}, 60_000);
