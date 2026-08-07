import { login } from './_login.mjs';
export default async function run({ page, log }) {
  await login({ page, log });
  log('signed in', { linger: 3 });
  await page.waitForTimeout(1500);
}
