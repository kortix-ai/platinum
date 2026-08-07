import { login } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  log('volumes tab present?');
  // Volumes is feature-gated; the nav entry only appears when enabled.
  const volumesNav = page.locator('text=Volumes').first();
  const hasVolumes = await volumesNav.count().catch(() => 0);
  if (hasVolumes) {
    await volumesNav.click({ timeout: 10000 }).catch(() => {});
    log('volumes visible', { linger: 2 });
  } else {
    log('volumes feature gated (expected)', { linger: 2 });
  }
  await page.waitForTimeout(1000);
}
