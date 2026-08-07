import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('find a running sandbox');
  const runningRow = page.locator('tr:has-text("running")').first();
  const hasRunning = await runningRow.count().catch(() => 0);
  if (!hasRunning) { log('no running sandbox to stop', { linger: 2 }); return; }
  await runningRow.waitFor({ state: 'visible', timeout: 10000 });
  log('click Stop');
  await page.locator('button:has-text("Stop")').first().click().catch(() => {});
  log('stop requested', { linger: 2 });
  await page.waitForTimeout(1200);
}
