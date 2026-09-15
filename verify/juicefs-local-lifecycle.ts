/** Two-host real-storage acceptance for an explicitly isolated LOCAL CP.
 * Does not retarget or weaken the hosted Development acceptance guard.
 * Secrets are read from a mode-0600 file and sent to curl over stdin.
 * Failures retain fixture IDs for inspection; never broad-delete a rig.
 * See docs/shared-volume-local-acceptance.md for the execution contract.
 */
import { lstat } from 'node:fs/promises';
import { Platinum } from '../packages/sdk-ts/src/index';
import { acknowledgedSequenceScript, attachedIdentity, checksumScript, detachedIdentity, directionalReadScript,
  directionalWriteScript, expectedDirectionalChecksum, expectedWriterChecksum, fixtureId, liveWriterPrefixChecksumScript,
  liveWriterScript, liveWriterState, operationId, pollLiveWriterProgress, sandboxHost, sandboxReady, seedWriterScript, writerDurabilityProbe } from './juicefs-local-lifecycle-contract';

const execute = process.argv[2] === '--execute-local';
if (!execute) {
  console.log('Dry run: create two pinned guests -> concurrent RW -> live-writer checkpoint -> fork checksums -> stop/start -> detach -> sandbox delete -> volume delete. No network calls.');
  process.exit(0);
}
function required(name: string, pattern?: RegExp) {
  const value = process.env[name] ?? '';
  if (!value || (pattern && !pattern.test(value))) throw new Error(`missing/invalid ${name}`);
  return value;
}
if (required('PT_LOCAL_JUICEFS_ALLOW') !== 'execute-isolated-local-juicefs') throw new Error('local authorization sentinel mismatch');
const base = required('PT_LOCAL_JUICEFS_API', /^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]+$/);
const expectedSHA = required('PT_LOCAL_JUICEFS_CP_SHA', /^[a-f0-9]{40}$/);
const hostIds = ['A', 'B'].map(label => required(`PT_LOCAL_JUICEFS_HOST_${label}`, /^host_[A-Za-z0-9_-]+$/));
if (hostIds[0] === hostIds[1]) throw new Error('two distinct real hosts required');
const template = required('PT_LOCAL_JUICEFS_TEMPLATE', /^[A-Za-z0-9_.:-]+$/);
const tokenPath = required('PT_LOCAL_JUICEFS_TOKEN_FILE');
const tokenStat = await lstat(tokenPath);
if (!tokenStat.isFile() || (tokenStat.mode & 0o777) !== 0o600) throw new Error('token file must be a regular mode-0600 file');
const token = (await Bun.file(tokenPath).text()).trim();
if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('invalid token file');
const client = new Platinum({ apiUrl: base, token, timeoutMs: 90_000 });
const run = `jfs-local-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
const mount = '/mnt/lifecycle';
const owned: { volumes: string[]; sandboxes: string[]; snapshots: string[]; operations: string[];
  writers: { sandbox: string; handle: string; pid: number }[] } = { volumes: [], sandboxes: [], snapshots: [], operations: [], writers: [] };
const emit = (stage: string, evidence: unknown) => console.log(JSON.stringify({ at: new Date().toISOString(), run, stage, evidence }));
function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
async function api(method: string, path: string, body?: unknown, key?: string): Promise<any> {
  const args = ['curl', '--config', '-', '--silent', '--show-error', '--fail-with-body', '--max-time', '120',
    '-X', method, '-H', 'Content-Type: application/json', ...(key ? ['-H', `Idempotency-Key: ${run}-${key}`] : []),
    ...(body === undefined ? [] : ['--data-binary', JSON.stringify(body)]), base + path];
  const child = Bun.spawn(args, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  child.stdin.write(`header = "Authorization: Bearer ${token}"\n`); child.stdin.end();
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) {
    let reason = 'request_failed';
    try { const detail = JSON.parse(stdout); if (typeof detail.code === 'string' && /^[a-z0-9_]+$/.test(detail.code)) reason = detail.code; } catch { /* never print arbitrary server output */ }
    throw new Error(`${method} ${path} failed: ${reason} (curl ${code})`);
  }
  return stdout ? JSON.parse(stdout) : {};
}
function trackOperation(response: any): string {
  const id = operationId(response);
  if (!owned.operations.includes(id)) { owned.operations.push(id); emit('operation', { id }); }
  return id;
}
async function operation(response: any): Promise<any> {
  const id = trackOperation(response);
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const result = await api('GET', `/v1/volume-operations/${id}?wait_ms=1000`);
    assert(operationId(result) === id, 'operation polling changed its durable identity');
    if (result.state === 'succeeded' && result.manual_required === false) return result;
    if (['failed', 'cancelled'].includes(result.state) || result.manual_required) throw new Error(`operation ${id}: ${JSON.stringify(result)}`);
    await Bun.sleep(500);
  }
  throw new Error(`operation ${id} did not converge within 240 seconds`);
}
async function guest(id: string, script: string) {
  const sandbox = await client.sandboxes.connect(id);
  const result = await sandbox.exec(['sh', '-c', `set -eu\n${script}`]);
  if (result.exit_code !== 0) throw new Error(`guest ${id}: exit ${result.exit_code}: ${result.stderr}`);
  return result.stdout.trim();
}
async function sandboxState(id: string, state: string, expectedHost?: string) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const row = await api('GET', `/v1/sandboxes/${id}`);
    assert(row.id === id, 'sandbox polling changed its identity');
    if (row.state === state && (state !== 'running' || sandboxReady(row))) {
      if (expectedHost) assert(sandboxHost(row) === expectedHost, 'fixture landed on the wrong host');
      return row;
    }
    if (typeof row.state === 'string' && row.state.startsWith('failed')) throw new Error(`sandbox ${id} failed while waiting for ${state}`);
    await Bun.sleep(1000);
  }
  throw new Error(`sandbox ${id} never reached ${state}`);
}
async function hook(stage: string) {
  emit(stage, owned);
  const path = process.env.PT_LOCAL_JUICEFS_FAULT_HOOK;
  if (!path) return;
  // The separate operator-supplied hook must bound and restore its own faults.
  // It gets only non-secret exact fixture IDs, never the API token.
  const child = Bun.spawn([path, stage, JSON.stringify(owned)], { env: { PATH: process.env.PATH }, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 60_000);
  try {
    const code = await child.exited;
    if (timedOut || code !== 0) throw new Error(`fault hook failed at ${stage}; verify restoration before continuing`);
  } finally { clearTimeout(timer); }
}
async function detach(volume: string, sandbox: string, key: string, path = mount) {
  const result = await api('POST', `/v1/volumes/${volume}/detach`, { sandbox_id: sandbox, mount_path: path }, key);
  trackOperation(result);
  await hook('detach_admitted');
  await operation(result);
}
async function pinReleased(pin: string, sandbox: string, attachmentId: string) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const [volume, attachments] = await Promise.all([api('GET', `/v1/volumes/${pin}`),
      api('GET', `/v1/volumes/${pin}/attachments?include_detached=true`)]);
    assert(volume.id === pin && Array.isArray(attachments), 'pin cleanup returned a different fixture');
    const row = attachments.find((row: any) => row.id === attachmentId && row.sandbox_id === sandbox);
    if (volume.state === 'available' && volume.attachment_count === 0
      && row?.state === 'detached' && typeof row.detached_at === 'string') return;
    await Bun.sleep(1000);
  }
  throw new Error(`sandbox ${sandbox} deletion was admitted but its original Local Volume attachment was not released`);
}
async function mountsReady(volume: string, placements: { sandbox: string; host: string }[]) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const rows = await api('GET', `/v1/volumes/${volume}/attachments?include_manual=true`);
    assert(Array.isArray(rows), 'attachment inventory is unavailable');
    if (rows.some(row => row.state === 'failed' || row.manual_operation)) throw new Error('shared mount requires recovery after sandbox start');
    if (rows.length === placements.length && rows.every(row => row.state === 'attached')) {
      return attachedIdentity(rows, volume, mount, placements);
    }
    await Bun.sleep(500);
  }
  throw new Error('sandbox is running but its shared attachments did not become ready');
}
try {
  const manifest = await api('GET', '/');
  assert(manifest.sourceVersion === `git:${expectedSHA}`, 'local CP is not serving the exact candidate SHA');
  emit('candidate', { sourceVersion: manifest.sourceVersion, hosts: hostIds });
  for (const [index, host] of hostIds.entries()) {
    const pin = await api('POST', '/v1/volumes', { name: `${run}-pin-${index}`, type: 'local', size_gb: 1, host_id: host });
    owned.volumes.push(fixtureId(pin.id, 'vol'));
    assert(pin.host_id === host && pin.state === 'available', 'pin volume is not ready on the exact requested host');
    const sandbox = await api('POST', '/v1/sandboxes', { name: `${run}-${index}`, template, cpu: 1, ram_mb: 512, disk_gb: 2, volume_ids: [pin.id] });
    owned.sandboxes.push(fixtureId(sandbox.id, 'sbx'));
    await sandboxState(sandbox.id, 'running', host);
    await guest(sandbox.id, 'true');
  }
  const created = await api('POST', '/v1/volumes', { name: run, type: 'shared', driver: 'juicefs', size_gb: 1, inode_quota: 4000 }, 'create');
  const volume = fixtureId(created.volume_id ?? created.id, 'vol');
  owned.volumes.push(volume);
  await operation(created);
  const replay = await api('POST', '/v1/volumes', { name: run, type: 'shared', driver: 'juicefs', size_gb: 1, inode_quota: 4000 }, 'create');
  assert((replay.volume_id ?? replay.id) === volume && operationId(replay) === operationId(created), 'create idempotency changed resource or operation identity');
  await Promise.all(owned.sandboxes.map(async (sandbox, i) => operation(await api('POST', `/v1/volumes/${volume}/attach`,
    { sandbox_id: sandbox, mount_path: mount, mode: 'rw' }, `attach-${i}`))));
  await hook('attached');
  const aToB = await guest(owned.sandboxes[0], directionalWriteScript(mount, 'a-to-b'));
  assert(aToB === expectedDirectionalChecksum('a-to-b'), 'A write checksum did not match its declared bytes');
  assert(await guest(owned.sandboxes[1], directionalReadScript(mount, 'a-to-b')) === expectedDirectionalChecksum('a-to-b'), 'B could not read A\'s acknowledged bytes');
  const bToA = await guest(owned.sandboxes[1], directionalWriteScript(mount, 'b-to-a'));
  assert(bToA === expectedDirectionalChecksum('b-to-a'), 'B write checksum did not match its declared bytes');
  assert(await guest(owned.sandboxes[0], directionalReadScript(mount, 'b-to-a')) === expectedDirectionalChecksum('b-to-a'), 'A could not read B\'s acknowledged bytes');
  emit('bidirectional_rw_checksums', { aToB, bToA });
  await Promise.all(owned.sandboxes.map((sandbox, i) => guest(sandbox, seedWriterScript(mount, i))));
  const hashes = await Promise.all(owned.sandboxes.map(sandbox => guest(sandbox, checksumScript(mount))));
  assert(hashes.every(hash => hash === expectedWriterChecksum()), 'cross-host declared 200-file checksum mismatch');
  emit('concurrent_rw_checksums', hashes);
  await hook('rw_verified');
  // Writers deliberately do NOT retry EROFS/EIO. A checkpoint must preserve
  // these exact processes, not replace attachment identities or restart work.
  // exec() kills its process group when its RPC returns. Use actual managed
  // processes so a background shell cannot disappear before the checkpoint.
  const durability = await Promise.all(owned.sandboxes.map(sandbox => guest(sandbox, writerDurabilityProbe(mount))));
  assert(durability.every(mode => mode === 'python3' || mode === 'sync-f'), 'guest lacks an fsync-capable writer tool');
  const writers = await Promise.all(owned.sandboxes.map(async (sandbox, i) => {
    const guest = await client.sandboxes.connect(sandbox);
    const writer = await guest.process.start({ cmd: ['sh', '-c',
      liveWriterScript(mount, i, durability[i] as 'python3' | 'sync-f')], timeoutMs: 600_000 });
    owned.writers.push({ sandbox, handle: writer.handle, pid: writer.pid });
    return writer;
  }));
  for (const [i, sandbox] of owned.sandboxes.entries()) {
    await guest(sandbox, `until test -s ${mount}/.live-writer${i}.ack; do sleep .05; done`);
    const acknowledged = Number(await guest(sandbox, acknowledgedSequenceScript(mount, i)));
    assert(liveWriterState(await writers[i].info(), acknowledged), 'writer exited before checkpoint admission');
  }
  const acknowledgedBeforeCheckpoint = await Promise.all(owned.sandboxes.map(async (sandbox, i) => Number(await guest(sandbox, acknowledgedSequenceScript(mount, i)))));
  assert(acknowledgedBeforeCheckpoint.every(sequence => Number.isSafeInteger(sequence) && sequence >= 1), 'checkpoint has no acknowledged writer prefix');
  await Promise.all(owned.sandboxes.map((sandbox, i) =>
    guest(sandbox, liveWriterPrefixChecksumScript(mount, i, acknowledgedBeforeCheckpoint[i]))));
  emit('checkpoint_writer_prefix', { acknowledgedBeforeCheckpoint, durability });
  const placements = owned.sandboxes.map((sandbox, i) => ({ sandbox, host: hostIds[i] }));
  const before = await api('GET', `/v1/volumes/${volume}/attachments`);
  const beforeIdentity = attachedIdentity(before, volume, mount, placements);
  const snapshot = await api('POST', `/v1/volumes/${volume}/snapshots`, {}, 'checkpoint');
  owned.snapshots.push(fixtureId(snapshot.snapshot_id ?? snapshot.id, 'vsnap'));
  trackOperation(snapshot);
  await hook('checkpoint_admitted');
  await operation(snapshot);
  const acknowledgedAfterCheckpoint = await Promise.all(owned.sandboxes.map(async (sandbox, i) =>
    Number(await guest(sandbox, acknowledgedSequenceScript(mount, i)))));
  assert(acknowledgedAfterCheckpoint.every(sequence => Number.isSafeInteger(sequence) && sequence >= 1), 'checkpoint completion has no acknowledged writer baseline');
  assert(acknowledgedAfterCheckpoint.every((sequence, i) => sequence >= acknowledgedBeforeCheckpoint[i]), 'checkpoint completion acknowledged writer baseline regressed');
  const after = await api('GET', `/v1/volumes/${volume}/attachments`);
  assert(JSON.stringify(beforeIdentity) === JSON.stringify(attachedIdentity(after, volume, mount, placements)), 'checkpoint replaced live attachment identities');
  const finalAcknowledged: number[] = [];
  for (const [i, sandbox] of owned.sandboxes.entries()) {
    const writer = writers[i], info = await writer.info();
    assert(liveWriterState(info, acknowledgedBeforeCheckpoint[i]) && info.pid === writer.pid && info.handle === writer.handle, 'checkpoint lost the original writer process or acknowledged state');
    const acknowledged = await pollLiveWriterProgress(writer, acknowledgedAfterCheckpoint[i], async () => ({
      info: await writer.info({ waitMs: 1000 }),
      acknowledged: Number(await guest(sandbox, acknowledgedSequenceScript(mount, i))),
    }));
    await guest(sandbox, liveWriterPrefixChecksumScript(mount, i, acknowledged));
    await writer.signal('SIGTERM', { group: true });
    const finalInfo = await writer.info({ waitMs: 5000 });
    assert(!finalInfo.running, 'writer did not stop after acceptance probe');
    const final = Number(await guest(sandbox, acknowledgedSequenceScript(mount, i)));
    assert(Number.isSafeInteger(final) && final >= acknowledged, 'writer acknowledgement regressed after stop');
    await guest(sandbox, liveWriterPrefixChecksumScript(mount, i, final));
    finalAcknowledged[i] = final;
  }
  const restored = await api('POST', `/v1/volumes/${volume}/snapshots/${owned.snapshots[0]}/restore`, { name: `${run}-fork` }, 'restore');
  const fork = fixtureId(restored.target_volume_id, 'vol');
  assert(!owned.volumes.includes(fork), 'restore reused an existing fixture instead of forking');
  owned.volumes.push(fork); await operation(restored);
  await operation(await api('POST', `/v1/volumes/${fork}/attach`, { sandbox_id: owned.sandboxes[0], mount_path: '/mnt/fork', mode: 'rw' }, 'fork-attach'));
  assert(await guest(owned.sandboxes[0], checksumScript('/mnt/fork')) === expectedWriterChecksum(), 'checkpoint fork checksum mismatch');
  for (const [i, sequence] of acknowledgedBeforeCheckpoint.entries()) {
    await guest(owned.sandboxes[0], liveWriterPrefixChecksumScript('/mnt/fork', i, sequence));
  }
  await guest(owned.sandboxes[0], 'printf fork-only >/mnt/fork/fork-only');
  await guest(owned.sandboxes[1], `test ! -e ${mount}/fork-only`);
  await detach(fork, owned.sandboxes[0], 'fork-detach', '/mnt/fork');
  for (const [i, sandbox] of owned.sandboxes.entries()) {
    await api('POST', `/v1/sandboxes/${sandbox}/stop`, {}); await sandboxState(sandbox, 'stopped');
    await hook('sandbox_stopped');
    await api('POST', `/v1/sandboxes/${sandbox}/start`, {}); await sandboxState(sandbox, 'running', hostIds[i]);
    await mountsReady(volume, placements);
    assert(await guest(sandbox, checksumScript(mount)) === expectedWriterChecksum(), 'stop/start changed acknowledged data');
    await Promise.all(finalAcknowledged.map((sequence, writer) =>
      guest(sandbox, liveWriterPrefixChecksumScript(mount, writer, sequence))));
  }
  const finalAttachments = attachedIdentity(await api('GET', `/v1/volumes/${volume}/attachments`), volume, mount, placements);
  await Promise.all(owned.sandboxes.map((sandbox, i) => detach(volume, sandbox, `detach-${i}`)));
  assert(detachedIdentity(await api('GET', `/v1/volumes/${volume}/attachments?include_detached=true`), finalAttachments), 'detach did not prove every original attachment absent');
  const pinAttachments = await Promise.all(owned.sandboxes.map(async (sandbox, i) => {
    const rows = await api('GET', `/v1/volumes/${owned.volumes[i]}/attachments`);
    assert(Array.isArray(rows) && rows.length === 1 && rows[0].sandbox_id === sandbox && rows[0].state === 'attached'
      && rows[0].host_id === hostIds[i], 'missing original pin attachment before sandbox deletion');
    return rows[0].id as string;
  }));
  for (const sandbox of owned.sandboxes) await api('DELETE', `/v1/sandboxes/${sandbox}`);
  await hook('sandbox_delete_admitted');
  await Promise.all(owned.sandboxes.map((sandbox, i) => pinReleased(owned.volumes[i], sandbox, pinAttachments[i])));
  await operation(await api('DELETE', `/v1/volumes/${volume}/snapshots/${owned.snapshots[0]}`, undefined, 'snapshot-delete'));
  for (const target of [fork, volume]) await operation(await api('DELETE', `/v1/volumes/${target}`, undefined, `delete-${target}`));
  for (const pin of owned.volumes.slice(0, 2)) await api('DELETE', `/v1/volumes/${pin}`);
  await hook('public_lifecycle_complete');
  emit('PASS_PUBLIC_LIFECYCLE', { checksums: hashes, owned, localVolumeDeletion: 'admitted; host receipt still requires independent verification',
    physicalCleanup: 'requires independent host mount/process/record/quota and namespace proof' });
} catch (error) {
  emit('FAIL', { message: error instanceof Error ? error.message : 'unknown failure', retainedFixtures: owned });
  process.exitCode = 1;
}
