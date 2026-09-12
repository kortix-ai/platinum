import { login, gotoTab, waitForList } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('sandbox list loaded');
  await page.waitForSelector('input[placeholder="search sandboxes…"]', { timeout: 20000 });
  log('search sandbox list');
  await page.fill('input[placeholder="search sandboxes…"]', 'qa');
  await page.waitForTimeout(800);
  log('search filtered', { linger: 2 });
  await page.waitForTimeout(1000);
}
