// Secret registry keys are write-only through every operator read path: the
// admin listing, the PUT response and the audit row carry `set`, never the
// value or the default. Run: `bun test src/config.secretRedaction.test.ts`
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REGISTRY, effectiveConfig, isSecretKey, redactConfigValue } from './config';

const SECRET_KEYS = [
  'github.app_private_key', 'github.app_client_secret', 'github.webhook_secret',
  'runners.github_app_private_key', 'runners.github_app_client_secret', 'runners.github_app_webhook_secret', 'runners.abuse_notify_url',
  'inference.prototype_key',
];

describe('secret config redaction', () => {
  test('the credential keys are marked secret in the registry', () => {
    for (const k of SECRET_KEYS) expect(REGISTRY[k]?.secret).toBe(true);
    expect(Object.entries(REGISTRY).filter(([, d]) => d.secret).map(([k]) => k).sort()).toEqual([...SECRET_KEYS].sort());
  });

  test('no other string key reads like a credential', () => {
    for (const [k, d] of Object.entries(REGISTRY)) {
      if (d.type !== 'string' || d.secret) continue;
      expect(/secret|private_key|password|token/i.test(k)).toBe(false);
    }
  });

  test('effectiveConfig never carries the value or default of a secret', () => {
    const saved = SECRET_KEYS.map((k) => [k, REGISTRY[k].default] as const);
    try {
      for (const k of SECRET_KEYS) (REGISTRY[k] as { default: unknown }).default = `PLAINTEXT-${k}`;
      const rows = effectiveConfig();
      expect(JSON.stringify(rows)).not.toContain('PLAINTEXT-');
      for (const k of SECRET_KEYS) {
        const row = rows.find((r) => r.key === k) as any;
        expect(row.secret).toBe(true);
        expect(row.value).toBeNull();
        expect(row.default).toBeNull();
        expect(row.set).toBe(true);
        expect(row.default_set).toBe(true);
      }
    } finally {
      for (const [k, v] of saved) (REGISTRY[k] as { default: unknown }).default = v;
    }
  });

  test('an unset secret reports set:false; non-secret rows are unchanged', () => {
    const saved = REGISTRY['github.webhook_secret'].default;
    try {
      (REGISTRY['github.webhook_secret'] as { default: unknown }).default = '';
      const rows = effectiveConfig() as any[];
      expect(rows.find((r) => r.key === 'github.webhook_secret').set).toBe(false);
      const plain = rows.find((r) => r.key === 'github.app_id');
      expect(plain.value).toBe(REGISTRY['github.app_id'].default);
      expect('set' in plain).toBe(false);
    } finally {
      (REGISTRY['github.webhook_secret'] as { default: unknown }).default = saved;
    }
  });

  test('redactConfigValue hides secrets only', () => {
    expect(isSecretKey('github.app_private_key')).toBe(true);
    expect(isSecretKey('github.app_id')).toBe(false);
    expect(redactConfigValue('github.app_private_key', 'PEM')).toEqual({ value: null, set: true });
    expect(redactConfigValue('github.app_private_key', '')).toEqual({ value: null, set: false });
    expect(redactConfigValue('github.app_id', '123')).toEqual({ value: '123' });
  });

  test('the PUT route echoes and audits a secret only as set/not set', () => {
    const src = readFileSync(join(import.meta.dir, 'api/admin.ts'), 'utf8');
    const put = src.slice(src.indexOf(".put('/config/:key'"), src.indexOf(".patch('/org-overrides/:orgId'"));
    expect(put).toContain('redactConfigValue(key, old)');
    expect(put).toContain('redactConfigValue(key, value)');
    expect(put).not.toMatch(/old,\s*new:\s*value/);
    expect(put).not.toMatch(/ok: true, key, old, value/);
  });
});
