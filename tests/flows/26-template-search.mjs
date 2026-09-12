import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Templates');
  log('search templates');
  await page.waitForSelector('input[placeholder="search templates…"]', { timeout: 20000 });
  await page.fill('input[placeholder="search templates…"]', 'pt-base');
  await page.waitForTimeout(800);
  log('filtered to pt-base', { linger: 2 });
  await page.waitForTimeout(1000);
}
