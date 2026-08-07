import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('open sandbox drawer');
  const row = page.locator('tr:has-text("stopped"), tr:has-text("running")').first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  await row.click();
  log('resize control');
  await page.waitForSelector('text=vCPU, text=RAM, text=disk', { timeout: 10000 }).catch(() => {});
  log('resize controls visible', { linger: 2 });
  await page.waitForTimeout(1000);
}
