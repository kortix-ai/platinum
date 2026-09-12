import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Templates');
  log('open a template');
  const row = page.locator('tr:has-text("ready"), tr:has-text("building")').first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  await row.click();
  log('build log tab');
  await page.waitForSelector('text=Build log', { timeout: 10000 }).catch(() => {});
  log('build log reachable', { linger: 2 });
  await page.waitForTimeout(1000);
}
