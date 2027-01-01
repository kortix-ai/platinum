// The embeddable live view (/live): any site may frame it, the rest of the site stays unframeable,
// and the page and the dashboard run one shared viewer rather than two copies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import nextConfig from '../next.config';
import { CONTENT_SECURITY_POLICY, LIVE_CONTENT_SECURITY_POLICY, SECURITY_HEADERS } from '../lib/security-headers';

const directives = (csp: string) => new Map(csp.split(';').map((d) => d.trim()).filter(Boolean)
  .map((d) => { const [name, ...values] = d.split(/\s+/); return [name, values.join(' ')] as const; }));

test('/live may be framed by any site; every other path still may not', async () => {
  const rules = await nextConfig.headers!();
  const all = rules.findIndex((r) => r.source === '/:path*');
  const live = rules.findIndex((r) => r.source === '/live');
  assert.ok(all >= 0 && live > all, 'the /live rule comes after the site-wide one, so its keys win');
  const h = new Map(rules[live]!.headers.map((x) => [x.key, x.value]));
  const d = directives(h.get('Content-Security-Policy')!);
  assert.equal(d.get('frame-ancestors'), '*');
  // The rest of the baseline stays.
  assert.equal(d.get('base-uri'), "'self'");
  assert.equal(d.get('object-src'), "'none'");
  assert.equal(d.get('form-action'), "'self'");
  assert.notEqual(h.get('X-Frame-Options'), 'DENY');
  assert.equal(h.get('Referrer-Policy'), 'no-referrer');
  assert.equal(LIVE_CONTENT_SECURITY_POLICY, CONTENT_SECURITY_POLICY.replace("frame-ancestors 'none'", 'frame-ancestors *'));
  // Site-wide: unchanged.
  assert.deepEqual(new Map(rules[all]!.headers.filter((x) => x.key !== 'X-Automation-Policy').map((x) => [x.key, x.value])),
    new Map(SECURITY_HEADERS.map((x) => [x.key, x.value])));
  assert.equal(rules.some((r) => r.source !== '/live' && r.headers.some((x) => /frame-ancestors \*/.test(x.value))), false);
});

test('the dashboard and the live page share one viewer: no second socket loop, no second input mapping', () => {
  const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8');
  const tab = read('app/dashboard/BrowsersTab.tsx'), view = read('app/dashboard/BrowserView.tsx'), parts = read('app/dashboard/browser-parts.tsx');
  const page = read('app/live/live-page.tsx'), prime = read('app/dashboard/live-prime.ts');
  for (const src of [tab, view, parts, page]) {
    assert.doesNotMatch(src, /new WebSocket\(/);
    assert.doesNotMatch(src, /Page\.startScreencast|windowsVirtualKeyCode/);
  }
  // One hook opens the dashboard's viewer (the panel and the full-size view both call it); the page has its own call.
  for (const src of [parts, page]) assert.match(src, /useLiveView\(/);
  for (const src of [tab, view]) { assert.doesNotMatch(src, /useLiveView\(/); assert.match(src, /useBrowserLive\(/); }
  // The dashboard asks for a drive live link, never the browser's CDP URL, for its viewer: the tab strip and
  // the address bar go on it. No control link stands in (it refuses every one of them), and no owner's CDP URL:
  // an API that refuses the drive mode is the view's error, in words (DRIVE_REFUSED).
  assert.match(parts, /\/live-url`, DRIVE_LINK, \{ quiet: true \}/);
  assert.match(prime, /export const DRIVE_LINK = \{ mode: 'drive', ttl_seconds: 900 \} as const;/);
  // The link asked for as the page loads (live-prime.ts) is the same drive link, held in memory only.
  assert.match(prime, /\/live-url`, \{ method: 'POST', body: DRIVE_LINK \}/);
  assert.doesNotMatch(prime, /localStorage|sessionStorage|console\.|mode: 'control'/);
  assert.match(parts, /mint: \(\) => mintDrive\(api, browser\.id, \{ screen: !!opts\.screen && !!browser\.headful \}\)/);
  // A headful browser's full-size view also mints a view link, for its display stream's pixels only (a drive
  // link has none: apps/api live.ts screenFor); its CDP URL is never used.
  assert.match(parts, /\/live-url`, \{ mode: 'view', ttl_seconds: 900 \}, \{ quiet: true \}\)\)\.screen_url \?\? null/);
  assert.match(parts, /if \(e\?\.status === 400\) throw new Error\(`\$\{DRIVE_REFUSED\}: \$\{errText\(e\)\}`\)/);
  for (const src of [tab, view, parts]) {
    assert.doesNotMatch(src, /mode: 'control'/);
    assert.doesNotMatch(src, /ownerMint|\/cdp-url`, \{ ttl_seconds/);
  }
  // The page connects only to what linkFromFragment accepted, and never stores or logs the link.
  assert.match(page, /linkFromFragment\(window\.location\.hash/);
  assert.doesNotMatch(page, /localStorage|sessionStorage|console\./);
});
