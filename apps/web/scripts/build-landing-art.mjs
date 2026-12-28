// Regenerates apps/web/public/landing/art/*.webp: the stills of the home page's 3D blocks, transparent, at twice their
// size on the page. figure-*: the single pieces of the product rows and the Vision cards. still-*: each product
// picture at its `still` moment, for a browser without WebGL. Run it after a change in app/_landing_classic/art/.
//
//   cd apps/web
//   npm i --no-save playwright@1.56.1 && npx playwright install chromium   # once
//   node scripts/build-landing-art.mjs
import { chromium } from 'playwright';
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const web = new URL('..', import.meta.url).pathname;
const out = join(web, 'public/landing/art');
mkdirSync(out, { recursive: true });
const PRODUCTS = ['sandboxes', 'volumes', 'browsers', 'runners', 'ai-gateway'];
const IDS = [...[...PRODUCTS, 'machines', 'isolated', 'surfaces'].map((x) => `figure/${x}`), ...PRODUCTS.map((x) => `still/${x}`)];

const tmp = mkdtempSync(join(tmpdir(), 'pt-art-'));
execFileSync('bun', ['build', join(web, 'scripts/landing-art/render.ts'), '--outdir', tmp, '--format', 'iife', '--production'], { cwd: web, stdio: 'inherit' });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
  await context.route('http://art.test/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><canvas></canvas><script src="render.js"></script>' });
    return route.fulfill({ path: pathname === '/render.js' ? join(tmp, 'render.js') : join(web, 'public', pathname) });
  });
  for (const id of IDS) {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`http://art.test/?id=${id}`);
    await page.waitForFunction(() => window.__ready, null, { timeout: 60000 });
    if (errors.length) throw new Error(`${id}: ${errors.join('; ')}`);
    const png = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png').split(',')[1]);
    await page.close();
    const file = join(out, `${id.replace('/', '-')}.webp`);
    await sharp(Buffer.from(png, 'base64')).webp({ quality: 88, alphaQuality: 90, effort: 6 }).toFile(file);
    console.log(file.slice(web.length), readFileSync(file).length);
  }
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
