// New sandbox, GPU mode: the models with what is free and what they cost, only CUDA templates, and a size
// nobody chose is never sent. An org without GPU access never sees any of it.
import { afterEach, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import { cudaTemplates, gpuOffer, gpuPicked, hourUsd } from '../lib/gpu-offer.ts';
import { chrome, layout } from './layout-rig.mjs';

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
const setValue = (el, v) => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, v); el.dispatchEvent(new window.Event('input', { bubbles: true })); };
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
    open: true, onClose: () => {}, runtimes: [], templates: TEMPLATES, gpuEnabled: true, gpuCapacity: CAPACITY, gpuQuota: { gpus: { used: 0, cap: 8 } },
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
    field: (label) => all('label').find(l => l.textContent.startsWith(label)).querySelector('input'),
    type: (el, v) => act(async () => setValue(el, v)),
    choose: (v) => act(async () => { const s = all('select').find(e => [...e.options].some(o => o.value === '__platinum_default__')); s.value = v; s.dispatchEvent(new window.Event('change', { bubbles: true })); }),
    picked: () => all('[aria-label="Number of GPUs"] button').filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent),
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
  expect(f.templates()).toEqual(['__platinum_default__', 'cuda-pytorch-2.16.0-9d7b363f', 'cuda', 'team-cuda-train']);
});

test('what nobody chose is not sent: no template, no size, only the GPUs', async () => {
  const f = await open();
  await f.gpuMode();
  expect(f.text()).toContain('4 vCPU · 16 GiB RAM · 40 GiB disk');   // the API's own GPU image, at its own size
  await f.create();
  expect(f.posts[0]).toMatchObject({ gpus: 1, gpu_type: 'l40s' });
  for (const k of ['template', 'cpu', 'ram_mb', 'disk_gb']) expect(f.posts[0]).not.toHaveProperty(k);
});

test('a template that was picked is sent, and shows its own size', async () => {
  const f = await open();
  await f.gpuMode();
  await f.choose('team-cuda-train');
  expect(f.text()).toContain('4 vCPU · 16 GiB RAM · 60 GiB disk');
  await f.create();
  expect(f.posts[0]).toMatchObject({ template: 'team-cuda-train', gpus: 1 });
  expect(f.posts[0]).not.toHaveProperty('disk_gb');
});

test('only the size fields that were typed are sent', async () => {
  const f = await open();
  await f.gpuMode();
  await f.press(f.button('Edit size'));
  await f.type(f.field('CPU'), '6');
  await f.create();
  expect(f.posts[0]).toMatchObject({ cpu: 6, gpus: 1 });
  expect(f.posts[0]).not.toHaveProperty('ram_mb');
  expect(f.posts[0]).not.toHaveProperty('disk_gb');
});

test('more GPUs suggest a bigger size, which is used and sent only once it is pressed', async () => {
  const f = await open();
  await f.gpuMode();
  await f.press(f.line('H100'));
  expect(f.text()).not.toContain('Suggested');
  await f.press(f.count(2));
  expect(f.text()).toContain('4 vCPU · 16 GiB RAM · 40 GiB disk');
  expect(f.text()).toContain('Suggested for 2 GPUs: 8 vCPU · 32 GiB RAM · 60 GiB disk');
  // 4 × 0.0324 + 16 × 0.0108 + 40 × 0.0526 / 730 + 2 × 3: what the sandbox on screen costs, not the suggested one
  expect(f.total()).toBe('$6.31per hour');
  await f.press(f.button('Use'));
  expect(f.text()).not.toContain('Suggested');
  expect(f.total()).toBe('$6.61per hour');
  await f.create();
  expect(f.posts[0]).toMatchObject({ gpus: 2, gpu_type: 'h100', cpu: 8, ram_mb: 32768, disk_gb: 60 });
});

test('a model with fewer free takes the most that fits: the button on screen is what is sent', async () => {
  const f = await open({ gpuCapacity: { gpuTotal: 16, gpuFree: 7, models: [{ type: 'l40s', free: 4, price_usd_hour: 1 }, { type: 'h100', free: 3, price_usd_hour: 3 }] } });
  await f.gpuMode();
  await f.press(f.count(4));
  await f.press(f.line('H100'));
  expect(f.picked()).toEqual(['2']);
  await f.create();
  expect(f.posts[0]).toMatchObject({ gpu_type: 'h100', gpus: 2 });
  // The org's own limit cuts a number the same way.
  const offer = gpuOffer(CAPACITY, { gpus: { used: 1, cap: 4 } });
  expect(gpuPicked(offer, { type: 'l40s', count: 8 }).count).toBe(2);
});

test('a suggestion stays within the plan, and a typed size past it is refused before it is sent', async () => {
  const f = await open({ gpuQuota: { gpus: { used: 0, cap: 8 }, perSandbox: { maxCpu: 8, maxRamMb: 32768, maxDiskGb: 50 } } });
  await f.gpuMode();
  await f.press(f.count(4));
  expect(f.text()).toContain('Suggested for 4 GPUs: 8 vCPU · 32 GiB RAM · 50 GiB disk');
  await f.press(f.button('Edit size'));
  await f.type(f.field('CPU'), '12');
  expect(f.text()).toContain('CPU can be at most 8 vCPU per sandbox on your plan.');
  expect(f.button('Create sandbox').disabled).toBe(true);
  await f.type(f.field('CPU'), '2');
  expect(f.text()).toContain('CPU must be at least 4 vCPU for this image.');
  await f.create();
  expect(f.posts).toEqual([]);
});

test('a size that is not a whole number stays refused once its field is gone', async () => {
  const f = await open();
  await f.gpuMode();
  await f.press(f.button('Edit size'));
  await f.type(f.field('CPU'), '4.5');
  await f.press(f.button('CPU'));
  await f.gpuMode();
  expect(f.button('Edit size')).toBeDefined();   // closed again: no field left for the browser to refuse
  expect(f.node.querySelector('[role=alert]')?.textContent).toBe('CPU must be a whole number.');
  await f.create();
  expect(f.posts).toEqual([]);
});

test('a plan too small for the GPU image blocks the create and says what it takes', async () => {
  const f = await open({ gpuQuota: { gpus: { used: 0, cap: 8 }, perSandbox: { maxCpu: 4, maxRamMb: 8192, maxDiskGb: 20 } } });
  await f.gpuMode();
  expect(f.node.querySelector('[role=alert]').textContent).toBe('This image needs at least 4 vCPU, 16 GiB RAM and 40 GiB disk. Your plan allows 8 GiB RAM and 20 GiB disk per sandbox, so it needs a bigger plan.');
  expect(f.button('Create sandbox').disabled).toBe(true);
});

test('a type whose boards are priced apart shows the range the API sends, and one not charged has no price', async () => {
  const f = await open({ gpuCapacity: { gpuTotal: 8, gpuFree: 6, models: [
    { type: 'l40s', total: 6, allocated: 1, free: 5, price_usd_hour: null, price_usd_hour_min: 1, price_usd_hour_max: 1.5 },
    { type: 'h100', total: 2, allocated: 1, free: 1, price_usd_hour: 0, price_usd_hour_min: 0, price_usd_hour_max: 0 }] } });
  await f.gpuMode();
  expect([...f.node.querySelectorAll('.gpu-line')].map(l => l.textContent)).toEqual(['L40S48 GB5 free$1.00–1.50', 'H10080 GB1 free—']);
  expect(f.total()).toBe('$1.31–1.81per hour');
});

test('boards of one type at different prices are one choice with a price range', async () => {
  const f = await open({ gpuCapacity: { gpuTotal: 8, gpuFree: 6, models: [
    { type: 'l40s', free: 3, price_usd_hour: 1 }, { type: 'l40s', free: 2, price_usd_hour: 1.5 }, { type: 'h100', free: 1, price_usd_hour: 3 }] } });
  await f.gpuMode();
  expect([...f.node.querySelectorAll('.gpu-line')].map(l => l.textContent)).toEqual(['L40S48 GB5 free$1.00–1.50', 'H10080 GB1 free$3.00/hr']);
  expect(f.node.querySelectorAll('.gpu-line[aria-pressed=true]')).toHaveLength(1);
  expect(f.total()).toBe('$1.31–1.81per hour');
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
  const f = await open({ gpuQuota: { gpus: { used: 2, cap: 2 } } });
  await f.gpuMode();
  expect(f.text()).toContain('Your organization is using all 2 of its GPUs. Stop a GPU sandbox to free one.');
  expect([...f.node.querySelectorAll('.gpu-line')].every(l => l.disabled)).toBe(true);
  expect(f.button('Create sandbox').disabled).toBe(true);
  const name = f.node.querySelector('input[placeholder="my-sandbox"]');
  await act(async () => { name.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  expect(f.posts).toEqual([]);
});

test('near the org limit only the counts that still fit can be picked', async () => {
  const f = await open({ gpuQuota: { gpus: { used: 3, cap: 4 } } });
  await f.gpuMode();
  expect([...f.node.querySelectorAll('[aria-label="Number of GPUs"] button')].map(b => [b.textContent, b.disabled])).toEqual([['1', false], ['2', true], ['4', true]]);
  expect(f.count(2).title).toBe('Your organization has 1 of 4 GPUs left');
});

test('gpu_type is sent only for a named model: a server that lists none is asked for any GPU', async () => {
  const f = await open({ gpuCapacity: { gpuTotal: 4, gpuAllocated: 1, gpuFree: 3 }, gpuQuota: {} });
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

test('back on CPU the form is as it was left: the default image and the size that was typed', async () => {
  const f = await open();
  await f.choose('__platinum_default__');
  await f.type(f.field('CPU'), '3');
  await f.type(f.field('RAM'), '3072');
  await f.type(f.field('Disk'), '7');
  await f.gpuMode();
  await f.press(f.count(2));
  await f.press(f.button('CPU'));
  await f.create();
  expect(f.posts[0]).toMatchObject({ cpu: 3, ram_mb: 3072, disk_gb: 7 });
  for (const k of ['template', 'gpus', 'gpu_type']) expect(f.posts[0]).not.toHaveProperty(k);
});

test('CPU mode never preselects a GPU image, whatever its version or case', async () => {
  for (const name of ['cuda', 'CUDA-PyTorch', 'cuda-pytorch-2.16.0-9d7b363f', 'own-cuda-pytorch-2.17-0a1b2c3d']) {
    const f = await open({ templates: [tpl(name, 4, 16384, 40), tpl('node-22', 2, 4096, 10)] });
    await f.create();
    expect(f.posts[0].template).toBe('node-22');
  }
  const only = await open({ templates: [tpl('cuda', 4, 16384, 40)] });
  await only.create();
  expect(only.posts[0]).not.toHaveProperty('template');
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

test('nothing can be created until both the GPUs and the limits have answered', async () => {
  for (const wait of [{ gpuCapacity: undefined }, { gpuQuota: undefined }]) {
    const f = await open(wait);
    await f.gpuMode();
    expect(f.node.querySelectorAll('.gpu-line')).toHaveLength(0);
    expect(f.button('Create sandbox').disabled).toBe(true);
    await f.show({ gpuCapacity: CAPACITY, gpuQuota: { gpus: { used: 0, cap: 8 } } });
    expect(f.line('L40S').getAttribute('aria-pressed')).toBe('true');
    expect(f.button('Create sandbox').disabled).toBe(false);
  }
});

test('with no CUDA template of its own an org still starts on the GPU image the API boots', async () => {
  const f = await open({ templates: [TEMPLATES[0]] });
  await f.gpuMode();
  expect(f.templates()).toEqual(['__platinum_default__']);
  expect(f.text()).toContain('PyTorch with the NVIDIA driver, ready to use.');
  expect(f.text()).not.toContain('no GPU driver');
  await f.create();
  expect(f.posts[0]).toMatchObject({ gpus: 1 });
  expect(f.posts[0]).not.toHaveProperty('template');
});

// Every number fits its field, every model its row, and nothing leaves the form, in a real browser.
test.skipIf(!chrome)('on a phone the sizes and the models are readable', async () => {
  const f = await open();
  await f.gpuMode();
  await f.press(f.count(4));
  await f.press(f.button('Edit size'));
  await f.type(f.field('RAM'), '262144');
  await f.type(f.field('Disk'), '100');
  const got = await layout(f.node.innerHTML, [320, 375, 480, 768, 1360], '.gpu-foot, .gpu-foot span, .drawer-foot button, .gpu-sizes input, .gpu-name, .gpu-price, .gpu-line, .gpu-seg button, .gpu-line .gpu-muted');
  for (const [width, found] of Object.entries(got)) {
    expect(found.filter(e => e.text === '262144')).toHaveLength(1);
    expect([width, found.filter(e => e.clipped || e.left < 0 || e.right > Number(width)).map(e => e.text)]).toEqual([width, []]);
  }
}, 60_000);

test('the offer: nothing on offer, a limit that did not arrive, and an answer that failed', () => {
  expect(gpuOffer({ gpuTotal: 0, gpuFree: 0, models: [] }, null).message).toBe('No GPUs are offered right now.');
  expect(gpuOffer({ gpuTotal: 0, gpuFree: 0 }, null).lines).toEqual([]);
  expect(gpuOffer(CAPACITY, { gpus: { used: 1, cap: null } }).lines[0].max).toBe(5);
  expect(gpuOffer(null, null).lines).toMatchObject([{ type: null, free: null, max: 8 }]);
  expect(gpuOffer({ models: [{ type: 'h100', free: 0 }] }, null).message).toBe('Every GPU is in use right now. Try again in a few minutes.');
  expect(cudaTemplates([{ name: 'barracuda' }])).toEqual([]);
  expect(hourUsd({ cpu: NaN, ramMb: 1024, diskGb: 1 })).toBeNaN();
});
