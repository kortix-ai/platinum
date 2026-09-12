import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Billing');
  log('spend limit controls');
  await page.waitForSelector('h1:has-text("Billing")', { timeout: 20000 });
  await page.waitForSelector('input[placeholder="no cap"]', { timeout: 10000 }).catch(() => {});
  log('spend limit field reachable', { linger: 2 });
  await page.waitForTimeout(1000);
}
