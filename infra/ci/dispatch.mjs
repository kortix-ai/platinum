import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

// A promotion waits for THIS run ID and THIS SHA, rather than a branch status
// which another deployment could overwrite. The token is environment-only.
export async function dispatch({ url, token, workflow, ref, sha, inputs = {}, wait = false, timeoutMs = 90 * 60_000, pollMs = 2000, bindRetryMs = 60_000, bindRetryEveryMs = 3000 }) {
  if (!url || !token) throw new Error('PLATINUM_CI_URL and PLATINUM_CI_TOKEN are required');
  const base = url.replace(/\/+$/, '');
  const request = async (path, body) => {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      const err = new Error(`Platinum CI ${path}: HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    return response.json();
  };
  // A promotion pushes the branch and dispatches its deploy seconds later. The
  // controller answers 409 "branch no longer names the requested SHA" until its
  // read of the branch head catches up with that push — prod 2026-09-30 11:39,
  // promote-staging failed 1.6 s after its own fast-forward. Retry 409 for a
  // bounded time; a branch that really moved still fails once the window ends.
  const bindDeadline = Date.now() + bindRetryMs;
  let queued;
  for (;;) {
    try { queued = await request('/dispatch', { workflow, ref, sha, inputs }); break; }
    catch (e) {
      if (e?.status !== 409 || Date.now() >= bindDeadline) throw e;
      await sleep(bindRetryEveryMs);
    }
  }
  if (!/^[a-f0-9]{32}$/.test(queued.id) || !/^[a-f0-9]{40}$/.test(queued.sha) || (sha && queued.sha !== sha)) throw new Error('Dispatch did not bind the requested SHA');
  const runUrl = `${base}/runs/${queued.id}`;
  if (!wait) return { ...queued, url: runUrl };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await request(`/runs/${queued.id}`);
    if (run.id !== queued.id || run.sha !== queued.sha || run.ref !== `refs/heads/${ref}`) throw new Error('Run identity changed');
    if (run.status === 'completed') {
      if (run.conclusion !== 'success') throw new Error(`Platinum deployment ${queued.id} concluded ${run.conclusion}; ${ref} is not verified`);
      return { ...run, url: runUrl };
    }
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  throw new Error(`Platinum deployment ${queued.id} timed out; ${ref} is not verified`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    workflow: { type: 'string' }, ref: { type: 'string' }, sha: { type: 'string' }, wait: { type: 'boolean' }, input: { type: 'string', multiple: true },
  } });
  if (!values.workflow || !values.ref) throw new Error('--workflow and --ref are required');
  const inputs = Object.fromEntries((values.input ?? []).map(pair => {
    const at = pair.indexOf('='); if (at < 1) throw new Error('--input expects name=value');
    return [pair.slice(0, at), pair.slice(at + 1)];
  }));
  const result = await dispatch({ url: process.env.PLATINUM_CI_URL, token: process.env.PLATINUM_CI_TOKEN, workflow: values.workflow, ref: values.ref, sha: values.sha, inputs, wait: values.wait });
  console.log(JSON.stringify(result));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Platinum deployment\n- SHA: \`${result.sha}\`\n- Run: ${result.url}\n`);
}
