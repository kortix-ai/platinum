// New sandbox, GPU mode: the models with what is free and what they cost, only CUDA templates, and a size that follows
// the number of GPUs. An org without GPU access never sees any of it.
import { afterEach, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import { cudaTemplates, gpuOffer, hourUsd } from '../lib/gpu-offer.ts';

// react-dom loads under a DOM, then the globals go back (react-dom-import-order.test.mjs says why).
const boot = new Window();
const outside = Object.fromEntries(['window', 'document', 'navigator'].map(k => [k, globalThis[k]]));
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');
Object.assign(globalThis, outside);

mock.module('@/components/platinum-select', () => ({
  PlatinumSelect: ({ value, onChange, children, className, title, disabled, ...rest }) =>
    React.createElement('select', {
      value, disabled, title, className, 'aria-label': rest['aria-label'] ?? title,
      onChange: (e) => onChange?.({ target: { value: e.target.value } }),
    }, children),
}));
mock.module('@/lib/use-is-mobile', () => ({ useIsMobile: () => false }));

const tpl = (name, cpu, ram, disk) => ({ id: 'tpl_' + name, name, state: 'ready', region: 'eu', defaultCpu: cpu, defaultRamMb: ram, defaultDiskGb: disk });
const TEMPLATES = [tpl('pt-base', 2, 2048, 10), tpl('cuda', 4, 16384, 40), tpl('barracuda', 1, 512, 4), tpl('cuda-pytorch-2.16.0-9d7b363f', 4, 16384, 40), tpl('team-cuda-train', 4, 16384, 60)];
const CAPACITY = { gpuTotal: 16, gpuAllocated: 9, gpuFree: 7, models: [
  { type: 'l40s', total: 8, allocated: 3, free: 5, price_usd_hour: 1.5 },
  { type: 'h100', total: 4, allocated: 2, free: 2, price_usd_hour: 3 },
  { type: 'rtx-pro-6000', total: 4, allocated: 4, free: 0, price_usd_hour: 2 },
] };

const cleanups = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function open(extra = {}) {
  const window = new Window();
  const prev = Object.fromEntries(['window', 'document', 'navigator', 'IS_REACT_ACT_ENVIRONMENT'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
  const { SpawnSandboxModal } = await import('@/components/spawn-sandbox-modal');
  const node = window.document.createElement('div');
  window.document.body.append(node);
  const root = createRoot(node);
  const posts = [];
  const show = (more = {}) => act(async () => root.render(React.createElement(SpawnSandboxModal, {
    open: true, onClose: () => {}, runtimes: [], templates: TEMPLATES, gpuEnabled: true, gpuCapacity: CAPACITY, gpuPool: { used: 0, cap: 8 },
    apiPost: async (_p, body) => { posts.push(body); return { id: 'sbx_x' }; }, ...extra, ...more,
  })));
  await show();
  cleanups.push(async () => { await act(async () => root.unmount()); await window.happyDOM.close(); Object.assign(globalThis, prev); });
  const all = (sel) => [...node.querySelectorAll(sel)];
  const button = (name) => all('button').find(b => b.textContent === name);
  const press = async (b) => act(async () => { b.click(); await new Promise(r => setTimeout(r, 0)); });
  const count = (n) => all('[aria-label="Number of GPUs"] button').find(b => b.textContent === String(n));
  const line = (name) => all('.gpu-line').find(b => b.textContent.includes(name));
  return {
    node, posts, show, button, press, count, line, text: () => node.textContent ?? '',
    gpuMode: () => press(button('GPU')), create: () => press(button('Create sandbox')),
    templates: () => all('option').map(o => o.getAttribute('value')).filter(v => TEMPLATES.some(t => t.name === v) || v === '__platinum_default__'),
    total: () => node.querySelector('.gpu-foot')?.textContent ?? null,
  };
}

test('without GPU access there is no switch, no total and no GPU in the request', async () => {
  const f = await open({ gpuEnabled: false });
  expect(f.button('GPU')).toBeUndefined();
  expect(f.total()).toBeNull();
  expect(f.node.innerHTML).not.toContain('gpu-');
  await f.create();
  expect(f.posts[0]).toMatchObject({ template: 'pt-base', cpu: 2, ram_mb: 2048, disk_gb: 10 });
  expect(f.posts[0]).not.toHaveProperty('gpus');
});

test('with GPU access the form starts on CPU and sends no GPU', async () => {
  const f = await open();
  expect(f.button('CPU').getAttribute('aria-pressed')).toBe('true');
  expect(f.node.querySelector('.gpu-line')).toBeNull();
  await f.create();
  expect(f.posts[0]).not.toHaveProperty('gpus');
  expect(f.posts[0]).not.toHaveProperty('gpu_type');
});

test('GPU mode shows each model with its memory, free count and price, and only CUDA templates', async () => {
  const f = await open();
  await f.gpuMode();
  expect([...f.node.querySelectorAll('.gpu-line')].map(l => l.textContent)).toEqual(['L40S48 GB5 free$1.50/hr', 'H10080 GB2 free$3.00/hr', 'RTX PRO 600096 GBSold out$2.00/hr']);
  expect(f.templates()).toEqual(['cuda-pytorch-2.16.0-9d7b363f', 'cuda', 'team-cuda-train']);
  await f.create();
  expect(f.posts[0]).toMatchObject({ template: 'cuda-pytorch-2.16.0-9d7b363f', gpus: 1, gpu_type: 'l40s', cpu: 4, ram_mb: 16384, disk_gb: 40 });
});

test('the size and the hourly total follow the number of GPUs', async () => {
  const f = await open();
  await f.gpuMode();
  await f.press(f.line('H100'));
  await f.press(f.count(2));
  expect(f.text()).toContain('8 vCPU · 32 GiB RAM · 60 GiB disk');
  // 8 × 0.0324 + 32 × 0.0108 + 60 × 0.0526 / 730 + 2 × 3
  expect(f.total()).toBe('$6.61per hour');
  await f.create();
  expect(f.posts[0]).toMatchObject({ gpus: 2, gpu_type: 'h100', cpu: 8, ram_mb: 32768, disk_gb: 60 });
});

test('a sold-out model cannot be picked, and is never the one picked first', async () => {
  const f = await open({ gpuCapacity: { ...CAPACITY, models: [{ ...CAPACITY.models[0], free: 0 }, CAPACITY.models[1]] } });
  await f.gpuMode();
  expect(f.line('L40S').disabled).toBe(true);
  expect(f.line('L40S').textContent).toContain('Sold out');
  expect(f.line('H100').getAttribute('aria-pressed')).toBe('true');
  expect(f.count(4).disabled).toBe(true);
  expect(f.count(4).title).toBe('Not enough free GPUs of this model');
});

test('at the org limit nothing can be picked or created, and the form says why', async () => {
  const f = await open({ gpuPool: { used: 2, cap: 2 } });
  await f.gpuMode();
  expect(f.text()).toContain('Your organization is using all 2 of its GPUs. Stop a GPU sandbox to free one.');
  expect([...f.node.querySelectorAll('.gpu-line')].every(l => l.disabled)).toBe(true);
  expect(f.button('Create sandbox').disabled).toBe(true);
  const name = f.node.querySelector('input[placeholder="my-sandbox"]');
  await act(async () => { name.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  expect(f.posts).toEqual([]);
});

test('near the org limit only the counts that still fit can be picked', async () => {
  const f = await open({ gpuPool: { used: 3, cap: 4 } });
  await f.gpuMode();
  expect([...f.node.querySelectorAll('[aria-label="Number of GPUs"] button')].map(b => [b.textContent, b.disabled])).toEqual([['1', false], ['2', true], ['4', true]]);
  expect(f.count(2).title).toBe('Your organization has 1 of 4 GPUs left');
});

test('gpu_type is sent only for a named model: a server that lists none is asked for any GPU', async () => {
  const f = await open({ gpuCapacity: { gpuTotal: 4, gpuAllocated: 1, gpuFree: 3 }, gpuPool: null });
  await f.gpuMode();
  expect([...f.node.querySelectorAll('.gpu-line')].map(l => l.textContent)).toEqual(['Any GPU3 free']);
  expect(f.total()).toBe('GPU price not set');
  await f.press(f.count(2));
  await f.create();
  expect(f.posts[0].gpus).toBe(2);
  expect(f.posts[0]).not.toHaveProperty('gpu_type');
});

test('models without a price drop the price column and the total says so', async () => {
  const f = await open({ gpuCapacity: { ...CAPACITY, models: CAPACITY.models.map(m => ({ ...m, price_usd_hour: null })) } });
  await f.gpuMode();
  expect(f.node.querySelector('.gpu-lines').hasAttribute('data-unpriced')).toBe(true);
  expect(f.node.querySelector('.gpu-lines').textContent).not.toContain('$');
  expect(f.total()).toBe('GPU price not set');
});

test('back on CPU the form has the template it had, and no GPU', async () => {
  const f = await open();
  await f.gpuMode();
  await f.press(f.button('CPU'));
  await f.create();
  expect(f.posts[0]).toMatchObject({ template: 'pt-base', cpu: 2, ram_mb: 2048, disk_gb: 10 });
  expect(f.posts[0]).not.toHaveProperty('gpus');
});

test('closing the form leaves GPU mode, so the next sandbox gets no GPU nobody asked for', async () => {
  const f = await open();
  await f.gpuMode();
  await f.show({ open: false });
  await f.show({ open: true });
  expect(f.button('CPU').getAttribute('aria-pressed')).toBe('true');
  await f.create();
  expect(f.posts[0]).not.toHaveProperty('gpus');
});

test('while the GPUs load nothing can be created, and the first free model is picked when they arrive', async () => {
  const f = await open({ gpuCapacity: undefined });
  await f.gpuMode();
  expect(f.button('Create sandbox').disabled).toBe(true);
  await f.show({ gpuCapacity: CAPACITY });
  expect(f.line('L40S').getAttribute('aria-pressed')).toBe('true');
  expect(f.text()).toContain('4 vCPU · 16 GiB RAM · 40 GiB disk');
});

test('an org with no CUDA template boots the default and is told it has no driver', async () => {
  const f = await open({ templates: [TEMPLATES[0]] });
  await f.gpuMode();
  expect(f.templates()).toEqual(['__platinum_default__']);
  expect(f.text()).toContain('No CUDA template yet');
  await f.create();
  expect(f.posts[0]).not.toHaveProperty('template');
  expect(f.posts[0]).toMatchObject({ gpus: 1, cpu: 4, ram_mb: 16384, disk_gb: 40 });
});

test('the offer: nothing on offer, a limit that did not arrive, and an answer that failed', () => {
  expect(gpuOffer({ gpuTotal: 0, gpuFree: 0, models: [] }).message).toBe('No GPUs are offered right now.');
  expect(gpuOffer({ gpuTotal: 0, gpuFree: 0 }).lines).toEqual([]);
  expect(gpuOffer(CAPACITY, { used: 1, cap: null }).lines[0].max).toBe(5);
  expect(gpuOffer(null).lines).toMatchObject([{ type: null, free: null, max: 8 }]);
  expect(gpuOffer({ models: [{ type: 'h100', free: 0 }] }).message).toBe('Every GPU is in use right now. Try again in a few minutes.');
  expect(cudaTemplates([{ name: 'barracuda' }])).toEqual([]);
  expect(hourUsd({ cpu: NaN, ramMb: 1024, diskGb: 1 })).toBeNaN();
});
