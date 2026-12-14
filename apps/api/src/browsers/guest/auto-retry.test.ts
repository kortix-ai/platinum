// Mode "auto": where the agent loads again after an egress change (captcha-agent.cjs retryUrl).
// A block page that stands in for another page names it; a reload of the block page itself stays
// blocked (walmart.com/blocked on Dev 2026-12-05). Only a page on the same host is taken.
import { expect, test } from 'bun:test';
const { retryUrl } = require('./captcha-agent.cjs') as { retryUrl: (u: string) => string | null };

test('the page a block page stands in for: PerimeterX base64 path, Google continue, a plain path', () => {
  expect(retryUrl('https://www.walmart.com/blocked?url=L3NlYXJjaD9xPXVzYitjK2NhYmxl&uuid=x&vid=&g=b')).toBe('https://www.walmart.com/search?q=usb+c+cable');
  expect(retryUrl('https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dshoes&q=EgQ')).toBe('https://www.google.com/search?q=shoes');
  expect(retryUrl('https://shop.example/blocked?url=%2Fp%2F1')).toBe('https://shop.example/p/1');
});

test('nothing else: another host, a value that is no path, a page that names none', () => {
  expect(retryUrl('https://www.google.com/sorry/index?continue=https://evil.example/x')).toBeNull();
  expect(retryUrl('https://example.com/?url=//evil.example/x')).toBeNull();
  expect(retryUrl('https://example.com/?url=aGVsbG8=')).toBeNull();
  expect(retryUrl('https://www.booking.com/searchresults.html?ss=London&chal_t=1')).toBeNull();
  expect(retryUrl('not a url')).toBeNull();
});
