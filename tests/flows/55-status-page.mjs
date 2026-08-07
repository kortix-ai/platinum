export default async function run({ page, log }) {
  log('open status');
  await page.goto(process.env.DASH_URL + '/status');
  await page.waitForSelector('body', { timeout: 20000 });
  log('status visible', { linger: 3 });
  await page.waitForTimeout(1500);
}
