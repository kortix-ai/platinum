import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Templates');
  log('template list loaded');
  await page.waitForSelector('input[placeholder="search templates…"]', { timeout: 20000 });
  log('templates visible', { linger: 3 });
  await page.waitForTimeout(1200);
}
