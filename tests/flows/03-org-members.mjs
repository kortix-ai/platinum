import { login } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  log('open Organization');
  await page.click('text=Organization', { timeout: 15000 });
  await page.waitForSelector('h1:has-text("Organization")', { timeout: 20000 });
  log('organization members visible', { linger: 3 });
  await page.waitForTimeout(1200);
}
