#!/usr/bin/env bun
// A fixture operator temporarily sets ONLY the dedicated QA org's template cap
// to 256 MB, restores its previous value afterwards, and checks host_commands
// for exactly one attempt. Run after the candidate CP and hosts are deployed.
import { strict as assert } from 'node:assert';
const base = process.env.PT_API_URL;
const token = process.env.PT_QA_API_KEY;
assert.equal(base, 'https://api-dev.platinum.dev');
assert.ok(token);
assert.equal(process.env.PT_QA_EXPECTED_TEMPLATE_CAP_MB, '256', 'requires the scoped 256 MB fixture');
const name = process.env.PT_QA_RUN_NAME;
assert.match(name ?? '', /^qa-incident-cap-[a-f0-9]+$/);
async function api(path: string, method = 'GET', body?: unknown) {
  const r = await fetch(base + path, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000),
  });
  assert.ok(r.ok, `${method} ${path}: ${r.status}`);
  return r.json() as Promise<any>;
}
assert.equal((await api('/v1/auth/me')).orgId, 'org_01KZ79QD8FP5969YB2KG8K9EMT');
let id: string | undefined;
try {
  const build = await api('/v1/templates/from-spec', 'POST', {
    name, base_image: 'alpine:3.20', entrypoint: 'none', size_mb: 128,
    steps: [{ op: 'run', cmd: 'dd if=/dev/zero of=/cap-proof bs=1048576 count=256' }],
  });
  id = build.id;
  assert.ok(id);
  const deadline = Date.now() + 600_000;
  let result: any;
  while (Date.now() < deadline) {
    result = await api(`/v1/templates/${id}`);
    if (result.state !== 'building') break;
    await Bun.sleep(2000);
  }
  assert.equal(result.state, 'failed');
  assert.match(result.buildLogs ?? result.build_logs ?? '', /built image needs \d+ MB.*template size cap is 256 MB/);
  console.log(`PASS rootfs grow-to-fit refuses cap with actionable diagnosis; template=${id}`);
} finally {
  if (id) await api(`/v1/templates/${id}`, 'DELETE');
}
