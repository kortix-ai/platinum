import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('select a sandbox row');
  const checkbox = page.locator('input[type="checkbox"], input[aria-label="select"]').first();
  await checkbox.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  if (await checkbox.count()) {
    await checkbox.click();
    log('row selected, bulk bar appears', { linger: 2 });
  } else {
    log('no checkbox present', { linger: 2 });
  }
  await page.waitForTimeout(1000);
}
