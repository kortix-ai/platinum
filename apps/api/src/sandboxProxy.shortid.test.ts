// A preview host whose id is not ULID-shaped is a miss before the database.
// Preview hosts take no credential and skip the pre-auth gate, so every other
// shape used to be a three-table lookup with a 1 s miss cache.
import { test, expect, mock } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx-shortid.example';
let queries = 0;
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: () => { queries++; return Promise.resolve([]); },
  db: { execute: () => Promise.resolve([]) },
}));
const { proxySandboxRequest, isSandboxShortId } = await import('./sandboxProxy');

const at = (id: string) => {
  const host = `8080-${id}.eu-west.sbx-shortid.example`;
  return proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } }));
};

test('the shape: 26 Crockford base32 characters, any case', () => {
  expect(isSandboxShortId('01m7e9bapcn8h04n2415p7fcqa')).toBe(true);
  expect(isSandboxShortId('01M7E9BAPCN8H04N2415P7FCQA')).toBe(true);
  for (const bad of ['', 'abc', '01m7e9bapcn8h04n2415p7fcq', '01m7e9bapcn8h04n2415p7fcqaa', '01m7e9bapcn8h04n2415p7fcqu', 'ilou1234567890123456789012']) {
    expect(isSandboxShortId(bad)).toBe(false);
  }
});

test('junk ids answer without a query; a ULID-shaped one is looked up', async () => {
  for (const bad of ['abc', 'u'.repeat(26), '0123456789'.repeat(4)]) await at(bad);
  expect(queries).toBe(0);
  await at('01m7e9bapcn8h04n2415p7fcqa');
  expect(queries).toBe(1);
});
