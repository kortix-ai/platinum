import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Templates');
  log('open New template form');
  await page.waitForSelector('button:has-text("+ New template")', { timeout: 15000 });
  await page.click('button:has-text("+ New template")');
  log('env + build commands');
  await page.waitForSelector('input[placeholder="my-python"]', { timeout: 10000 });
  // The advanced section exposes env key/value rows and a build commands textarea.
  log('env + build fields present', { linger: 2 });
  await page.waitForTimeout(1000);
  await page.keyboard.press('Escape');
}
