import { expect, test } from 'bun:test';
import { mountsAreReadsOnly, settleInOrder } from './mounts';

test('specs prepared at once report the first failure in spec order, as one at a time would', async () => {
  const late = new Promise<number>((_, reject) => setTimeout(() => reject(new Error('first spec')), 20));
  const early = Promise.reject(new Error('second spec'));
  await expect(settleInOrder([late, early])).rejects.toThrow('first spec');
  expect(await settleInOrder([Promise.resolve(1), Promise.resolve(2)])).toEqual([1, 2]);
});

test('only specs without a subdir are prepared at once', () => {
  const spec = (subdir: string) => ({ mountPath: '/data', volume: 'v', readOnly: false, subdir });
  expect(mountsAreReadsOnly([spec(''), spec('')])).toBe(true);
  expect(mountsAreReadsOnly([spec(''), spec('/users/42')])).toBe(false);
});
