import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Templates');
  log('open a template');
  const row = page.locator('tr:has-text("ready")').first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  await row.click();
  log('template details', { linger: 3 });
  await page.waitForTimeout(1500);
}
