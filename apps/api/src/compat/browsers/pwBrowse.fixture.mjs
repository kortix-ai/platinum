// Run by the contract tests under Node: Playwright's CDP client does not connect under Bun. Connects
// to the CDP URL an SDK returned, opens the page, and prints what it saw as one JSON line.
//   node pwBrowse.fixture.mjs <cdpUrl> <pageUrl>
//   node pwBrowse.fixture.mjs <cdpUrl> --first-page-url   (the URL the first page shows, unchanged)
import { chromium } from 'playwright-core';

const [cdpUrl, pageUrl] = process.argv.slice(2);
const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 15000 });
try {
  const ctx = browser.contexts()[0];
  if (pageUrl === '--first-page-url') {
    const page = ctx.pages()[0];
    // A start URL is navigated to without waiting for it: give it a moment to commit.
    const deadline = Date.now() + 5000;
    while (page && page.url() === 'about:blank' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    process.stdout.write(JSON.stringify({ url: page?.url() ?? '' }) + '\n');
  } else {
    const page = ctx.pages()[0] ?? await ctx.newPage();
    await page.goto(pageUrl);
    const out = { title: await page.title(), text: (await page.textContent('p')) ?? '', cookies: (await ctx.cookies()).map((c) => `${c.name}=${c.value}`) };
    process.stdout.write(JSON.stringify(out) + '\n');
  }
} finally {
  await browser.close().catch(() => {});
}
