// Test analytics: the job lifecycle's half (a completed job's token expires
// and its early uploads are linked to it) and the routes' half (summary,
// detail, quarantine, settings), with the org's threshold applied.

import { linkJob } from './ingest';
import { caseDetail, quarantine, setQuarantine, summary } from './queries';
import { setTestSettings, testSettings, collectionOff, testsConfig, type TestSettings } from './settings';
import { expireTokensFor } from './token';

/** The job a runner ran completed: its upload token lives only a grace more, and uploads made before the job was on record name it. */
export async function jobCompleted(orgId: string, runnerName: string, jobId: number): Promise<void> {
  try {
    await expireTokensFor(orgId, runnerName);
    await linkJob(orgId, runnerName, jobId);
  } catch (e) {
    console.warn(`[runners] tests: completing job ${jobId} (${runnerName}) failed: ${String(e).slice(0, 200)}`);
  }
}

const threshold = async (orgId: string) => (await testSettings(orgId)).flaky_threshold;

export const testsSummary = async (orgId: string, repo: string | null, days: number) =>
  summary(orgId, { repo, days, threshold: await threshold(orgId) });

export const testCase = async (orgId: string, id: number) => caseDetail(orgId, id, await threshold(orgId));

export const testsQuarantine = async (orgId: string, repo: string | null) =>
  quarantine(orgId, { repo, threshold: await threshold(orgId) });

export const quarantineCase = (orgId: string, id: number, on: boolean, userId: string | null) => setQuarantine(orgId, id, on, userId);

/** The org's settings, and whether this deployment hands runner VMs upload tokens at all (and why not). */
export async function testsSettingsView(orgId: string) {
  const off = collectionOff();
  return { ...(await testSettings(orgId)), upload_url: off ? null : testsConfig().url, collection_off_reason: off, retention_days: testsConfig().retentionDays };
}

export async function updateTestsSettings(orgId: string, set: Partial<TestSettings>) {
  await setTestSettings(orgId, set);
  return testsSettingsView(orgId);
}
