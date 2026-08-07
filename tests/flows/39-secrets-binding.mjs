import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Secrets');
  log('secret binding allowlist');
  await page.waitForSelector('h1:has-text("Secrets")', { timeout: 20000 });
  log('binding allowlist reachable', { linger: 2 });
  await page.waitForTimeout(1000);
}
