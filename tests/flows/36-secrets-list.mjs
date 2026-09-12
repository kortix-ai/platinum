import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Secrets');
  log('secrets list loaded');
  await page.waitForSelector('h1:has-text("Secrets")', { timeout: 20000 });
  log('secrets visible', { linger: 3 });
  await page.waitForTimeout(1200);
}
