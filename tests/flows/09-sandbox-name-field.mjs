import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Sandboxes');
  log('open New sandbox modal');
  await page.waitForSelector('button:has-text("+ New sandbox")', { timeout: 15000 });
  await page.click('button:has-text("+ New sandbox")');
  log('name the sandbox');
  await page.waitForSelector('input[placeholder="my-sandbox"]', { timeout: 10000 });
  await page.fill('input[placeholder="my-sandbox"]', 'qa-rec-' + Date.now());
  log('named, ready to create', { linger: 2 });
  await page.waitForTimeout(1000);
  await page.keyboard.press('Escape');
}
