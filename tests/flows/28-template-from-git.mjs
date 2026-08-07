import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Templates');
  log('open New template form');
  await page.waitForSelector('button:has-text("+ New template")', { timeout: 15000 });
  await page.click('button:has-text("+ New template")');
  log('switch to git source');
  await page.waitForSelector('input[placeholder="my-python"]', { timeout: 10000 });
  // The form has image vs git source tabs.
  const gitTab = page.locator('text=Git, text=Repository').first();
  if (await gitTab.count()) { await gitTab.click(); await page.waitForTimeout(500); }
  log('git source fields', { linger: 2 });
  await page.waitForTimeout(1000);
  await page.keyboard.press('Escape');
}
