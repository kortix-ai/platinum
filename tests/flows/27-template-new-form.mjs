import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'Templates');
  log('open New template form');
  await page.waitForSelector('button:has-text("+ New template")', { timeout: 15000 });
  await page.click('button:has-text("+ New template")');
  log('name + image fields');
  await page.waitForSelector('input[placeholder="my-python"]', { timeout: 10000 });
  await page.waitForSelector('input[placeholder="python:3.13-slim"]', { timeout: 10000 });
  log('new template form visible', { linger: 3 });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Escape');
}
