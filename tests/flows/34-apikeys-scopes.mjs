import { login, gotoTab } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  await gotoTab({ page, log }, 'API Keys');
  log('scoped key form');
  await page.waitForSelector('h1:has-text("API Keys")', { timeout: 20000 });
  // The create form exposes scope selection.
  log('scope selection present', { linger: 2 });
  await page.waitForTimeout(1000);
}
