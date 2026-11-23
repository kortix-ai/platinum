// The share images: /og (the master) and /og/<product> (the five product covers), drawn by the
// one layout in lib/og-card.tsx that the docs and blog cards use too. These tests render every cover through its real
// route handler and hold the wiring: the root layout points at /og, the copy lives in one module, and the layout keeps
// the brand's hard rules (no radius, no glow or wash, the site's own fonts, art from the voxel set).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GET, generateStaticParams } from '../app/og/[[...slug]]/route';
import { OG_HEADLINE, OG_MASTER_IMAGE, OG_PRODUCTS } from '../lib/og-copy';
import { clampText } from '../lib/og-card';

const WEB = resolve(import.meta.dirname, '..');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');
const call = (slug?: string[]) => GET(new Request('http://localhost/og'), { params: Promise.resolve({ slug }) });

/** Width and height from a PNG's IHDR chunk. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

test('the master and every product cover render as a 1200x630 PNG', { timeout: 60_000 }, async () => {
  for (const slug of [undefined, ...OG_PRODUCTS.map((p) => [p.slug])]) {
    const res = await call(slug);
    assert.equal(res.status, 200, `/og/${slug?.join('/') ?? ''}`);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.deepEqual(pngSize(new Uint8Array(await res.arrayBuffer())), { width: 1200, height: 630 });
  }
});

test('an unknown product or a deeper path is a 404, and the build writes exactly the six covers', async () => {
  for (const slug of [['nope'], ['sandboxes', 'x']]) {
    await assert.rejects(call(slug), (e: { digest?: string }) => e.digest === 'NEXT_HTTP_ERROR_FALLBACK;404');
  }
  assert.match(src('app/og/[[...slug]]/route.tsx'), /export const dynamicParams = false;/);
  assert.deepEqual(generateStaticParams().map((p) => p.slug.join('/')), ['', 'sandboxes', 'volumes', 'runners', 'inference', 'browsers']);
});

test('the root layout shares /og, and /aec-cover.png stays a 1200x630 PNG for links that still name it', () => {
  assert.equal(OG_MASTER_IMAGE.url, '/og');
  const layout = src('app/layout.tsx');
  assert.equal(layout.match(/images: \[OG_MASTER_IMAGE\]/g)?.length, 2, 'openGraph and twitter');
  assert.doesNotMatch(layout, /aec-cover/);
  assert.deepEqual(pngSize(new Uint8Array(readFileSync(join(WEB, 'public/aec-cover.png')))), { width: 1200, height: 630 });
});

test('the headline is written once, in lib/og-copy.ts', () => {
  assert.equal(OG_HEADLINE, 'The AI cloud you can run yourself.');
  for (const f of ['lib/og-card.tsx', 'app/og/[[...slug]]/route.tsx', 'app/layout.tsx']) assert.ok(!src(f).includes(OG_HEADLINE), f);
});

test('every card is the one layout, and it keeps the brand rules', () => {
  for (const f of ['app/og/[[...slug]]/route.tsx', 'app/docs-og/[[...slug]]/route.tsx', 'app/blog-og/[[...slug]]/route.tsx']) {
    const route = src(f);
    assert.match(route, /from '@\/lib\/og-card'/, `${f} draws with lib/og-card.tsx`);
    assert.doesNotMatch(route, /new ImageResponse|backgroundColor|fontFamily/, `${f} styles nothing itself`);
  }
  const card = src('lib/og-card.tsx');
  assert.doesNotMatch(card, /borderRadius|boxShadow|-gradient\(|filter:/, 'no radius, glow or wash');
  assert.doesNotMatch(card, /fetch\(/, 'nothing is fetched while a card renders');
  for (const face of ['JetBrainsMono-Regular', 'JetBrainsMono-Medium', 'Inter-Regular', 'Inter-Medium']) {
    assert.match(card, new RegExp(`'${face}\\.ttf'`));
    const bytes = readFileSync(join(WEB, 'app/fonts/og', `${face}.ttf`));
    assert.deepEqual([...bytes.subarray(0, 4)], [0, 1, 0, 0], `${face}.ttf is a TrueType font`);
  }
  for (const p of OG_PRODUCTS) assert.match(card, new RegExp(`'public/brand/voxel/platinum-voxel-${p.art}-dark\\.svg'`), p.slug);
});

test('clampText cuts long docs and blog copy at a word, with an ellipsis', () => {
  assert.equal(clampText('Short title', 80), 'Short title');
  assert.equal(clampText('a stopped sandbox bills only its disk while it waits', 40), 'a stopped sandbox bills only its disk…');
  assert.ok(clampText('x'.repeat(200), 80).length <= 80);
});
