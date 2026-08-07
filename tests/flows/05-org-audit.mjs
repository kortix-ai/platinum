import { login } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  log('open Audit log');
  await page.click('text=Audit log', { timeout: 15000 });
  await page.waitForSelector('h1:has-text("Audit")', { timeout: 20000 });
  log('audit actions visible', { linger: 3 });
  await page.waitForTimeout(1200);
}
