// The dashboard has its own table of GPU names (apps/web/lib/gpu.ts): a type or PCI id named here must be named there,
// or the Sandboxes list shows the raw id. Here and not in apps/web's tests, which do not run when gpuModels.ts changes.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { gpuModelsOf, gpuTypeOf } from './gpuModels';

test('the dashboard names every GPU type, with the same PCI ids', async () => {
  const web = (await import(new URL('../../web/lib/gpu.ts', import.meta.url).href)).GPU_MODELS as Record<string, { ids: string[] }>;
  const src = readFileSync(new URL('./gpuModels.ts', import.meta.url), 'utf8');
  const ids = [...new Set(src.match(/\b10de:[0-9a-f]{4}\b/g))].filter((id) => gpuTypeOf(id) !== id);
  expect(ids.length).toBeGreaterThan(10);
  expect(Object.keys(web).sort()).toEqual([...new Set(ids.map(gpuTypeOf))].sort());
  for (const [type, m] of Object.entries(web)) expect([type, ...m.ids]).toEqual([type, ...gpuModelsOf(type)]);
});
