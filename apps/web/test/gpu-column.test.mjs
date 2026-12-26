// The Sandboxes list names each sandbox's GPUs in a column of its own, and an org without GPUs never sees the column.
import { afterEach, expect, test } from 'bun:test';
import { gpuName, gpuText } from '../lib/gpu.ts';
import { meOf, mountDashboard } from './dash-rig.mjs';

let page;
afterEach(async () => { await page?.close(); page = null; });

const row = (id, extra = {}) => ({ id, name: id, state: 'running', runtime: 'microvm', region: 'eu', templateName: 'pt-base', createdAt: new Date().toISOString(), gpus: 0, gpuType: null, ...extra });
const open = async (features, rows) => {
  page = await mountDashboard('sandboxes', {
    '/v1/auth/me': meOf(features), '/v1/templates': [], '/v1/runtimes': { runtimes: [] },
    '/v1/sandboxes': { rows, total: rows.length, has_more: false },
  });
  const cells = (tr, tag) => [...tr.querySelectorAll(tag)].map(c => c.textContent.trim());
  const trs = [...page.node.querySelectorAll('table tr')];
  return { heads: cells(trs[0], 'th'), rows: trs.slice(1).map(tr => cells(tr, 'td')) };
};

test('an org with GPU access sees the GPUs of each sandbox, by the name of the model', async () => {
  const t = await open({ gpuEnabled: true }, [
    row('placed', { gpus: 2, gpuType: null, gpuModel: '10de:2330' }), row('asked', { gpus: 1, gpuType: 'l40s' }), row('any', { gpus: 4 }), row('cpu-only')]);
  const at = t.heads.indexOf('GPU');
  expect(at).toBe(3);
  expect(t.rows.map(r => r[at])).toEqual(['2× H100', '1× L40S', '4× GPU', '—']);
  expect(t.rows[0]).toHaveLength(t.heads.length);
});

test('an org without GPU access and without a GPU sandbox has no GPU column', async () => {
  const t = await open({}, [row('one'), row('two')]);
  expect(t.heads.filter(Boolean)).toEqual(['sandbox', 'state', 'template', 'region', 'last active', 'age', 'actions']);
  expect(t.rows).toHaveLength(2);
  expect(page.node.innerHTML).not.toContain('gpu-tag');
});

test('an org whose access was switched off still sees the GPU sandbox it kept', async () => {
  const t = await open({}, [row('kept', { gpus: 1, gpuModel: '10de:26b9' })]);
  expect(t.rows[0][t.heads.indexOf('GPU')]).toBe('1× L40S');
});

test('a model the table does not know reads as the API wrote it', () => {
  expect([gpuName('b300'), gpuName('10de:ffff'), gpuName(null)]).toEqual(['B300', '10DE:FFFF', 'GPU']);
  expect(gpuText({ gpus: 0, gpuType: 'h100' })).toBe('');
});
