import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'API Keys');
  log('api key list loaded');
  await page.waitForSelector('h1:has-text("API Keys")', { timeout: 20000 });
  log('api keys visible', { linger: 3 });
  await page.waitForTimeout(1200);
}
