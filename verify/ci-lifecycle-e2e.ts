// Development-only failure injection. No workflow/deploy credentials enter a VM.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Platinum } from '../packages/sdk-ts/src/index.ts';
import { SandboxJournal } from '../infra/ci/lifecycle.ts';
import { runUnit } from '../infra/ci/run.ts';
import { TEMPLATE_NAME } from '../infra/ci/template.ts';

const api = process.env.PT_API_URL;
assert.equal(api, 'https://api-dev.platinum.dev');
const token = process.env.PT_QA_API_KEY;
assert.ok(token, 'PT_QA_API_KEY required');
const pt = new Platinum({ apiUrl: api, token });
const me = await pt.request<{ orgId: string }>('GET', '/v1/auth/me');
assert.equal(me.orgId, 'org_01KZ79QD8FP5969YB2KG8K9EMT');
const dir = mkdtempSync(join(tmpdir(), 'qa-ci-lifecycle-'));
const results: Array<{ context: string; sandboxId: string; ok: boolean }> = [];
const spec = { template: TEMPLATE_NAME, cpu: 2, ram_mb: 4096, disk_gb: 10,
  metadata: { ci: 'platinum-ci', qa: 'lifecycle' }, auto_stop_minutes: 15, auto_archive_days: 0, auto_delete_days: 0,
  backup_interval_min: 0 };
const journal = new SandboxJournal(dir);
try {
  // Drop the successful create RESPONSE, not the request. The VM really exists.
  let dropped = false;
  const lossy = new Platinum({ apiUrl: api, token, fetch: (async (url, init) => {
    const response = await fetch(url, init);
    if (!dropped && init?.method === 'POST' && new URL(String(url)).pathname === '/v1/sandboxes' && response.ok) {
      dropped = true;
      const row = await response.json() as { id: string };
      results.push({ context: 'lost-create-response', sandboxId: row.id, ok: false });
      throw new Error('injected response loss after commit');
    }
    return response;
  }) as typeof fetch });
  const lease = journal.begin(lossy, spec);
  await assert.rejects(journal.acquire(lossy, lease));
  assert.ok(dropped);
  await journal.release(pt, lease);
  await assert.rejects(pt.sandboxes.get(results.at(-1)!.sandboxId), (e: any) => e.status === 404);
  results.at(-1)!.ok = true;

  // Kill an actual allocator process after its durable ID write. A new process
  // instance of the journal must reclaim it without allocating a replacement.
  const childCode = `import {Platinum} from ${JSON.stringify(new URL('../packages/sdk-ts/src/index.ts', import.meta.url).pathname)};
import {SandboxJournal} from ${JSON.stringify(new URL('../infra/ci/lifecycle.ts', import.meta.url).pathname)};
const pt=new Platinum();const j=new SandboxJournal(process.env.QA_CI_JOURNAL);
const lease=j.begin(pt,${JSON.stringify(spec)});const sbx=await j.acquire(pt,lease);
console.log(sbx.id);await Bun.sleep(3600000);`;
  const child = Bun.spawn(['bun', '-e', childCode], {
    env: { ...process.env, PT_API_URL: api, PT_TOKEN: token, QA_CI_JOURNAL: dir }, stdout: 'pipe', stderr: 'pipe',
  });
  let id = '';
  try {
    const reader = child.stdout.getReader();
    const chunk = await reader.read();
    id = new TextDecoder().decode(chunk.value).trim();
    assert.match(id, /^sbx_[A-Z0-9]+$/);
    results.push({ context: 'allocator-SIGKILL-restart', sandboxId: id, ok: false });
  } finally { child.kill('SIGKILL'); await child.exited; }
  assert.equal(await new SandboxJournal(dir).recover(pt), 1);
  await assert.rejects(pt.sandboxes.get(id), (e: any) => e.status === 404);
  results.at(-1)!.ok = true;

  // Abort exactly as create returns, proving runUnit owns the new ID before it
  // notices cancellation. Clone/setup must never start.
  const abort = new AbortController();
  const cancelling = new Platinum({ apiUrl: api, token, fetch: (async (url, init) => {
    const response = await fetch(url, init);
    if (init?.method === 'POST' && new URL(String(url)).pathname === '/v1/sandboxes' && response.ok) abort.abort();
    return response;
  }) as typeof fetch });
  const out = await runUnit(cancelling, {
    repo: 'kortix-ai/platinum', sha: 'lifecycle-canary', ref: 'refs/heads/main', event: 'pull_request', payload: {},
    unit: { workflow: '.github/workflows/tests.yml', job: 'test-guards', services: [], timeoutMinutes: 1 },
    cloneToken: '', secrets: {}, vars: {}, journal, signal: abort.signal, size: { cpu: 2, ramMb: 4096, diskGb: 10 },
  });
  assert.equal(out.cancelled, true); assert.equal(out.ok, false); assert.equal(out.cleanupError, undefined);
  assert.ok(out.sandboxId);
  results.push({ context: 'cancel-during-create', sandboxId: out.sandboxId, ok: true });
  await assert.rejects(pt.sandboxes.get(out.sandboxId), (e: any) => e.status === 404);
} finally {
  // Includes failed assertions, unknown create outcomes, and allocator crashes.
  await new SandboxJournal(dir).recover(pt);
  assert.equal(journal.pending().length, 0);
  rmSync(dir, { recursive: true });
  const receipt = { api, sha: 'lifecycle-canary', completedAt: new Date().toISOString(), results };
  if (process.env.PT_E2E_RECEIPT) await Bun.write(process.env.PT_E2E_RECEIPT, JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify(receipt));
}
