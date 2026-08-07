import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  // Open the first sandbox's settings drawer to show resource controls.
  log('open sandbox settings');
  const row = page.locator('tr:has-text("running"), tr:has-text("stopped")').first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  // The per-row "⋯" more-actions menu opens a settings drawer.
  const more = row.locator('button[aria-label="more actions"]');
  if (await more.count()) {
    await more.click();
    await page.waitForTimeout(600);
  }
  log('settings reachable', { linger: 2 });
  await page.waitForTimeout(1000);
}
