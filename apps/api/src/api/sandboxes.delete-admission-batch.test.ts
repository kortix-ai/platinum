import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('DELETE sends fresh late admission with its terminal batch, without a separate row-load dependency', () => {
  const source = readFileSync(new URL('./sandboxes.ts', import.meta.url), 'utf8');
  const route = source.slice(source.indexOf(".delete('/:id', async (c) => {"), source.indexOf("// Sweep failed-start rows"));
  expect(route).toContain("set_config('pt.delete_admitted'");
  expect(route).not.toContain('await loadSbx(c)');
  expect(route).toMatch(/enqueueDeleteWithTombstone\(\{[\s\S]*?admission,[\s\S]*?\}, tx, tombstone\)/);
});
