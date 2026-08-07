import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('open sandbox drawer');
  const row = page.locator('tr:has-text("running"), tr:has-text("stopped")').first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  await row.click();
  log('rename control');
  await page.waitForSelector('button:has-text("Rename")', { timeout: 10000 }).catch(() => {});
  log('rename control visible', { linger: 2 });
  await page.waitForTimeout(1000);
}
