import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Billing');
  log('usage by sandbox');
  await page.waitForSelector('h1:has-text("Billing")', { timeout: 20000 });
  await page.waitForSelector('text=Sandboxes created', { timeout: 10000 }).catch(() => {});
  log('usage tables visible', { linger: 2 });
  await page.waitForTimeout(1000);
}
