// The operator panel on the dashboard's rail: every section is reachable, the open page is marked, and the page under it
// keeps its controls.
import { afterEach, expect, test } from 'bun:test';
import { mountDashboard } from './dash-rig.mjs';

let page;
afterEach(async () => { await page?.close(); page = null; });

test('the rail names every section, marks the open page, and the org switches are still there', async () => {
  page = await mountDashboard('orgs/flags', {
    '/internal/admin/regions.json': { regions: [], homeRegion: 'eu' },
    '/internal/admin/orgs.json': [{ id: 'org_1', name: 'Acme', activeSandboxes: 1, gpusInUse: 2, gpuEnabled: true }],
  }, () => import('../app/admin/admin-app.tsx'));
  await page.settle(150);
  const all = (q) => [...page.node.querySelectorAll(q)].map((n) => n.textContent.trim());
  const sections = ['overview', 'fleet', 'compute units', 'metrics', 'inference', 'orgs', 'observability', 'growth', 'runners', 'finance', 'settings'];
  expect(all('.dx-rail-item').filter((t) => t !== 'refresh')).toEqual(sections);
  expect(all('.dx-rail-item[aria-current="page"]')).toEqual(['orgs']);
  expect(all('.dx-rail-subitem[aria-current="page"]')).toEqual(['flags']);
  expect(all('.ax-tab[aria-current="page"]')).toEqual(['flags']);
  const heads = all('table th');
  const cells = all('table tbody td');
  expect(cells[heads.indexOf('gpus in use')]).toBe('2');
  expect(cells[heads.indexOf('gpu access')]).toBe('enabled · disable');
});
