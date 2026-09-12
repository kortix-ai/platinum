import { login } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  log('apps tab present?');
  // Apps is feature-gated; the nav entry only appears when enabled.
  const appsNav = page.locator('text=Apps').first();
  const hasApps = await appsNav.count().catch(() => 0);
  if (hasApps) {
    await appsNav.click({ timeout: 10000 }).catch(() => {});
    log('apps visible', { linger: 2 });
  } else {
    log('apps feature gated (expected)', { linger: 2 });
  }
  await page.waitForTimeout(1000);
}
