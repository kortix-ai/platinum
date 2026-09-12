export default async function run({ page, log }) {
  log('open docs');
  await page.goto(process.env.DASH_URL + '/docs');
  await page.waitForSelector('body', { timeout: 30000 });
  log('docs visible', { linger: 3 });
  await page.waitForTimeout(1500);
}
