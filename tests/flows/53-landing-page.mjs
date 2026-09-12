export default async function run({ page, log }) {
  log('open landing');
  await page.goto(process.env.DASH_URL + '/');
  await page.waitForSelector('main, body', { timeout: 20000 });
  log('landing visible', { linger: 3 });
  await page.waitForTimeout(1500);
}
