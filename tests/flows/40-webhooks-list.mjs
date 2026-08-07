import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Webhooks');
  log('webhook list loaded');
  await page.waitForSelector('h1:has-text("Webhooks")', { timeout: 20000 });
  log('webhooks visible', { linger: 3 });
  await page.waitForTimeout(1200);
}
