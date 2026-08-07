import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Webhooks');
  log('open Add webhook form');
  await page.waitForSelector('h1:has-text("Webhooks")', { timeout: 20000 });
  await page.locator('button:has-text("Add webhook")').first().click().catch(() => {});
  log('url field visible');
  await page.waitForSelector('input[placeholder*="your.app/webhooks"]', { timeout: 10000 }).catch(() => {});
  log('webhook form visible', { linger: 3 });
  await page.waitForTimeout(1200);
  await page.keyboard.press('Escape');
}
