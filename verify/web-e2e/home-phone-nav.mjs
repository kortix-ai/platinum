#!/usr/bin/env node
// The phone navigation (KRTX-5867), in a real browser: what a phone shows on "/" and /pricing, and that the home
// page's desktop tab bar is unchanged. For a web app built with the switch on (NEXT_PUBLIC_SITE_PHONE_NAV=1,
// apps/web/lib/site-nav.ts phoneNav); with it off, or on the home page before the switch, the phone steps fail.
//
//   phone  at 320 and 390 px, on / and /pricing: the visible header shows the logo, Star on GitHub (to the
//          repository the desktop star opens) and the Menu button, each inside the screen and none overlapping;
//          no horizontal scroll; the Menu opens on a click and on Enter, Tab reaches its links, Escape closes it
//          and gives focus back; both pages' menus hold the same links; at 390 px each menu link is followed and
//          lands on its page
//   wide   at 1440 px, /: the tab bar (Overview, Products, Pricing, Docs), its Star to the same repository and
//          Sign in, and no phone header
//
// Run against a web app that is already serving (no API key, no sign-in, read-only):
//   (cd apps/web && NEXT_PUBLIC_SITE_PHONE_NAV=1 bun run build && bun run start -p 3000)
//   DASH_E2E_SCRIPT=home-phone-nav.mjs DASH_E2E_WEB_URL=http://localhost:3000 verify/web-e2e/run.sh
// Exit 0 = every step passed, 1 = a step failed, 2 = the run could not start.
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

const WEB = (process.env.DASH_E2E_WEB_URL || 'http://localhost:3000').replace(/\/$/, '');
const GITHUB_URL = 'https://github.com/kortix-ai/platinum';   // apps/web/components/github-star.tsx
const PHONES = [320, 390];
const FOLLOW_AT = 390;

function loadPlaywright() {
  for (const from of [process.env.DASH_E2E_DEPS && join(process.env.DASH_E2E_DEPS, 'package.json'), join(homedir(), '.cache/pt-dash-e2e/package.json')]) {
    try { return from && createRequire(from)('playwright'); } catch { /* next */ }
  }
  console.error('Playwright is not installed: run verify/web-e2e/run.sh, which installs it outside the repo');
  process.exit(2);
}

const failed = [];
let passed = 0;
function step(ok, what) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (ok) passed++; else failed.push(what);
  return ok;
}
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const inside = (b, width) => b.x >= 0 && b.x + b.width <= width;

/** The header a phone sees: on / the phone bar (.pt-home-top), on a Site page the site header. */
const visibleHeader = (page) => page.locator('header.pt-site-top >> visible=true').first();

async function phone(browser, width, path, menus) {
  const at = `${path} ${width}px`;
  const page = await browser.newPage({ viewport: { width, height: 760 } });
  page.setDefaultTimeout(10_000);
  try {
    await page.goto(WEB + path, { waitUntil: 'load' });
    const bar = visibleHeader(page);
    if (!step(await bar.count() === 1, `${at}: a visible site header with the Menu`)) return;
    const logo = bar.locator('.pt-brand-link').first();
    const star = bar.locator('a[aria-label="Star Platinum on GitHub"]');
    const menu = bar.locator('.pt-site-menu-btn');
    step(await star.isVisible(), `${at}: Star on GitHub is visible`);
    step(await star.getAttribute('href') === GITHUB_URL, `${at}: Star opens ${GITHUB_URL}`);
    const [l, s, m] = await Promise.all([logo.boundingBox(), star.boundingBox(), menu.boundingBox()]);
    step(!!(l && s && m) && [l, s, m].every((b) => inside(b, width)), `${at}: logo, Star and Menu are inside the screen`);
    step(!!(l && s && m) && !overlap(l, s) && !overlap(s, m) && !overlap(l, m), `${at}: logo, Star and Menu do not overlap`);
    step(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${at}: no horizontal scroll`);

    const sheet = page.locator(`#${await menu.getAttribute('aria-controls')}`.replace(/:/g, '\\:'));
    const isOpen = async () => (await menu.getAttribute('aria-expanded')) === 'true' && (await sheet.isVisible());
    await menu.click();
    step(await isOpen(), `${at}: a click opens the Menu`);
    const links = await sheet.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
    step(links.length > 0, `${at}: the Menu lists ${links.length} links`);
    menus.push({ at, links });
    await page.keyboard.press('Escape');
    step(!(await isOpen()) && await menu.evaluate((el) => el === document.activeElement), `${at}: Escape closes it and focus is back on Menu`);
    await page.keyboard.press('Enter');
    step(await isOpen(), `${at}: Enter opens it from the keyboard`);
    await page.keyboard.press('Tab');
    step(await sheet.evaluate((el) => el.contains(document.activeElement) && document.activeElement.tagName === 'A'), `${at}: Tab reaches a Menu link`);
    await menu.click();
    step(!(await isOpen()), `${at}: a second click closes it`);

    if (width !== FOLLOW_AT) return;
    for (const href of links) {
      await page.goto(WEB + path, { waitUntil: 'load' });
      await visibleHeader(page).locator('.pt-site-menu-btn').click();
      // path, query and hash: /dashboard#login and /dashboard#signup are different places
      const want = new URL(href, WEB);
      const at_ = (u) => u.pathname + u.search + u.hash;
      const link = page.locator(`header.pt-site-top >> visible=true`).first().locator(`.pt-site-sheet a[href="${href}"]`);
      await Promise.all([page.waitForURL((u) => at_(u) === at_(want), { timeout: 60_000 }).catch(() => {}), link.click()]);
      step(at_(new URL(page.url())) === at_(want), `${at}: the Menu's ${href} link opens ${at_(new URL(page.url()))}`);
    }
  } finally {
    await page.close();
  }
}

async function wide(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10_000);
  try {
    await page.goto(WEB + '/', { waitUntil: 'load' });
    const bar = page.locator('.pt-tabbar');
    step(await bar.isVisible(), '/ 1440px: the tab bar is visible');
    const tabs = await bar.locator('.pt-tab >> visible=true').allInnerTexts();
    step(['OVERVIEW', 'PRODUCTS', 'PRICING', 'DOCS'].every((t, i) => tabs[i]?.trim().toUpperCase() === t), `/ 1440px: tabs ${tabs.slice(0, 4).join(', ')}`);
    step(await bar.locator('a[aria-label="Star Platinum on GitHub"]').getAttribute('href') === GITHUB_URL, `/ 1440px: the tab bar Star opens ${GITHUB_URL}`);
    step(await bar.locator('#nav-cta').isVisible(), '/ 1440px: Sign in is in the tab bar');
    step(!(await page.locator('header.pt-home-top').isVisible()), '/ 1440px: no phone header');
  } finally {
    await page.close();
  }
}

const { chromium } = loadPlaywright();
let browser;
try {
  browser = await chromium.launch();
} catch (e) {
  console.error(`chromium did not start: ${e.message}`);
  process.exit(2);
}
try {
  const menus = [];
  // a step that cannot find what it looks for times out: that is a FAIL line, never a crash
  const run = (what, fn) => fn().catch((e) => step(false, `${what}: ${e.message.split('\n')[0]}`));
  for (const width of PHONES) for (const path of ['/', '/pricing']) await run(`${path} ${width}px`, () => phone(browser, width, path, menus));
  for (const width of PHONES) {
    const [home, pricing] = ['/', '/pricing'].map((p) => menus.find((m) => m.at === `${p} ${width}px`)?.links.join(' '));
    step(!!home && home === pricing, `${width}px: / and /pricing menus hold the same links`);
  }
  await run('/ 1440px', () => wide(browser));
} finally {
  await browser.close();
}
console.log(`home-phone-nav: ${passed} pass, ${failed.length} fail (${WEB})`);
process.exit(failed.length ? 1 : 0);
