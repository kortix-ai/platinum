// Test analytics: the job lifecycle's half (a completed job's token expires
// and its early uploads are linked to it) and the routes' half (summary,
// detail, quarantine, settings), with the org's threshold applied.

import { sql } from '../../db/client';
import { linkJob } from './ingest';
import { caseDetail, quarantine, setQuarantine, summary } from './queries';
import { setTestSettings, testSettings, collectionOff, testsConfig, type TestSettings } from './settings';
import { expireTokensFor, mintUploadToken, type UploadGrant } from './token';

/** The job a runner ran completed: its upload token lives only a grace more, and uploads made before the job was on record name it. */
export async function jobCompleted(orgId: string, runnerName: string, jobId: number): Promise<void> {
  try {
    await expireTokensFor(orgId, runnerName);
    await linkJob(orgId, runnerName, jobId);
  } catch (e) {
    console.warn(`[runners] tests: completing job ${jobId} (${runnerName}) failed: ${String(e).slice(0, 200)}`);
  }
}

/**
 * What a new runner VM is told about test analytics (run-job.sh writes it to
 * /opt/platinum/agent.env): the upload URL and a token minted for this VM, or
 * null when its org has collection off or this deployment hands out no tokens
 * (collectionOff). Never throws: a VM without a token runs its job the same.
 */
export async function agentEnvFor(g: UploadGrant): Promise<Record<string, string> | null> {
  try {
    if (collectionOff() || !(await testSettings(g.orgId)).collect) return null;
    return { PT_TESTS_URL: testsConfig().url, PT_TESTS_TOKEN: await mintUploadToken(g) };
  } catch (e) {
    console.warn(`[runners] tests: no upload token for ${g.runnerName}: ${String(e).slice(0, 200)}`);
    return null;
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
  // Whether any test was ever recorded for the org: the dashboard shows its Tests tab only then.
  const [r] = await sql<Array<{ any: boolean }>>`SELECT EXISTS (SELECT 1 FROM runner_test_cases WHERE org_id = ${orgId}) AS any`;
  return {
    ...(await testSettings(orgId)), upload_url: off ? null : testsConfig().url, collection_off_reason: off,
    retention_days: testsConfig().retentionDays, has_results: !!r?.any,
  };
}

export async function updateTestsSettings(orgId: string, set: Partial<TestSettings>) {
  await setTestSettings(orgId, set);
  return testsSettingsView(orgId);
}
