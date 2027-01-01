// Regenerates apps/web/public/brand/3d/*: renders of platinum.dev's 3D scenes, 1920×1200, one per line of the
// landing's journey plus the sign-in launch tower, and the previews /design-system shows. Each still is the
// landing pane rebuilt layer for layer by scripts/brand-3d/render.tsx (the violet field, the scene through the
// landing's own SceneManager on the stopped clock, the vignette), headless, at the exact size. The list and each
// still's point are app/_landing/journey/bands.ts STILLS.
//
//   cd apps/web
//   npm i --no-save playwright@1.56.1 && npx playwright install chromium   # once
//   node scripts/build-brand-3d.mjs [id ...]
//
// lib/brand-kit.ts lists these files; test/brand-kit.test.ts checks each one exists at its size.
import { chromium } from 'playwright';
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeBrandManifest } from './brand-manifest.mjs';

const web = new URL('..', import.meta.url).pathname;
const out = join(web, 'public/brand/3d');
mkdirSync(join(out, 'preview'), { recursive: true });
const [W, H] = [1920, 1200];

const tmp = mkdtempSync(join(tmpdir(), 'pt-3d-'));
const bun = (...a) => execFileSync('bun', a, { cwd: web, stdio: 'inherit' });
// iife + production: a file:// page cannot load a module script, and the production JSX runtime is what ships.
bun('build', join(web, 'scripts/brand-3d/render.tsx'), '--outdir', tmp, '--format', 'iife', '--production');
bun('build', join(web, 'app/_landing/journey/bands.ts'), '--outfile', join(tmp, 'bands.mjs'), '--target', 'node', '--format', 'esm');
const { STILLS } = await import(join(tmp, 'bands.mjs'));
writeFileSync(join(tmp, 'index.html'), '<!doctype html><html><body style="margin:0;background:#0a0a0c"><div id="root"></div><script src="render.js"></script></body></html>');

const only = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  for (const st of STILLS.filter((x) => !only.length || only.includes(x.id))) {
    const page = await (await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 })).newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`file://${tmp}/index.html?scene=${st.scene}&s=${st.s}&w=${W}&h=${H}`);
    await page.waitForFunction(() => window.__ready, null, { timeout: 300000 });
    if (errors.length) throw new Error(`${st.id}: ${errors.join('; ')}`);
    const shot = await page.screenshot();
    await page.context().close();
    const name = `platinum-3d-${st.id}-${W}x${H}`;
    // Grain does not compress: JPEG at 4:4:4, as the violet wallpapers (keeps the violet in the grain).
    await sharp(shot).jpeg({ quality: 88, mozjpeg: true, chromaSubsampling: '4:4:4' }).toFile(join(out, `${name}.jpg`));
    await sharp(shot).resize({ width: 1200 }).jpeg({ quality: 82, mozjpeg: true }).toFile(join(out, 'preview', `${name}.jpg`));
    console.log(`${name}.jpg`);
  }
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`manifest ${writeBrandManifest()} files`);
