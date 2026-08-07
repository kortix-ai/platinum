import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'API Keys');
  log('open Create key form');
  await page.waitForSelector('h1:has-text("API Keys")', { timeout: 20000 });
  await page.locator('button:has-text("Create"), button:has-text("New")').first().click().catch(() => {});
  log('create key form visible', { linger: 3 });
  await page.waitForTimeout(1200);
  await page.keyboard.press('Escape');
}
