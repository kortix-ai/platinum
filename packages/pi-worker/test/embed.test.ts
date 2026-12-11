import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { OUT, render } from '../scripts/embed.ts';

test('the control plane embeds the current worker (run `bun run embed` after a change)', async () => {
  expect(readFileSync(OUT, 'utf8')).toBe(await render());
});
