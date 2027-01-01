import { login } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  log('open Account');
  // Account is in the workspace menu at the foot of the rail, not a row of its own.
  await page.click('.dx-rail-user', { timeout: 15000 });
  await page.click('[role="menuitem"]:has-text("Account")', { timeout: 15000 });
  await page.waitForSelector('h1:has-text("Account")', { timeout: 20000 });
  log('account profile visible', { linger: 3 });
  await page.waitForTimeout(1200);
}
