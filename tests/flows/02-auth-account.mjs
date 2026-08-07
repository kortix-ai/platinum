import { login } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  log('open Account');
  await page.click('text=Account', { timeout: 15000 });
  await page.waitForSelector('h1:has-text("Account")', { timeout: 20000 });
  log('account profile visible', { linger: 3 });
  await page.waitForTimeout(1200);
}
