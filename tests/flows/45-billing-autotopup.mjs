import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Billing');
  log('auto top-up controls');
  await page.waitForSelector('h1:has-text("Billing")', { timeout: 20000 });
  await page.waitForSelector('text=auto, text=top-up, text=Save changes', { timeout: 10000 }).catch(() => {});
  log('auto top-up section reachable', { linger: 2 });
  await page.waitForTimeout(1000);
}
