// An org's test analytics settings (runner_test_settings) and the
// deployment's knobs (runners.tests_*).

import { sql } from '../../db/client';
import { cfgNumber, cfgString, K } from '../../config';
import { configuredPublicApiUrl } from '../../publicUrl';

export type TestSettings = { collect: boolean; flaky_threshold: number };
export const DEFAULTS: TestSettings = { collect: true, flaky_threshold: 2 };

export async function testSettings(orgId: string): Promise<TestSettings> {
  const [r] = await sql<Array<{ collect: boolean; flaky_threshold: number }>>`
    SELECT collect, flaky_threshold FROM runner_test_settings WHERE org_id = ${orgId}`;
  return r ? { collect: r.collect, flaky_threshold: Number(r.flaky_threshold) } : { ...DEFAULTS };
}

export async function setTestSettings(orgId: string, set: Partial<TestSettings>): Promise<TestSettings> {
  const cur = await testSettings(orgId);
  const next = { ...cur, ...Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined)) } as TestSettings;
  await sql`INSERT INTO runner_test_settings (org_id, collect, flaky_threshold, updated_at)
            VALUES (${orgId}, ${next.collect}, ${next.flaky_threshold}, now())
            ON CONFLICT (org_id) DO UPDATE SET collect = EXCLUDED.collect, flaky_threshold = EXCLUDED.flaky_threshold, updated_at = now()`;
  return next;
}

/** The deployment's limits: retention, the largest report, and the URL runner VMs upload to. */
export const testsConfig = () => ({
  retentionDays: Math.max(1, cfgNumber(K.RUNNERS_TESTS_RETENTION_DAYS) || 90),
  maxUploadBytes: Math.max(1, cfgNumber(K.RUNNERS_TESTS_MAX_UPLOAD_MB) || 10) * 1024 * 1024,
  url: (cfgString(K.RUNNERS_TESTS_UPLOAD_URL) || configuredPublicApiUrl() || '').replace(/\/+$/, ''),
});

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/i;

/** Why runner VMs get no upload token on this deployment, or null when they do. */
export function collectionOff(): string | null {
  const { url } = testsConfig();
  if (!url) return 'no upload URL: set runners.tests_upload_url (or the public API origin)';
  let host = '';
  try { host = new URL(url).hostname; } catch { return `runners.tests_upload_url ${JSON.stringify(url)} is not a URL`; }
  if (LOOPBACK.test(host)) return `${url} is loopback, which a runner VM cannot reach (set runners.tests_upload_url)`;
  return null;
}
