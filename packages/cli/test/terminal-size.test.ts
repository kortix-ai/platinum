// pt sandbox ssh and pt shell open the shell in the size of the window they run in.
import { afterEach, expect, test } from 'bun:test';
import { windowSize } from '../src/commands/sandbox';

const before = (['isTTY', 'rows', 'columns'] as const).map((k) => [k, Object.getOwnPropertyDescriptor(process.stdout, k)] as const);
afterEach(() => { for (const [k, d] of before) { if (d) Object.defineProperty(process.stdout, k, d); else delete (process.stdout as any)[k]; } });
const asked = (isTTY: boolean, rows?: number, columns?: number) => {
  for (const [k, value] of Object.entries({ isTTY, rows, columns })) Object.defineProperty(process.stdout, k, { value, configurable: true });
  return windowSize();
};

test('the size of the window is asked for, and none without a window', () => {
  expect([asked(true, 50, 180), asked(true, 50, 4000), asked(true, 0, 0), asked(false, 50, 180)]).toEqual(['?rows=50&cols=180', '?rows=50&cols=1000', '', '']);
});
