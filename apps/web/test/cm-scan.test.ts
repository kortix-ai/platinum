// The scan ping (lib/cm-scan.ts): one Slack line when a person opens their card's /cm/<id>, never for bots or prefetches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { device, isHuman, isRealOpen, scanMessage, sendScanPing } from '../lib/cm-scan';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const PIXEL = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const page = readFileSync(resolve(import.meta.dirname, '../app/cm/[id]/page.tsx'), 'utf8');
const hdrs = (o: Record<string, string>) => ({ get: (k: string) => o[k.toLowerCase()] ?? null });

test('people ping, link previews and tools do not', () => {
  assert.ok(isHuman(IPHONE));
  assert.ok(isHuman(PIXEL));
  for (const bot of ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'Twitterbot/1.0', 'facebookexternalhit/1.1',
    'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)', 'WhatsApp/2.23.20.0 A',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'curl/8.5.0', 'python-requests/2.32',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0 Safari/537.36', '', 'x']) {
    assert.equal(isHuman(bot), false, bot);
  }
});

test('a prefetch is not an open', () => {
  assert.ok(isRealOpen(hdrs({ 'user-agent': IPHONE })));
  assert.equal(isRealOpen(hdrs({ 'user-agent': IPHONE, 'sec-purpose': 'prefetch;prerender' })), false);
  assert.equal(isRealOpen(hdrs({ 'user-agent': IPHONE, 'next-router-prefetch': '1' })), false);
});

test('the line names the card, the time, the device and the coarse place, never an IP', () => {
  const at = new Date('2026-12-02T14:02:33Z');
  assert.equal(scanMessage('n8n', IPHONE, 'Berlin', 'DE', at), 'n8n card scanned · 14:02 UTC · iPhone · Berlin, DE');
  assert.equal(scanMessage('Dust', PIXEL, 'Paris%2010e', 'FR', at), 'Dust card scanned · 14:02 UTC · Android phone · Paris 10e, FR');
  assert.equal(scanMessage('Tembo', IPHONE, null, null, at), 'Tembo card scanned · 14:02 UTC · iPhone');
  assert.equal(device('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'Mac');
  assert.doesNotMatch(page, /x-forwarded-for|x-real-ip|ip-address/i, 'the page never reads the IP');
});

test('the ping posts Slack JSON, is off without a webhook, and never throws', async () => {
  const calls: { url: string; body: string }[] = [];
  const ok = (async (url: string, init: RequestInit) => { calls.push({ url, body: String(init.body) }); return new Response('ok'); }) as typeof fetch;
  assert.equal(await sendScanPing('n8n card scanned', 'https://hooks.slack.com/services/T/B/x', ok), true);
  assert.deepEqual(JSON.parse(calls[0].body), { text: 'n8n card scanned' });
  assert.equal(await sendScanPing('x', undefined, ok), false);
  assert.equal(await sendScanPing('x', 'http://plain.example', ok), false);
  const boom = (async () => { throw new Error('down'); }) as typeof fetch;
  assert.equal(await sendScanPing('x', 'https://hooks.slack.com/services/T/B/x', boom), false);
  assert.equal(calls.length, 1);
});

test('the page pings after the response, only for a real open', () => {
  assert.match(page, /if \(isRealOpen\(h\)\) \{/);
  assert.match(page, /after\(async \(\) => \{/);
  assert.match(page, /href=\{`\/dashboard\?ref=cm_\$\{id\}`\}/);
});
