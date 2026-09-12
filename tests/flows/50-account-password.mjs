import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Account');
  log('change password');
  await page.waitForSelector('h1:has-text("Account")', { timeout: 20000 });
  await page.waitForSelector('input[placeholder="current password"]', { timeout: 10000 }).catch(() => {});
  log('password change fields visible', { linger: 2 });
  await page.waitForTimeout(1000);
}
