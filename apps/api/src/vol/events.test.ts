// waitUntil rides out a check that lost its pooled connection: the wait goes
// on to the next backstop instead of failing the request that started it.
import { expect, test } from 'bun:test';
import { waitUntil } from './events';

const dropped = () => Object.assign(new Error('write CONNECTION_ENDED 10.0.0.1:6432'), { code: 'CONNECTION_ENDED' });

test('a dropped connection on one check is retried, and the wait still returns the value', async () => {
  let calls = 0;
  const v = await waitUntil('test-key', 2_000, async () => {
    calls++;
    if (calls === 1) throw dropped();
    return calls >= 3 ? 'ready' : null;
  }, 10);
  expect(v).toBe('ready');
  expect(calls).toBe(3);
});

test('any other error still ends the wait', async () => {
  await expect(waitUntil('test-key-2', 2_000, async () => { throw new Error('syntax error at or near'); }, 10)).rejects.toThrow('syntax error');
});

test('a connection that stays dropped past the deadline surfaces the error', async () => {
  await expect(waitUntil('test-key-3', 50, async () => { throw dropped(); }, 10)).rejects.toThrow('CONNECTION_ENDED');
});
