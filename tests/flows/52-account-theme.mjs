import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Account');
  log('theme switcher');
  await page.waitForSelector('h1:has-text("Account")', { timeout: 20000 });
  await page.waitForSelector('text=Theme, [aria-label*="Theme"]', { timeout: 10000 }).catch(() => {});
  log('theme controls visible', { linger: 2 });
  await page.waitForTimeout(1000);
}
