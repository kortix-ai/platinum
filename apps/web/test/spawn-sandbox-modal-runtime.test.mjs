// The New sandbox form follows the runtime. A microVM picks a template (whose
// region it runs in) and its size. A durable cell's runner is managed, so the
// form asks for a Worker and nothing about the machine. A planned runtime is
// never offered, and no runtime offers a region: a sandbox runs where its
// template is.
import { afterEach, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';

// react-dom decides at import whether the DOM fires `input` events, and that
// answer holds for every later test file in this bun process. So it loads under
// a DOM, then the globals go back: imported statically, before any DOM, it left
// forgot-password's typing unheard whenever CI ran this file first (web-unit
// red on main, 2026-10-31; test/react-dom-import-order.test.mjs).
const boot = new Window();
const outside = Object.fromEntries(['window', 'document', 'navigator'].map(k => [k, globalThis[k]]));
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');
Object.assign(globalThis, outside);

// The custom select needs pointer events happy-dom lacks; a native select keeps the
// same contract (value + onChange({ target: { value } })).
mock.module('@/components/platinum-select', () => ({
  PlatinumSelect: ({ value, onChange, children, className, title, disabled, ...rest }) =>
    React.createElement('select', {
      value, disabled, title, className, 'aria-label': rest['aria-label'] ?? title,
      onChange: (e) => onChange?.({ target: { value: e.target.value } }),
    }, children),
}));
mock.module('@/lib/use-is-mobile', () => ({ useIsMobile: () => false }));

const RUNTIMES = [
  { key: 'microvm', label: 'Cloud Hypervisor microVM', status: 'available', description: 'Full Linux microVM.',
    capabilities: { volumes: true, gpu: true, snapshot: true } },
  { key: 'wasm', label: 'WebAssembly', status: 'planned', description: 'not built',
    capabilities: { volumes: false, gpu: false, snapshot: false } },
  { key: 'cell', label: 'Durable cell', status: 'available', stage: 'beta', description: 'A stateful V8 isolate.',
    capabilities: { volumes: false, gpu: false, snapshot: false } },
];
const TEMPLATES = [{ id: 'tpl_1', name: 'pt-base', state: 'ready', region: 'eu-west', defaultCpu: 1, defaultRamMb: 512, defaultDiskGb: 4 }];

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
  await act(async () => root.render(React.createElement(SpawnSandboxModal, {
    open: true, onClose: () => {}, runtimes: RUNTIMES, templates: TEMPLATES,
    gpuEnabled: true, residentialProxyEnabled: true,
    volumesEnabled: true, volumes: [{ id: 'vol_1', name: 'data' }],
    apiPost: async (_p, body) => { posts.push(body); return { id: 'sbx_x' }; },
    ...extra,
  })));
  cleanups.push(async () => {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    Object.assign(globalThis, prev);
  });
  const doc = window.document;
  const text = () => node.textContent ?? '';
  const runtimeSelect = () => [...doc.querySelectorAll('select')].find(s => [...s.querySelectorAll('option')].some(o => o.getAttribute('value') === 'cell'));
  const pick = async (value) => act(async () => {
    const s = runtimeSelect();
    s.value = value;
    s.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  const create = async () => act(async () => {
    const b = [...doc.querySelectorAll('button')].find(x => x.textContent === 'Create sandbox');
    b.click();
    await new Promise(r => setTimeout(r, 0));
  });
  const type = async (label, value) => {
    const input = [...doc.querySelectorAll('label')].find(l => l.querySelector('span')?.textContent === label).querySelector('input');
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
  };
  return { text, runtimeSelect, pick, create, type, posts };
}

test('the runtime picker offers what can be created, and labels the beta', async () => {
  const f = await open();
  const labels = [...f.runtimeSelect().querySelectorAll('option')].map(o => o.textContent);
  expect(labels).toEqual(['Cloud Hypervisor microVM', 'Durable cell (beta)']);
  expect(f.text()).not.toContain('WebAssembly');
});

test('a microVM picks a template and a size, and never a region', async () => {
  const f = await open();
  for (const field of ['Template', 'CPU · cores', 'RAM · MiB', 'Disk · GiB', 'GPUs', 'Auto-archive · days', 'Exit IP', 'Volumes']) {
    expect(f.text()).toContain(field);
  }
  expect(f.text()).toContain('Runs in eu-west, the template’s region.');
  expect(f.text()).not.toMatch(/\bRegion\b/);
  expect(f.text()).not.toContain('Worker');
  await f.create();
  expect(f.posts).toHaveLength(1);
  expect(f.posts[0]).toMatchObject({ template: 'pt-base', cpu: 1, ram_mb: 512, disk_gb: 4, auto_archive_days: 7 });
  expect(f.posts[0]).not.toHaveProperty('region');
  expect(f.posts[0]).not.toHaveProperty('runtime');
});

test('a GPU template is offered but never preselected', async () => {
  const gpu = { ...TEMPLATES[0], id: 'tpl_2', name: 'cuda-pytorch-2.16.0-9d7b363f', defaultCpu: 4, defaultRamMb: 16384, defaultDiskGb: 40 };
  const only = await open({ templates: [gpu] });
  expect(only.text()).toContain(gpu.name);
  await only.create();
  expect(only.posts[0]).not.toHaveProperty('template');
  const beside = await open({ templates: [gpu, { ...TEMPLATES[0], name: 'mine' }] });
  await beside.create();
  expect(beside.posts[0].template).toBe('mine');
});

test('GPUs take the GPU template and its size, and a size the user typed stays', async () => {
  const gpu = { ...TEMPLATES[0], id: 'tpl_2', name: 'cuda-pytorch-2.16.0-9d7b363f', defaultCpu: 4, defaultRamMb: 16384, defaultDiskGb: 40 };
  const f = await open({ templates: [...TEMPLATES, gpu] });
  await f.type('GPUs', '1');
  await f.create();
  expect(f.posts[0]).toMatchObject({ template: gpu.name, cpu: 4, ram_mb: 16384, disk_gb: 40, gpus: 1 });
  // Without GPUs again, the usual default.
  await f.type('GPUs', '0');
  await f.create();
  expect(f.posts[1]).toMatchObject({ template: 'pt-base', cpu: 1, ram_mb: 512, disk_gb: 4 });
  const typed = await open({ templates: [...TEMPLATES, gpu] });
  await typed.type('CPU · cores', '8');
  await typed.type('GPUs', '1');
  await typed.create();
  expect(typed.posts[0]).toMatchObject({ template: gpu.name, cpu: 8, ram_mb: 16384, disk_gb: 40 });
});

test('GPUs with no GPU template listed send no template and no size but a typed one', async () => {
  const f = await open();
  await f.type('GPUs', '1');
  await f.create();
  expect(f.posts[0].gpus).toBe(1);
  for (const k of ['template', 'cpu', 'ram_mb', 'disk_gb']) expect(f.posts[0]).not.toHaveProperty(k);
  await f.type('Disk · GiB', '80');
  await f.create();
  expect(f.posts[1].disk_gb).toBe(80);
  expect(f.posts[1]).not.toHaveProperty('cpu');
});

test('a durable cell asks for a Worker and nothing about its managed runner', async () => {
  const f = await open();
  await f.pick('cell');
  expect(f.text()).toContain('Worker');
  expect(f.text()).toContain('Platinum runs and sizes the cell’s runner.');
  for (const field of ['Template', 'CPU · cores', 'RAM · MiB', 'Disk · GiB', 'GPUs', 'Auto-archive · days', 'Exit IP', 'Volumes', 'Runs in']) {
    expect(f.text()).not.toContain(field);
  }
  for (const field of ['Auto-stop · min', 'Auto-delete · days', 'Network access', 'Env variables']) {
    expect(f.text()).toContain(field);
  }
  await f.create();
  expect(f.posts).toHaveLength(1);
  const body = f.posts[0];
  expect(body).toMatchObject({ runtime: 'cell', auto_archive_days: 0 });
  for (const key of ['template', 'cpu', 'ram_mb', 'disk_gb', 'gpus', 'volumes', 'network', 'region']) {
    expect(body).not.toHaveProperty(key);
  }
});

test('a cell can be created before any template has loaded', async () => {
  const f = await open({ templates: [], templatesLoaded: false });
  await f.pick('cell');
  await f.create();
  expect(f.posts).toHaveLength(1);
  expect(f.posts[0].runtime).toBe('cell');
});

test('a create refused for credit points at Billing', async () => {
  const f = await open({
    apiPost: async () => { const e = new Error('insufficient credits — add credits to create sandboxes'); e.body = { code: 'insufficient_credits' }; throw e; },
  });
  await f.create();
  expect(f.text()).toContain('insufficient credits');
  expect(f.text()).toContain('Open Billing');
});

test('any other refusal shows no Billing link', async () => {
  const f = await open({ apiPost: async () => { const e = new Error('template not ready'); e.body = { code: 'conflict' }; throw e; } });
  await f.create();
  expect(f.text()).toContain('template not ready');
  expect(f.text()).not.toContain('Open Billing');
});

// Prod, 2026-10-30: the ONE shared template a new org saw was pt-celld, the
// cell runner, so it was preselected for every first microVM.
test('a new org gets the Platinum default image, never the cell runner', async () => {
  const f = await open({ templates: [{ id: 'tpl_c', name: 'pt-celld', state: 'ready', region: 'eu-west' }] });
  expect(f.text()).toContain('Platinum default image');
  const opts = [...document.querySelectorAll('option')].map(o => o.textContent);
  expect(opts).not.toContain('pt-celld');
  await f.create();
  expect(f.posts).toHaveLength(1);
  expect(f.posts[0]).not.toHaveProperty('template');
  expect(f.posts[0]).toMatchObject({ cpu: 1, ram_mb: 512, disk_gb: 2 });
});

test('an org template still wins over the default', async () => {
  const f = await open({ templates: [{ id: 'tpl_x', name: 'my-app', state: 'ready', region: 'eu-west', defaultCpu: 2, defaultRamMb: 1024, defaultDiskGb: 5 }] });
  await f.create();
  expect(f.posts[0]).toMatchObject({ template: 'my-app', cpu: 2, ram_mb: 1024, disk_gb: 5 });
});
