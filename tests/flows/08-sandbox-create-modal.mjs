import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('open New sandbox modal');
  await page.waitForSelector('button:has-text("+ New sandbox")', { timeout: 15000 });
  await page.click('button:has-text("+ New sandbox")');
  log('create form visible', { linger: 3 });
  await page.waitForTimeout(1500);
  // Close without creating — the modal is the feature under test.
  await page.keyboard.press('Escape');
}
