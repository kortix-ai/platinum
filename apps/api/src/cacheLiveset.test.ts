import { expect, test } from 'bun:test';
import { decodeLivesetHeader, encodeLiveset } from './cacheLiveset';

// The cache node decodes these exact bytes (regionalcache reshard_live_test.go).
test('liveset wire format is the one the cache node reads', () => {
  const body = encodeLiveset(new BigUint64Array([0x0123456789abcdefn, 0xfedcba9876543210n]), 1_800_000_000);
  expect(Buffer.from(body).toString('hex')).toBe('50544c495645303100d2496b000000000200000000000000efcdab89674523011032547698badcfe');
  expect(decodeLivesetHeader(body)).toEqual({ builtAtSec: 1_800_000_000, count: 2 });
});
