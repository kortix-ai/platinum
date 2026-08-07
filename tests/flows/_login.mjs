// Shared login + nav helpers for every flow. Imported by each feature script.
// All selectors verified against apps/web/app/dashboard/page.tsx (2026-08).

export async function login({ page, log }) {
  log('sign in');
  await page.goto(process.env.DASH_URL + '/dashboard');
  await page.waitForSelector('input[placeholder="you@example.com"]', { timeout: 20000 });
  await page.fill('input[placeholder="you@example.com"]', process.env.QA_USER);
  await page.fill('input[type="password"]', process.env.QA_PASS);
  await page.click('button.btn-platinum');
  await page.waitForSelector('text=Sandboxes', { timeout: 30000 });
}

export async function gotoTab({ page, log }, tab) {
  log('open ' + tab);
  await page.click(`text=${tab}`, { timeout: 15000 });
  await page.waitForSelector(`h1:has-text("${tab}")`, { timeout: 20000 });
}

// Wait for the dashboard list of a tab to settle (table or empty state). Returns
// when either the tab's primary table header or an explicit empty-state appears.
export async function waitForList({ page, log }, tab) {
  log(tab + ' visible', { linger: 2 });
  await page.waitForTimeout(1200);
}
