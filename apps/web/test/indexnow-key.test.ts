// IndexNow (Bing, Yandex, Seznam, Naver; Bing's index is what ChatGPT search and Copilot read) accepts a URL
// submission only when https://<host>/<key>.txt holds exactly the key. platinum.dev had no key file, so new
// pages (compare pages, migration guides) were never pushed to Bing and waited to be crawled. The key is
// public by design: it proves site ownership, it grants nothing.
import { test, expect } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PUBLIC = join(import.meta.dir, '..', 'public');

test('exactly one IndexNow key file, named <key>.txt, holding exactly the key', () => {
  const keys = readdirSync(PUBLIC).filter((f) => /^[0-9a-f]{32}\.txt$/.test(f));
  expect(keys.length).toBe(1);
  const key = keys[0]!.replace(/\.txt$/, '');
  expect(readFileSync(join(PUBLIC, keys[0]!), 'utf8')).toBe(key);
});
