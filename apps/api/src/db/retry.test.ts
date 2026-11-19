import { expect, test } from 'bun:test';
import { retryIdempotentWrite } from './retry';
import { connectionAgeFields } from '../dbErrors';

const drop = () => Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });

test('an idempotent write is re-run after a dropped connection, up to the attempt cap', async () => {
  let n = 0;
  const out = await retryIdempotentWrite(async () => { if (++n < 3) throw drop(); return 'ok'; }, { backoffMs: [1] });
  expect(out).toBe('ok');
  expect(n).toBe(3);

  n = 0;
  await expect(retryIdempotentWrite(async () => { n++; throw drop(); }, { backoffMs: [1] })).rejects.toThrow();
  expect(n).toBe(3);
});

test('an error that is not a connection drop is not retried', async () => {
  let n = 0;
  const dup = Object.assign(new Error('violates check'), { code: '23514' });
  await expect(retryIdempotentWrite(async () => { n++; throw dup; }, { backoffMs: [1] })).rejects.toBe(dup);
  expect(n).toBe(1);
});

test('connectionAgeFields reads the driver stamp, also through a cause', () => {
  expect(connectionAgeFields(new Error('x'))).toBe('');
  const e = Object.assign(new Error('x'), { connAgeMs: 1234, connIdleMs: 56 });
  expect(connectionAgeFields(e)).toBe(' age_s=1.2 idle_s=0.1');
  expect(connectionAgeFields(new Error('wrap', { cause: e }))).toBe(' age_s=1.2 idle_s=0.1');
});
