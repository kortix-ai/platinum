import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Secrets');
  log('secret value hidden');
  await page.waitForSelector('h1:has-text("Secrets")', { timeout: 20000 });
  // Sealed secrets show a masked value, never plaintext.
  const masked = page.locator('text=••••').first();
  const hasMasked = await masked.count().catch(() => 0);
  if (hasMasked) { log('masked value visible', { linger: 2 }); }
  else { log('no sealed secrets yet', { linger: 2 }); }
  await page.waitForTimeout(1000);
}
