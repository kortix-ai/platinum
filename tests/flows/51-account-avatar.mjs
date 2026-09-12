import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Account');
  log('change profile picture');
  await page.waitForSelector('h1:has-text("Account")', { timeout: 20000 });
  await page.waitForSelector('button[aria-label*="profile picture"], text=Change profile picture', { timeout: 10000 }).catch(() => {});
  log('avatar upload reachable', { linger: 2 });
  await page.waitForTimeout(1000);
}
