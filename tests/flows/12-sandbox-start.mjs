import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('find a stopped sandbox');
  const stoppedRow = page.locator('tr:has-text("stopped")').first();
  const hasStopped = await stoppedRow.count().catch(() => 0);
  if (!hasStopped) { log('no stopped sandbox to start', { linger: 2 }); return; }
  await stoppedRow.waitFor({ state: 'visible', timeout: 10000 });
  log('click Start');
  await page.locator('button:has-text("Start")').first().click().catch(() => {});
  log('start requested', { linger: 2 });
  await page.waitForTimeout(1200);
}
