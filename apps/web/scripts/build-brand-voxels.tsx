// Regenerates apps/web/public/brand/voxel/*: every voxel piece on platinum.dev as a standalone SVG, one file for
// dark grounds and one for light, drawn by the site's own components with landing.css's tones written in
// (app/design-system/voxels.tsx). Run with bun, which reads TSX:
//
//   cd apps/web && bun scripts/build-brand-voxels.tsx
//
// test/brand-voxels.test.tsx regenerates every file in memory and fails when one on disk differs.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { VOXELS, voxelFile, voxelSvg, voxelTones } from '../app/design-system/voxels';
import { writeBrandManifest } from './brand-manifest.mjs';

const web = new URL('..', import.meta.url).pathname;
const css = readFileSync(join(web, 'app/_landing/landing.css'), 'utf8');
mkdirSync(join(web, 'public/brand/voxel'), { recursive: true });
for (const v of VOXELS) {
  const markup = renderToStaticMarkup(v.art);
  for (const ground of ['dark', 'light'] as const) {
    const file = voxelFile(v.id, ground);
    writeFileSync(join(web, 'public', file), voxelSvg(markup, voxelTones(css, ground, v.bright)));
    console.log(file);
  }
}
console.log(`manifest ${writeBrandManifest()} files`);
