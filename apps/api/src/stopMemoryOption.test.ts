import { expect, test } from 'bun:test';
import { stopMemoryOption } from './stopMemoryOption';

const req = (body: unknown, query: Record<string, string> = {}) => ({
  req: {
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return body;
    },
    query: (name: string) => query[name],
  },
});

test('a stop with no memory option keeps memory, as before', async () => {
  expect(await stopMemoryOption(req(undefined))).toBe('keep');
  expect(await stopMemoryOption(req({}))).toBe('keep');
  expect(await stopMemoryOption(req({ memory: 'keep' }))).toBe('keep');
});

test('"discard" from the body or the query asks for a stop without memory', async () => {
  expect(await stopMemoryOption(req({ memory: 'discard' }))).toBe('discard');
  expect(await stopMemoryOption(req(undefined, { memory: 'discard' }))).toBe('discard');
});

test('the body wins over the query, and an unknown value is refused, never read as keep', async () => {
  expect(await stopMemoryOption(req({ memory: 'keep' }, { memory: 'discard' }))).toBe('keep');
  expect(await stopMemoryOption(req({ memory: 'drop' }))).toBeNull();
  expect(await stopMemoryOption(req({ memory: true }))).toBeNull();
  expect(await stopMemoryOption(req(undefined, { memory: 'none' }))).toBeNull();
});
