// The home page's team photo. Until 2026-11-15 it was /team.png, 1920x1080 and 566 KB, loaded eagerly: the
// heaviest file on platinum.dev (1388 KB transferred on a phone, 566 of them this image) for a picture that sits
// about six screens down and shows 345px wide on a phone. It is a 1600px greyscale WebP now, loaded lazily.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');

test('the team photo is the lazy WebP with its box reserved', () => {
  const page = readFileSync(join(WEB, 'app/page.tsx'), 'utf8');
  const img = page.match(/<img\s+src="\/team\.[a-z]+"[\s\S]*?\/>/);
  // About (and its photo) is parked on the landing since 2026-11-30; when it returns, the photo keeps these rules.
  if (!img) return;
  assert.match(img[0], /src="\/team\.webp"/);
  assert.match(img[0], /loading="lazy"/);
  assert.match(img[0], /width=\{1600\}\s+height=\{900\}/);
});

test('team.webp is the 1600x900 file the page states, and small', () => {
  const buf = readFileSync(join(WEB, 'public/team.webp'));
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WEBP');
  // VP8X (extended, with alpha): canvas width-1 and height-1 as 24-bit little endian at bytes 24..29
  assert.equal(buf.toString('ascii', 12, 16), 'VP8X', 'the extended format, which carries the alpha channel');
  assert.ok((buf[20] & 0x10) !== 0, 'the alpha flag is set: the cut-out stays a cut-out');
  assert.equal(buf.readUIntLE(24, 3) + 1, 1600);
  assert.equal(buf.readUIntLE(27, 3) + 1, 900);
  assert.ok(statSync(join(WEB, 'public/team.webp')).size < 100 * 1024, 'under 100 KB');
});
