export default async function run({ page, log }) {
  log('open 404');
  await page.goto(process.env.DASH_URL + '/this-route-does-not-exist-' + Date.now());
  await page.waitForSelector('body', { timeout: 20000 });
  log('not-found rendered', { linger: 3 });
  await page.waitForTimeout(1500);
}
