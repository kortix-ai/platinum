#!/usr/bin/env bun
// Real host/S3 archive generations in the dedicated Development QA tenant.
import { strict as assert } from 'node:assert';

const base = process.env.PT_API_URL;
const key = process.env.PT_QA_API_KEY;
assert.equal(base, 'https://api-dev.platinum.dev', 'Development only');
assert.ok(key, 'PT_QA_API_KEY required');
const run = `qa-archive-generation-${Date.now()}`;
const owned: string[] = [];
let checks = 0;
const pass = (message: string) => console.log(`PASS ${++checks}: ${message}`);

async function request(path: string, method = 'GET', body?: unknown, statuses = [200, 201, 202]) {
  const response = await fetch(base + path, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120_000),
  });
  const data: any = await response.json();
  assert.ok(statuses.includes(response.status), `${method} ${path}: ${response.status} ${data?.code ?? ''} ${String(data?.error ?? '').replaceAll(key!, '[REDACTED]').slice(0, 400)}`);
  return { status: response.status, data };
}

async function state(id: string, wanted: string, timeoutMs = 600_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { data } = await request(`/v1/sandboxes/${id}`);
    if (data.state === wanted) return data;
    assert.ok(!['failed', 'failed-start', 'deleted'].includes(data.state), `${id}: ${data.state}`);
    await Bun.sleep(1000);
  }
  throw new Error(`${id} did not reach ${wanted}`);
}

async function exec(id: string, command: string) {
  const { data } = await request(`/v1/sandboxes/${id}/exec`, 'POST', { cmd: ['sh', '-c', command], timeoutMs: 30_000 });
  const result = data.result ?? data;
  assert.equal(result.exitCode ?? result.exit_code, 0, `guest command failed: ${id}`);
  return String(result.stdout ?? '').trim();
}

async function start(id: string) {
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    const { data } = await request(`/v1/sandboxes/${id}`);
    if (data.state === 'running') return;
    if (['stopped', 'archived'].includes(data.state)) {
      await request(`/v1/sandboxes/${id}/start`, 'POST', {}, [200, 202, 409]);
    }
    assert.ok(!['failed', 'failed-start', 'deleted'].includes(data.state), `${id}: ${data.state}`);
    await Bun.sleep(1000);
  }
  throw new Error(`${id}: start deadline`);
}

try {
  const { data: me } = await request('/v1/auth/me');
  assert.equal(me.orgId, 'org_01KZ79QD8FP5969YB2KG8K9EMT', 'QA tenant only');
  pass(`Development QA identity; run=${run}`);
  for (const suffix of ['archive', 'neighbour']) {
    const { data } = await request('/v1/sandboxes', 'POST', {
      template: 'pt-base', name: `${run}-${suffix}`, cpu: 1, ram_mb: 1024,
      disk_gb: 4, auto_stop_minutes: 30, wait: true,
    });
    assert.ok(data.id); owned.push(data.id);
    await state(data.id, 'running');
  }
  const [id, neighbour] = owned;
  await exec(neighbour, `printf '${run}-neighbour' > /root/qa-neighbour; sync`);
  pass(`two real guests ready; sandbox=${id} neighbour=${neighbour}`);

  for (let cycle = 1; cycle <= 3; cycle++) {
    const marker = `${run}-epoch-${cycle}`;
    // Different bytes each stop: an old archive can never satisfy this checksum.
    await exec(id, `printf '${marker}' > /root/qa-epoch; dd if=/dev/urandom of=/root/qa-bytes bs=1048576 count=64 2>/dev/null; sync`);
    const checksum = await exec(id, 'sha256sum /root/qa-bytes');
    await request(`/v1/sandboxes/${id}/stop`, 'POST', {});
    await state(id, 'stopped');
    const admissions = await Promise.all(Array.from({ length: 4 }, () =>
      request(`/v1/sandboxes/${id}/archive`, 'POST', {}, [200, 409])));
    assert.equal(admissions.filter(r => r.status === 200).length, 1, 'exactly one archive admission');
    // Requests during upload must not load the previous generation. Capture
    // proof if this archive is slow enough to observe; CI holds the exact race.
    let observedUpload = false;
    const deadline = Date.now() + 600_000;
    while (Date.now() < deadline) {
      const { data } = await request(`/v1/sandboxes/${id}`);
      if (data.state === 'archived') break;
      assert.equal(data.state, 'archiving');
      const attempt = await request(`/v1/sandboxes/${id}/start`, 'POST', {}, [200, 202, 409]);
      if (attempt.status !== 409) {
        // The archive may complete between GET and POST. This is a legal start;
        // byte identity below remains the authority.
        break;
      }
      observedUpload = true;
      assert.equal((await request(`/v1/sandboxes/${neighbour}`)).data.state, 'running');
      await Bun.sleep(2000);
    }
    await start(id);
    assert.equal(await exec(id, 'cat /root/qa-epoch'), marker);
    assert.equal(await exec(id, 'sha256sum /root/qa-bytes'), checksum);
    assert.equal(await exec(neighbour, 'cat /root/qa-neighbour'), `${run}-neighbour`);
    pass(`epoch ${cycle}: single archive winner, latest marker/checksum, neighbour running; observedUpload=${observedUpload}`);
  }
} finally {
  const failures: string[] = [];
  for (const id of owned) {
    try {
      await request(`/v1/sandboxes/${id}`, 'DELETE', undefined, [200, 202, 404]);
      await request(`/v1/sandboxes/${id}`, 'GET', undefined, [404]);
    } catch { failures.push(id); }
  }
  assert.deepEqual(failures, [], 'QA cleanup residue');
  pass('all run-owned sandboxes deleted');
}
console.log(`PASS ${run}: ${checks} checks`);
