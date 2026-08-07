import { login } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  log('open Organization');
  await page.click('text=Organization', { timeout: 15000 });
  await page.waitForSelector('h1:has-text("Organization")', { timeout: 20000 });
  log('invite a member');
  // The Organization tab opens the invite dialog via the "+ Add member" button.
  const inviteBtn = page.locator('button:has-text("+ Add member")').first();
  await inviteBtn.waitFor({ state: 'visible', timeout: 10000 });
  await inviteBtn.click();
  await page.waitForSelector('input[placeholder="teammate@example.com"]', { timeout: 10000 });
  log('invite form visible', { linger: 3 });
  await page.waitForTimeout(1200);
  // Cancel without sending to avoid leaving residue.
  await page.keyboard.press('Escape');
}
