import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('filter by state');
  await page.waitForSelector('select[title="filter by state"]', { timeout: 15000 });
  await page.selectOption('select[title="filter by state"]', 'running');
  await page.waitForTimeout(800);
  log('running filter applied', { linger: 2 });
  await page.waitForTimeout(1000);
}
