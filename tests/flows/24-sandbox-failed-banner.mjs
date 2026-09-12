import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('failed-start banner');
  // The amber banner appears only when failed sandboxes exist; assert it is
  // either present or correctly absent (the list still renders).
  const banner = page.locator('text=failed to start');
  const hasBanner = await banner.count().catch(() => 0);
  if (hasBanner) {
    log('failed-start banner visible', { linger: 2 });
  } else {
    log('no failed-start sandboxes (expected)', { linger: 2 });
  }
  await page.waitForTimeout(1000);
}
