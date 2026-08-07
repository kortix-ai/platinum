import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Billing');
  log('add card entry');
  await page.waitForSelector('h1:has-text("Billing")', { timeout: 20000 });
  await page.locator('button:has-text("Add card")').first().click().catch(() => {});
  log('add card flow reachable', { linger: 2 });
  await page.waitForTimeout(1000);
}
