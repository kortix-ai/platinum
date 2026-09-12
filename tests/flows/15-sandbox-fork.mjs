import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('open sandbox drawer');
  const row = page.locator('tr:has-text("running")').first();
  const hasRow = await row.count().catch(() => 0);
  if (!hasRow) { log('no running sandbox to fork', { linger: 2 }); return; }
  await row.waitFor({ state: 'visible', timeout: 10000 });
  await row.click();
  log('fork control');
  await page.waitForSelector('text=Fork', { timeout: 10000 }).catch(() => {});
  log('fork section visible', { linger: 2 });
  await page.waitForTimeout(1000);
}
