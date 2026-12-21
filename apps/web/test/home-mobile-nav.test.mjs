// The home page's phone header (KRTX-5867). Below 1024 px "/" showed a row of section tabs and Sign in, with no logo
// and no Star on GitHub (the star was a wide-bar tab, hidden below 640 px), while every other page showed the site
// header's logo and Menu sheet. The home page now wears the site header's own actions (app/_site/site-actions.tsx)
// below 1024 px, the star shows at every width there, and the section tab bar stays as it was on wide screens.
import test from 'node:test';
import assert from 'node:assert/strict';
// bun:test only for mock.module: .mjs, because the web tsconfig has no bun types (dashboard-feature-gates.test.ts)
import { mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import { SiteActions } from '../app/_site/site-actions';
import { GITHUB_URL } from '../components/github-star';
import { headerLinks } from '../lib/site-nav';

// next/font/local and the blog collection (.source, fumadocs-mdx) only exist inside `next build` / `next dev`. The
// home page's JetBrains Mono faces need just a class name and a variable here, and the nav one published post.
mock.module('next/font/local', () => ({ default: () => ({ className: 'font', variable: 'font-var', style: { fontFamily: 'font' } }) }));
mock.module('../lib/blog-source', () => ({ hasPosts: true, posts: [], listedPosts: [], getPost: () => undefined }));
const { default: Home } = await import('../app/page');
const { SiteHeader } = await import('../app/_site/site-chrome');

const WEB = resolve(import.meta.dirname, '..');
const css = (f) => readFileSync(resolve(WEB, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** The outer element that starts with `open`, up to its matching close tag. */
function element(html, open) {
  const start = html.indexOf(open);
  assert.ok(start >= 0, `missing ${open}`);
  const tag = /^<(\w+)/.exec(open)[1];
  let depth = 0;
  for (const m of html.slice(start).matchAll(new RegExp(`<(/?)${tag}\\b[^>]*>`, 'g'))) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, start + m.index + m[0].length);
  }
  throw new Error(`${open} is not closed`);
}
/** React's useId values differ with the position in the tree; the markup around them must not. */
const noIds = (html) => html.replace(/ (id|aria-controls)="[^"]*"/g, '');

test('the home page has a phone header with the logo, Star on GitHub and the same Menu sheet as the site header', () => {
  const home = renderToStaticMarkup(h(Home));
  const bar = element(home, '<header class="pt-site-top pt-home-top">');
  assert.match(bar, /class="[^"]*pt-brand-link[^"]*"[^>]*href="\/"|href="\/"[^>]*class="[^"]*pt-brand-link/, 'the logo links home');
  const star = new RegExp(`<a href="${GITHUB_URL}" target="_blank" rel="noopener noreferrer" class="pt-site-signin pt-site-star[^"]*" aria-label="Star Platinum on GitHub">`);
  assert.match(bar, star, 'Star on GitHub, to the repository the desktop star opens');
  assert.match(bar, /<button type="button" class="pt-site-menu-btn" aria-expanded="false"/, 'a closed Menu button');
  // /pricing and every other Site page: the same actions, the same sheet, the same links
  const site = renderToStaticMarkup(h(SiteHeader));
  const actions = (html) => noIds(element(html, '<div class="pt-site-actions">'));
  assert.equal(actions(bar), actions(site));
});

test('the wide-screen tab bar keeps its tabs, Star on GitHub and Sign in', () => {
  const tabbar = element(renderToStaticMarkup(h(Home)), '<div class="pt-frame-b flex sticky top-0 z-20 pt-tabbar"');
  const labels = [...tabbar.matchAll(/<(?:a|button)\b[^>]*class="pt-tab[^"]*"[^>]*>([\s\S]*?)<\/(?:a|button)>/g)]
    .map((m) => m[1].replace(/<[^>]+>/g, ''));
  assert.deepEqual(labels.slice(0, 4), ['TopOverview', 'Products', 'Pricing', 'Docs']);
  assert.ok(tabbar.includes(`href="${GITHUB_URL}"`), 'the tab bar star');
  assert.match(tabbar, /id="nav-cta" href="\/dashboard#login"/, 'Sign in, which cta-probe swaps for Dashboard');
});

test('below 1024 px the home page shows the phone header instead of the tab bar, and the star is never hidden', () => {
  const home = css('app/_landing_classic/landing.css');
  // a rule at the start of a line is outside every @media block (the file indents rules inside one)
  assert.ok(/^\.landing-root \.pt-home-top \{ display: none; \}$/m.test(home), 'no phone header on wide screens');
  const phone = /@media \(max-width: 1023px\) \{([\s\S]*?)\n\}/.exec(home)?.[1] ?? '';
  assert.match(phone, /\.landing-root \.pt-home-top \{ display: block; \}/);
  assert.match(phone, /\.landing-root \.pt-tabbar \{ display: none; \}/);
  // the site header switches to its Menu at the same width (site.css, and MobileMenu's matchMedia)
  const site = css('app/_site/site.css');
  const wide = /@media \(min-width: 1024px\) \{([\s\S]*?)\n\}/.exec(site)?.[1] ?? '';
  assert.ok(wide.includes('.landing-root .pt-site-menu-btn, .landing-root .pt-site-sheet { display: none; }'), 'the Menu goes at 1024 px');
  // .pt-site-star also wears .pt-site-signin, which is display:none below 1024 px: its own rule comes later and wins
  const hide = site.indexOf('.landing-root .pt-site-signin {\n  display: none;');
  const show = site.indexOf('.landing-root .pt-site-star { display: inline-flex;');
  assert.ok(hide >= 0 && show > hide, 'the star rule follows the Sign in rule');
});

test('the phone Menu opens, closes from its button, a link and Escape, and hands focus back', async () => {
  const window = new Window({ url: 'https://platinum.dev/' });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = window.document.createElement('div');
  window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(h(SiteActions, { links: headerLinks(false) })));
  const button = host.querySelector('.pt-site-menu-btn');
  const sheet = () => window.document.getElementById(button.getAttribute('aria-controls'));
  const isOpen = () => button.getAttribute('aria-expanded') === 'true' && sheet().hasAttribute('data-open') && !sheet().hidden;
  const click = (el) => act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

  assert.equal(isOpen(), false);
  await click(button);
  assert.equal(isOpen(), true, 'the button opens the sheet');
  assert.equal(window.document.documentElement.style.overflow, 'hidden', 'the page behind it does not scroll');
  const hrefs = [...sheet().querySelectorAll('a')].map((a) => a.getAttribute('href'));
  for (const l of headerLinks(false)) assert.ok(hrefs.includes(l.href), `the sheet links ${l.href}`);
  await click(button);
  assert.equal(isOpen(), false, 'the button closes it');

  await click(button);
  await click(sheet().querySelector('a[href="/pricing"]'));
  assert.equal(isOpen(), false, 'following a link closes it');

  await click(button);
  await act(async () => { window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  assert.equal(isOpen(), false, 'Escape closes it');
  assert.equal(window.document.activeElement, button, 'and focus goes back to the button');
  assert.equal(window.document.documentElement.style.overflow, '', 'the page scrolls again');
  await act(async () => root.unmount());
});
