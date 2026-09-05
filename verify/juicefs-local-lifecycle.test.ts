import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachedIdentity, checksumScript, detachedIdentity, expectedWriterChecksum, fixtureId, operationId,
  sandboxHost, sandboxReady, seedWriterScript } from './juicefs-local-lifecycle-contract';

async function run(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(['bun', new URL('./juicefs-local-lifecycle.ts', import.meta.url).pathname, ...args], {
    env: { PATH: process.env.PATH!, ...env }, stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { output: out + err, code };
}
test('default is non-mutating dry run without credentials', async () => {
  const result = await run([]);
  expect(result.code).toBe(0);
  expect(result.output).toContain('No network calls');
});
test('execution refuses missing explicit authorization before contacting a CP', async () => {
  expect((await run(['--execute-local'])).code).not.toBe(0);
});
test('local acceptance cannot target a hosted or arbitrary network endpoint', async () => {
  for (const base of ['https://api.platinum.dev', 'https://api-dev.platinum.dev', 'http://100.0.0.1:3002', 'http://localhost:3002@evil.invalid']) {
    const result = await run(['--execute-local'], { PT_LOCAL_JUICEFS_ALLOW: 'execute-isolated-local-juicefs', PT_LOCAL_JUICEFS_API: base });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('missing/invalid PT_LOCAL_JUICEFS_API');
  }
});

test('sandbox readiness and placement consume the actual GET camel-case host contract', () => {
  expect(sandboxHost({ id: 'sbx_one', hostId: 'host_one' })).toBe('host_one');
  expect(sandboxHost({ id: 'sbx_one', host_id: 'host_one' })).toBe('host_one');
  expect(() => sandboxHost({ hostId: 'host_one', host_id: 'host_two' })).toThrow();
  expect(sandboxReady({ state: 'running' })).toBe(false);
  expect(sandboxReady({ state: 'running', agent_ready: true, runtime_ready: null })).toBe(true);
  expect(sandboxReady({ state: 'running', agent_ready: true, runtime_ready: false })).toBe(false);
});

test('mutation shapes preserve distinct operation and resource identities', () => {
  expect(operationId({ id: 'vol_one', operation_id: 'jfop_create' })).toBe('jfop_create');
  expect(operationId({ id: 'vsnap_one', operation: { id: 'jfop_checkpoint' } })).toBe('jfop_checkpoint');
  expect(operationId({ operation: { id: 'jfop_restore' }, target_volume_id: 'vol_fork' })).toBe('jfop_restore');
  expect(operationId({ id: 'jfop_delete', operation_id: 'jfop_delete', kind: 'delete' })).toBe('jfop_delete');
  expect(() => operationId({ id: 'vol_one' })).toThrow();
  expect(() => fixtureId('jfop_one', 'vol')).toThrow();
});

test('attachment acceptance rejects vacuous empty lists, duplicate placement, or a changed epoch', () => {
  const placements = [{ sandbox: 'sbx_one', host: 'host_one' }, { sandbox: 'sbx_two', host: 'host_two' }];
  const rows = placements.map((p, i) => ({ id: `vatt_${i}`, volume_id: 'vol_one', sandbox_id: p.sandbox, host_id: p.host,
    driver: 'juicefs', mode: 'rw', state: 'attached', mount_path: '/mnt/test', attach_epoch: 1, detached_at: null }));
  const original = attachedIdentity(rows, 'vol_one', '/mnt/test', placements);
  expect(original).toHaveLength(2);
  expect(() => attachedIdentity([], 'vol_one', '/mnt/test', placements)).toThrow();
  expect(() => attachedIdentity([rows[0], rows[0]], 'vol_one', '/mnt/test', placements)).toThrow();
  expect(detachedIdentity([], original)).toBe(false);
  const detached = rows.map(row => ({ ...row, state: 'detached', detached_at: new Date().toISOString() }));
  expect(detachedIdentity(detached, original)).toBe(true);
  expect(detachedIdentity([{ ...detached[0], attach_epoch: 2 }, detached[1]], original)).toBe(false);
  expect(detachedIdentity([...detached, { ...rows[0], id: 'vatt_unexpected' }], original)).toBe(false);
});

test('the actual guest checksum script verifies declared bytes, not merely cross-host agreement', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'platinum-juicefs-checksum-'));
  const execute = async (script: string) => {
    const child = Bun.spawn(['sh', '-c', script], { stdout: 'pipe', stderr: 'pipe' });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { output: output.trim(), error, code };
  };
  try {
    expect((await execute(checksumScript(fixture))).code).not.toBe(0);
    for (const writer of [0, 1]) expect((await execute(seedWriterScript(fixture, writer))).code).toBe(0);
    const good = await execute(checksumScript(fixture));
    expect(good.code).toBe(0);
    expect(good.output).toBe(expectedWriterChecksum());
    await writeFile(join(fixture, 'writer1', '99'), 'corrupt but present\n');
    const corrupt = await execute(checksumScript(fixture));
    expect(corrupt.code).toBe(0);
    expect(corrupt.output).not.toBe(expectedWriterChecksum());
    await rm(join(fixture, 'writer1', '99'));
    expect((await execute(checksumScript(fixture))).code).not.toBe(0);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
