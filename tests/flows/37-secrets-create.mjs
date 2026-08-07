import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Secrets');
  log('open New secret form');
  await page.waitForSelector('h1:has-text("Secrets")', { timeout: 20000 });
  await page.locator('button:has-text("+ New secret")').first().click().catch(() => {});
  log('create secret form visible', { linger: 3 });
  await page.waitForTimeout(1200);
  await page.keyboard.press('Escape');
}
