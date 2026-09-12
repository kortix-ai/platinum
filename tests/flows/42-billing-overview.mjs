import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Billing');
  log('billing overview loaded');
  await page.waitForSelector('h1:has-text("Billing")', { timeout: 20000 });
  log('credits + usage visible', { linger: 3 });
  await page.waitForTimeout(1500);
}
