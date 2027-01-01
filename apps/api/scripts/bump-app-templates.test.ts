// Which tag counts as a newer version. Run: bun test scripts/bump-app-templates.test.ts
import { expect, mock, test } from 'bun:test';

mock.module('../src/db/client', () => ({ db: {}, sql: {}, url: '' }));
const { newerTag } = await import('./bump-app-templates');

test('a newer version is written like the one there is, with higher numbers', () => {
  for (const [now, tags, want] of [
    ['3.5.1', ['3.5.0', '3.5.1', '3.10.0', '3.9.9', 'latest'], '3.10.0'],
    ['3.5.1', ['3.5.1', '3.4.9'], null],
    ['v2.51.10', ['v2.52.0', '2.60.0', 'v2.60.0-beta.1', 'v2.60.0.ubuntu.amd64', 'v2.9.0'], 'v2.52.0'],
    ['2026.12.26-34c191342', ['2026.12.28-0a1b2c3d4', '2026.12.27-ffffffff0', '2026.12.29', 'pr-2027.1.1-0a1b2c3d4'], '2026.12.28-0a1b2c3d4'],
    ['2026.12.26-34c191342', ['2026.12.26-aaaaaaaaa'], null],
    ['9.17.1', ['9.18.0-cloudrun', '9', '9.18', '10.0.0-rc.1'], null],
    ['1.2.3', ['1x2x4', '1.2.4\n'], null],
  ] as const) expect([now, newerTag(now, [...tags])]).toEqual([now, want]);
});
