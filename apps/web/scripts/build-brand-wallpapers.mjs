// Regenerates apps/web/public/brand/wallpapers/*: Platinum wallpapers for desktop (3840×2160) and phone
// (1290×2796), each the square mark centred on a ground. The violet grounds are the landing pane's own shader
// (scripts/brand-wallpaper/scene.tsx), rendered headless at the exact size; ink and paper are flat.
//
//   cd apps/web
//   npm i --no-save playwright@1.56.1 && npx playwright install chromium   # once
//   node scripts/build-brand-wallpapers.mjs
//
// The page lists these files in lib/brand-kit.ts; test/brand-kit.test.ts checks each one exists at its size.
import { chromium } from 'playwright';
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeBrandManifest } from './brand-manifest.mjs';

const web = new URL('..', import.meta.url).pathname;
const out = join(web, 'public/brand/wallpapers');
mkdirSync(join(out, 'preview'), { recursive: true });

// The square is 1/27 of the short side: 80 px on a 4K desktop, 48 px on a phone (a 2160 or 1290 px short side).
const SIZES = [['desktop', 3840, 2160], ['phone', 1290, 2796]];
// field: frame 0, the cross the landing opens on. quiet: frame 8000, violet only at two corners, a dark centre.
const GROUNDS = [
  { id: 'field', frame: 0 },
  { id: 'quiet', frame: 8000 },
  { id: 'ink', flat: '#0a0a0c', mark: '#fafafb' },
  { id: 'paper', flat: '#fafafb', mark: '#0a0a0a' },
];

const tmp = mkdtempSync(join(tmpdir(), 'pt-wall-'));
execFileSync('bun', ['build', join(web, 'scripts/brand-wallpaper/scene.tsx'), '--outdir', tmp, '--minify'], { cwd: web, stdio: 'inherit' });
writeFileSync(join(tmp, 'index.html'), '<!doctype html><html><body style="margin:0;background:#0a0a0c"><div id="root"></div><script src="scene.js"></script></body></html>');
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  for (const g of GROUNDS) {
    for (const [kind, w, h] of SIZES) {
      const s = Math.round(Math.min(w, h) / 27);
      const mark = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect x="${Math.round((w - s) / 2)}" y="${Math.round((h - s) / 2)}" width="${s}" height="${s}" fill="${g.mark ?? '#fafafb'}"/></svg>`);
      let ground;
      if (g.flat) {
        ground = sharp({ create: { width: w, height: h, channels: 3, background: g.flat } });
      } else {
        const page = await (await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 })).newPage();
        await page.goto(`file://${tmp}/index.html?w=${w}&h=${h}&frame=${g.frame}`);
        await page.waitForFunction(() => document.querySelector('canvas'), null, { timeout: 30000 });
        await page.waitForTimeout(1500);   // first frames upload the noise texture
        const shot = await page.screenshot();
        await page.context().close();
        ground = sharp(shot);
        // The bare field, no square: the page's hero and the violet swatch lay their own content on it.
        if (kind === 'desktop' && g.id === 'field') {
          await sharp(shot).resize({ width: 1600 }).jpeg({ quality: 82, mozjpeg: true }).toFile(join(out, 'preview', `platinum-ground-${g.id}.jpg`));
        }
      }
      const name = `platinum-wallpaper-${g.id}-${kind}-${w}x${h}`;
      const img = ground.composite([{ input: mark }]);
      const file = g.flat ? `${name}.png` : `${name}.jpg`;
      // Grain does not compress: the violet grounds are JPEG (4:4:4 keeps the grain's colour); flat ones are PNG.
      await (g.flat ? img.png({ compressionLevel: 9, palette: true }) : img.jpeg({ quality: 90, mozjpeg: true, chromaSubsampling: '4:4:4' })).toFile(join(out, file));
      // The page shows a small preview cut from the same image, so a card never shows something the file is not.
      await sharp(join(out, file)).resize({ width: kind === 'desktop' ? 1600 : 540 }).jpeg({ quality: 82, mozjpeg: true })
        .toFile(join(out, 'preview', `${name}.jpg`));
      console.log(file);
    }
  }
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`manifest ${writeBrandManifest()} files`);
