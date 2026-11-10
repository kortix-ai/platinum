import { test, expect } from 'bun:test';
import { PUBLISHED_DEV_ADMIN_TOKEN, resolveAdminToken, resolveAppsRootSecret, resolvePreviewSecret } from './bootSecrets';
import { PUBLISHED_DEV_PREVIEW_SECRET } from '../../edge/src/previewToken';

const REAL = 'a'.repeat(64);

test('ADMIN_TOKEN: a real value is used anywhere', () => {
  expect(resolveAdminToken({ ADMIN_TOKEN: REAL })).toBe(REAL);
  expect(resolveAdminToken({ ADMIN_TOKEN: REAL, PT_PRODUCTION: '1' })).toBe(REAL);
});

test('ADMIN_TOKEN: unset or a placeholder refuses to start outside local dev/test', () => {
  for (const v of [undefined, '', '  ', PUBLISHED_DEV_ADMIN_TOKEN, '<shared token for /internal admin routes>']) {
    expect(() => resolveAdminToken({ ADMIN_TOKEN: v })).toThrow(/refusing to start/);
    expect(() => resolveAdminToken({ ADMIN_TOKEN: v, NODE_ENV: 'production' })).toThrow(/refusing to start/);
    expect(() => resolveAdminToken({ ADMIN_TOKEN: v, NODE_ENV: 'development', PT_PRODUCTION: '1' })).toThrow(/refusing to start/);
  }
});

test('ADMIN_TOKEN: local dev and tests get the published default', () => {
  expect(resolveAdminToken({ NODE_ENV: 'test' })).toBe(PUBLISHED_DEV_ADMIN_TOKEN);
  expect(resolveAdminToken({ NODE_ENV: 'development' })).toBe(PUBLISHED_DEV_ADMIN_TOKEN);
});

test('preview secret fails closed: null outside local dev/test, throws under PT_PRODUCTION', () => {
  expect(resolvePreviewSecret({ EDGE_HMAC_SECRET: REAL }).secret).toBe(REAL);
  expect(resolvePreviewSecret({}).secret).toBeNull();
  expect(resolvePreviewSecret({ EDGE_HMAC_SECRET: PUBLISHED_DEV_PREVIEW_SECRET }).secret).toBeNull();
  expect(resolvePreviewSecret({ NODE_ENV: 'test' }).secret).toBe(PUBLISHED_DEV_PREVIEW_SECRET);
  expect(() => resolvePreviewSecret({ PT_PRODUCTION: '1', NODE_ENV: 'development' })).toThrow(/refusing to start/);
});

test('apps root secret: EDGE_HINT_SECRET, else ADMIN_TOKEN, never a literal', () => {
  expect(resolveAppsRootSecret({ EDGE_HINT_SECRET: 'hint', ADMIN_TOKEN: REAL })).toBe('hint');
  expect(resolveAppsRootSecret({ ADMIN_TOKEN: REAL })).toBe(REAL);
  expect(() => resolveAppsRootSecret({})).toThrow(/refusing to start/);
});
