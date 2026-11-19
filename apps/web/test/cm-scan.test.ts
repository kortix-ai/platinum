// The scan ping (lib/cm-scan.ts): one Slack line when a person opens their card's /cm/<id>, never for bots or prefetches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { device, isHuman, isRealOpen, localPingAllowed, recordAndPing, scanMessage, sendScan, sendScanPing } from '../lib/cm-scan';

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

test('the Slack line follows the record: a capped or refused scan posts nothing', async () => {
  // Before: every open and every click beacon posted to Slack, so a reload loop flooded the channel.
  const hook = 'https://hooks.slack.com/services/T/B/x';
  const run = async (api: () => Response | Promise<Response>, source: 'api' | 'printed', id: string, now = 0) => {
    const slack: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      if (url === hook) { slack.push(String(init.body)); return new Response('ok'); }
      return api();
    }) as unknown as typeof fetch;
    const pinged = await recordAndPing(id, { device: 'iPhone', city: null, country: null }, 'line', source, 'https://api', { fetch: f, webhook: hook, now });
    return { pinged, slack: slack.length };
  };
  const json = (b: unknown, status = 202) => () => new Response(JSON.stringify(b), { status });
  assert.deepEqual(await run(json({ recorded: true }), 'api', 'a1'), { pinged: true, slack: 1 });
  assert.deepEqual(await run(json({ recorded: false, reason: 'capped' }), 'api', 'a2'), { pinged: false, slack: 0 });
  assert.deepEqual(await run(json({ error: 'not found' }, 404), 'api', 'a3'), { pinged: false, slack: 0 });
  assert.deepEqual(await run(json({ error: 'too many requests' }, 429), 'api', 'a4'), { pinged: false, slack: 0 });
  // No answer from the API, or a printed card it has no row for: 5 a minute per card, then nothing.
  const down = () => { throw new Error('down'); };
  const got: boolean[] = [];
  for (let i = 0; i < 7; i++) got.push((await run(down, 'api', 'b1', 60_000)).pinged);
  assert.deepEqual(got, [true, true, true, true, true, false, false]);
  assert.equal((await run(down, 'api', 'b1', 120_000)).pinged, true);   // next minute
  const printed: boolean[] = [];
  for (let i = 0; i < 6; i++) printed.push((await run(json({}), 'printed', 'p1', 60_000)).pinged);
  assert.deepEqual(printed, [true, true, true, true, true, false]);
  assert.equal(await sendScan('x', { device: 'iPhone', city: null, country: null }, 'https://api', (async () => new Response('', { status: 503 })) as unknown as typeof fetch), 'error');
  for (let i = 0; i < 6; i++) localPingAllowed('c1', 0);
  assert.equal(localPingAllowed('c1', 0), false);
});

test('the page pings after the response, only for a real open', () => {
  assert.match(page, /if \(isRealOpen\(h\)\) \{/);
  assert.match(page, /after\(async \(\) => \{/);
  assert.match(page, /href=\{`\/dashboard\?ref=cm_\$\{id\}`\}/);
});

test('our own release and GEO checks are never a card open', () => {
  // A release check fetched /cm/r7yad9 with this agent and it logged as a Ploy open from Amsterdam (2026-11-17).
  for (const ua of ['Mozilla/5.0 (pt-release-check)', 'Mozilla/5.0 (pt-geo-check)', 'Mozilla/5.0 (pt-web-qa-check) AppleWebKit']) {
    assert.equal(isHuman(ua), false, ua);
  }
  // A real browser still counts.
  assert.ok(isHuman('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'));
});
