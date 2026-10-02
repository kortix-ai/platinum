#!/usr/bin/env bun
// Real Development hosts + object storage, scoped to the dedicated QA tenant.
// Run with PT_API_URL and PT_QA_API_KEY; credentials never enter argv or logs.
import { strict as assert } from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.env.PT_API_URL;
const key = process.env.PT_QA_API_KEY;
assert.equal(base, 'https://api-dev.platinum.dev', 'Development only');
assert.ok(key, 'PT_QA_API_KEY required');
const qaOrg = 'org_01KZ79QD8FP5969YB2KG8K9EMT';
const run = `qa-reliability-${Date.now()}`;
const templates: string[] = [], sandboxes: string[] = [];
let checks = 0;
const pass = (name: string) => console.log(`PASS ${++checks}: ${name}`);

async function request(path: string, method = 'GET', body?: unknown, expected?: number | number[]) {
  const res = await fetch(base + path, {
    method, headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { data = text; }
  if (expected !== undefined) assert.ok((Array.isArray(expected) ? expected : [expected]).includes(res.status), `${method} ${path}: ${data?.code ?? res.status}`);
  else assert.ok(res.ok, `${method} ${path}: ${res.status} ${data?.code ?? ''}`);
  return data;
}

async function deleteSandbox(id: string) {
  await request(`/v1/sandboxes/${id}`, 'DELETE', undefined, [200, 202, 404]);
  const gone = await request(`/v1/sandboxes/${id}`, 'GET', undefined, 404);
  assert.equal(gone.code, 'sandbox_not_found');
}

async function until(path: string, ready: (row: any) => boolean, timeoutMs = 600_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const row = await request(path);
    if (ready(row)) return row;
    assert.ok(!['failed', 'failed-start', 'deleted'].includes(row.state), `${path} became ${row.state}`);
    await Bun.sleep(2000);
  }
  throw new Error(`deadline waiting for ${path}`);
}

async function exec(id: string, cmd: string) {
  const row = await request(`/v1/sandboxes/${id}/exec`, 'POST', { cmd: ['sh', '-c', cmd], timeoutMs: 120_000 });
  const result = row.result ?? row;
  assert.equal(result.exitCode ?? result.exit_code, 0, `guest command failed on ${id}: ${String(result.stderr ?? '').replaceAll(key!, '[REDACTED]').slice(-1200)}`);
  return String(result.stdout ?? '').trim();
}

async function create(template: string, suffix: string) {
  const row = await request('/v1/sandboxes', 'POST', {
    template, name: `${run}-${suffix}`, cpu: 1, ram_mb: 1024, disk_gb: 4,
    auto_stop_minutes: 30, wait: true,
  });
  assert.ok(row.id); sandboxes.push(row.id);
  await until(`/v1/sandboxes/${row.id}`, r => r.state === 'running');
  return row.id as string;
}

async function build(path: string, body: any) {
  const row = await request(path, 'POST', body);
  assert.ok(row.id); templates.push(row.id);
  await until(`/v1/templates/${row.id}`, r => r.state === 'ready', 1_200_000);
  return row.id as string;
}

const work = await mkdtemp(join(tmpdir(), `${run}-`));
try {
  const me = await request('/v1/auth/me');
  assert.equal(me.orgId, qaOrg, 'refusing a personal or operator tenant');
  pass(`tenant isolation ${qaOrg}; run=${run}`);
  assert.equal((await request('/health')).status, 'ok');
  const unauth = await fetch(`${base}/v1/sandboxes`);
  assert.ok([401, 403].includes(unauth.status)); await unauth.body?.cancel();
  pass('public health and auth gate');

  const rejected = await request('/v1/templates/from-image', 'POST', {
    name: `${run}-over-cap`, image: 'alpine:3.20', size_mb: 512000,
  }, 400);
  assert.equal(rejected.code, 'template_size_cap_exceeded');
  pass('oversized request rejected with actionable cap');

  await writeFile(join(work, 'Dockerfile'), 'FROM alpine:3.20\nRUN printf context-ok > /context-proof\n');
  const tar = Bun.spawn(['tar', '-czf', join(work, 'context.tgz'), '-C', work, 'Dockerfile'], { stderr: 'inherit' });
  assert.equal(await tar.exited, 0);
  const presign = await request('/v1/templates/from-build/presign', 'POST', {});
  const uploaded = await fetch(presign.upload_url, { method: 'PUT', body: Bun.file(join(work, 'context.tgz')) });
  assert.ok(uploaded.ok, `context upload: ${uploaded.status}`); await uploaded.body?.cancel();
  const ctxTpl = await build('/v1/templates/from-build', {
    name: `${run}-context`, context_s3_key: presign.context_s3_key,
    size_mb: 1024, default_disk_gb: 2, entrypoint: 'none',
  });
  const contextBox = await create(ctxTpl, 'context');
  assert.equal(await exec(contextBox, 'cat /context-proof'), 'context-ok');
  pass('presigned context upload → Podman → rootfs → VM boot');
  await deleteSandbox(contextBox);

  const specTpl = await build('/v1/templates/from-spec', {
    name: `${run}-spec`, base_image: 'python:3.13-slim', entrypoint: 'none',
    size_mb: 2048, default_disk_gb: 4,
    steps: [{ op: 'run', cmd: 'dd if=/dev/urandom of=/layer-proof bs=1048576 count=192 && sha256sum /layer-proof > /layer-proof.sha256' }],
  });
  const id = await create(specTpl, 'lifecycle');
  assert.match(await exec(id, 'sha256sum -c /layer-proof.sha256'), /OK/);
  pass('spec build commits a real layer and boots with intact bytes');

  const write = await fetch(`${base}/v1/sandboxes/${id}/files?path=/root/proof`, {
    method: 'PUT', headers: { authorization: `Bearer ${key}` }, body: run,
  });
  assert.ok(write.ok); await write.body?.cancel();
  assert.equal(await request(`/v1/sandboxes/${id}/files?path=/root/proof`), run);
  const code = await request(`/v1/sandboxes/${id}/run-code`, 'POST', { language: 'python', code: 'print(6*7)' });
  assert.match(JSON.stringify(code), /42/);
  pass('file round-trip and Python execution');

  const snap = await request(`/v1/sandboxes/${id}/snapshot`, 'POST', {});
  assert.ok(snap.id);
  await exec(id, 'echo changed > /root/proof; sync');
  await request(`/v1/sandboxes/${id}/restore`, 'POST', { snapshot_id: snap.id });
  await until(`/v1/sandboxes/${id}`, r => r.state === 'running');
  assert.equal(await exec(id, 'cat /root/proof; sync'), run);
  pass('snapshot rollback restores bytes and leaves a writable guest');

  const clone = await request(`/v1/sandboxes/${id}/clone`, 'POST', { snapshot_id: snap.id });
  assert.ok(clone.id); sandboxes.push(clone.id);
  await until(`/v1/sandboxes/${clone.id}`, r => r.state === 'running');
  assert.equal(await exec(clone.id, 'cat /root/proof'), run);
  await deleteSandbox(clone.id);
  pass('clone isolation and teardown');
  await request(`/v1/sandboxes/${id}/snapshots/${snap.id}`, 'DELETE');

  for (let cycle = 0; cycle < 3; cycle++) {
    await request(`/v1/sandboxes/${id}/stop`, 'POST', {});
    await until(`/v1/sandboxes/${id}`, r => r.state === 'stopped');
    await request(`/v1/sandboxes/${id}/start`, 'POST', {});
    await until(`/v1/sandboxes/${id}`, r => r.state === 'running');
    assert.equal(await exec(id, 'cat /root/proof; sync'), run);
  }
  pass('three stop/resume cycles preserve data');

  await exec(id, 'dd if=/dev/urandom of=/root/backup-proof bs=1048576 count=80 2>/dev/null; sha256sum /root/backup-proof > /root/backup-proof.sha256; sync');
  await request(`/v1/sandboxes/${id}/backup`, 'POST', {});
  await until(`/v1/sandboxes/${id}`, r => (r.backupState ?? r.backup_state) === 'completed');
  await exec(id, 'rm /root/backup-proof; sync');
  await request(`/v1/sandboxes/${id}/restore-from-backup`, 'POST', {});
  await until(`/v1/sandboxes/${id}`, r => r.state === 'running');
  assert.match(await exec(id, 'sha256sum -c /root/backup-proof.sha256; sync'), /OK/);
  pass('multipart backup → off-host restore preserves random-byte checksum');

  await request(`/v1/sandboxes/${id}/stop`, 'POST', {});
  await until(`/v1/sandboxes/${id}`, r => r.state === 'stopped');
  await request(`/v1/sandboxes/${id}/archive`, 'POST', {});
  await until(`/v1/sandboxes/${id}`, r => r.state === 'archived');
  await request(`/v1/sandboxes/${id}/start`, 'POST', {});
  await until(`/v1/sandboxes/${id}`, r => r.state === 'running');
  assert.match(await exec(id, 'sha256sum -c /root/backup-proof.sha256; sync'), /OK/);
  pass('archive → CAS unarchive → resume preserves checksummed data');

  const server = await request(`/v1/sandboxes/${id}/processes`, 'POST', {
    cmd: ['python3', '-m', 'http.server', '8765', '--bind', '0.0.0.0', '--directory', '/root'],
    timeout_ms: 120_000,
  });
  assert.ok(server.handle);
  await exec(id, `python3 - <<'PY'
import time, urllib.request
for attempt in range(100):
    try:
        with urllib.request.urlopen('http://127.0.0.1:8765/proof', timeout=1) as response:
            assert response.read().decode() == '${run}'
        break
    except OSError:
        if attempt == 99: raise
        time.sleep(0.1)
PY`);
  const exposed = await request(`/v1/sandboxes/${id}/expose`, 'POST', { port: 8765, public: true });
  const preview = await fetch(new URL('proof', exposed.url), { signal: AbortSignal.timeout(30_000) });
  assert.ok(preview.ok, `preview returned ${preview.status} after guest readiness`); assert.equal((await preview.text()).trim(), run);
  await request(`/v1/sandboxes/${id}/expose/8765`, 'DELETE');
  pass('public preview TLS and edge routing');
} finally {
  const cleanupErrors: string[] = [];
  for (const id of [...sandboxes].reverse()) {
    try {
      await deleteSandbox(id);
    } catch { cleanupErrors.push(id); }
  }
  for (const id of [...templates].reverse()) {
    try { await request(`/v1/templates/${id}`, 'DELETE'); }
    catch { cleanupErrors.push(id); }
  }
  await rm(work, { recursive: true, force: true });
  assert.deepEqual(cleanupErrors, [], 'QA cleanup residue');
  const rows = await request('/v1/sandboxes');
  assert.equal((Array.isArray(rows) ? rows : rows.sandboxes).filter((r: any) => r.name?.startsWith(run) && r.state !== 'deleted').length, 0);
  pass('all run-owned sandboxes and templates deleted');
}
console.log(`PASS ${run}: ${checks} checks`);
