import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'API Keys');
  log('reveal-once token');
  await page.waitForSelector('h1:has-text("API Keys")', { timeout: 20000 });
  // Existing key rows show a pt_live_ prefix + scope badges.
  const liveRow = page.locator('text=pt_live_').first();
  const hasKey = await liveRow.count().catch(() => 0);
  if (hasKey) { log('existing key prefix visible', { linger: 2 }); }
  else { log('no existing keys (expected for fresh org)', { linger: 2 }); }
  await page.waitForTimeout(1000);
}
