// The gate that refuses an operation a runtime never claimed. Its two failure
// modes are opposite and both bad: too narrow and /exec on a cell hangs on a
// guest with no agent; too wide and it refuses something that works today.
import { test, expect } from 'bun:test';
import { requiredCapability, runtimeRefusal, createCapabilityRefusal, GATED_ROUTES } from './runtimeGate';
import { RUNTIMES } from './runtimes';

test('INERT for microVMs — it cannot change any behaviour that exists today', () => {
  // Every sandbox is a microVM, and a microVM supports everything gated here.
  for (const r of GATED_ROUTES) {
    expect(RUNTIMES.microvm.capabilities[r.cap], `microvm.${r.cap}`).toBe(true);
  }
  for (const p of ['/sbx_A/exec', '/sbx_A/files/list', '/sbx_A/snapshot', '/sbx_A/resize', '/sbx_A/terminal']) {
    expect(runtimeRefusal(p, 'microvm'), p).toBeNull();
    expect(runtimeRefusal(p, null), `${p} (runtime omitted = microvm)`).toBeNull();
  }
});

test('a cell is refused exactly what it does not declare', () => {
  const refused = ['/sbx_A/exec', '/sbx_A/run-code', '/sbx_A/terminal', '/sbx_A/files',
                   '/sbx_A/files/list', '/sbx_A/snapshot', '/sbx_A/snapshots',
                   '/sbx_A/archive', '/sbx_A/resize', '/sbx_A/volumes',
                   '/sbx_A/processes', '/sbx_A/processes/p_0123456789abcdef/stdin', '/sbx_A/ssh-keys'];
  for (const p of refused) {
    const r = runtimeRefusal(p, 'cell');
    expect(r, `${p} must be refused`).toBeTruthy();
    expect(r!.status).toBe(501);
    expect(r!.body.code).toBe('runtime_capability_unsupported');
    expect(r!.body.runtime).toBe('cell');
  }
});

test('a cell keeps what it DOES declare — pauseResume is the product', () => {
  // celld hibernates a cell and wakes it in 69.8 ms. /stop and /start must work.
  expect(RUNTIMES.cell.capabilities.pauseResume).toBe(true);
  for (const p of ['/sbx_A/stop', '/sbx_A/start', '/sbx_A/logs', '/sbx_A/state', '/sbx_A']) {
    expect(runtimeRefusal(p, 'cell'), p).toBeNull();
  }
});

test('control-plane routes are never gated — they mean the same for every runtime', () => {
  for (const p of ['/sbx_A', '/sbx_A/logs', '/sbx_A/metrics', '/sbx_A/state',
                   '/sbx_A/ports', '/sbx_A/backup', '/sbx_A/restore-from-backup']) {
    expect(requiredCapability(p), p).toBeNull();
  }
});

test('the error names the runtime AND the capability, so a caller can act on it', () => {
  const r = runtimeRefusal('/sbx_A/exec', 'cell')!;
  expect(r.body.capability).toBe('exec');
  expect(r.body.error).toContain('cell');
  expect(r.body.error).toContain('Durable cell');   // the human label
  expect(r.body.error).toContain('running a command');
});

test('FAIL-OPEN on an unknown runtime — a rollback must not become an outage', () => {
  // A row carrying a runtime this build does not know means the PREVIOUS build
  // served it. Refusing every operation on it would turn a rollback into an
  // outage; the create path is where an unknown runtime is rejected, and there
  // it costs one create instead of every request to every existing sandbox.
  expect(runtimeRefusal('/sbx_A/exec', 'runtime_from_the_future')).toBeNull();
});

test('path matching is anchored — a lookalike route is not silently gated', () => {
  // These must NOT match: gating them would refuse a route that works.
  for (const p of ['/sbx_A/execute', '/sbx_A/exec/deep', '/sbx_A/resized',
                   '/sbx_A/filesystem-report', '/sbx_A/terminals-count']) {
    expect(requiredCapability(p), p).toBeNull();
  }
  // …and these must: a sub-path of a gated tree is still that tree.
  for (const p of ['/sbx_A/files/stat', '/sbx_A/snapshots/snap_1', '/sbx_A/terminal/ws',
                   '/sbx_A/volumes/vol_1']) {
    expect(requiredCapability(p), p).toBeTruthy();
  }
});

test('every gated route names a real capability', () => {
  const caps = Object.keys(RUNTIMES.microvm.capabilities);
  for (const r of GATED_ROUTES) {
    expect(caps, `unknown capability '${r.cap}'`).toContain(r.cap);
    expect(r.what.length).toBeGreaterThan(3);
  }
});

// ── create-time capabilities ────────────────────────────────────────────────

test('a microVM can do both, so nothing existing changes', () => {
  expect(RUNTIMES.microvm.capabilities.gpu).toBe(true);
  expect(RUNTIMES.microvm.capabilities.customImage).toBe(true);
  expect(createCapabilityRefusal('microvm', { gpus: 4 })).toBeNull();
  expect(createCapabilityRefusal('microvm', { image: { base_image: 'x' } })).toBeNull();
  expect(createCapabilityRefusal(undefined, { gpus: 8, image: {} })).toBeNull();
});

test('a cell cannot be handed a GPU it has no path to', () => {
  // The only GPU check on the create path is an ORG ACCESS gate, so a
  // GPU-enabled org could attach a scarce passthrough device to a runtime that
  // runs V8 isolates and has no GPU path at all — wasted hardware, on the bill.
  expect(RUNTIMES.cell.capabilities.gpu).toBe(false);
  const r = createCapabilityRefusal('cell', { gpus: 1 });
  expect(r?.status).toBe(400);
  expect(r?.body.capability).toBe('gpu');
  expect(r?.body.runtime).toBe('cell');
  // Zero and absent are not a request for one.
  expect(createCapabilityRefusal('cell', { gpus: 0 })).toBeNull();
  expect(createCapabilityRefusal('cell', {})).toBeNull();
});

test('a cell refuses an inline image BEFORE the build, not after', () => {
  // It was already refused — by the template allowlist, after the inline build
  // had run. Minutes of real work, then an error about templates rather than
  // about the image the caller actually asked for.
  expect(RUNTIMES.cell.capabilities.customImage).toBe(false);
  const r = createCapabilityRefusal('cell', { image: { base_image: 'python:3.12-slim' } });
  expect(r?.status).toBe(400);
  expect(r?.body.capability).toBe('customImage');
  expect(r?.body.error).toContain('template');
});

test('a cell refuses volumes and a root volume at create; a microVM keeps them', () => {
  // volumes:false was declared and enforced nowhere: the create path parsed and
  // mounted `volumes` whatever the runtime.
  expect(RUNTIMES.cell.capabilities.volumes).toBe(false);
  for (const req of [
    { volumes: { '/data': { volume: 'v' } } },
    { volumes: [{ volume: 'v', mount_path: '/data' }] },
    { rootVolume: true },
    { rootVolume: { volume: 'v' } },
  ]) {
    const r = createCapabilityRefusal('cell', req);
    expect(r?.status, JSON.stringify(req)).toBe(400);
    expect(r?.body.capability).toBe('volumes');
    expect(r?.body.code).toBe('runtime_capability_unsupported');
  }
  for (const req of [{ volumes: {} }, { volumes: [] }, { volumes: null }, { rootVolume: false }, {}]) {
    expect(createCapabilityRefusal('cell', req), JSON.stringify(req)).toBeNull();
  }
  expect(createCapabilityRefusal('microvm', { volumes: { '/data': { volume: 'v' } }, rootVolume: true })).toBeNull();
});

test('an unknown runtime is left to the create path to reject', () => {
  // Refusing here too would answer with the wrong error for a runtime the
  // registry has never heard of.
  expect(createCapabilityRefusal('nonsense', { gpus: 4, image: {} })).toBeNull();
});

test('FENCE: the check runs before the inline build', async () => {
  // The whole point of its position. If it moves below resolveImageSpecToTemplate
  // the platform goes back to building a template and then throwing it away.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const check = src.indexOf('createCapabilityRefusal(runtime,');
  const build = src.indexOf('resolveImageSpecToTemplate');
  expect(check, 'the create-time capability check is gone').toBeGreaterThan(0);
  expect(build).toBeGreaterThan(0);
  expect(check, 'the capability check must precede the inline image build').toBeLessThan(build);
});

test('fork and clone are refused for a cell — they are the split-ownership hazard', () => {
  // Both copy a running sandbox into a new one. For a cell that means a second
  // celld node carrying the parent's identity, pointed at the parent's bucket
  // prefix: two nodes owning one cell, which is the exact condition celld's
  // startup probe refuses and names in its own words.
  //
  // The child would also boot holding the PARENT's storage credential, bound to
  // the parent's guest address — so the symptom would read as permissions
  // rather than as the ownership split underneath.
  for (const path of ['/sbx_A/fork', '/sbx_A/clone', '/sbx_A/restore']) {
    const r = runtimeRefusal(path, 'cell');
    expect(r, `${path} must be refused for a cell`).toBeTruthy();
    expect(r!.body.capability, path).toBe('snapshot');
  }
});

test('and a microVM forks and clones exactly as before', () => {
  // These are the product for a microVM. Gating them for everything would be a
  // far worse bug than the one being fixed.
  for (const path of ['/sbx_A/fork', '/sbx_A/clone', '/sbx_A/restore', '/sbx_A/restore-from-backup']) {
    expect(runtimeRefusal(path, 'microvm'), path).toBeNull();
    expect(runtimeRefusal(path, null), `${path} (default runtime)`).toBeNull();
  }
});

test('restore-from-backup stays UNGATED, and that is a considered distinction', () => {
  // A backup is an S3 tarball of the sandbox — a different mechanism from the
  // `snapshot` capability — and it restores IN PLACE, same sandbox id. No second
  // node, so no split ownership. For a cell it is pointless rather than
  // dangerous: celld's state is in the bucket, so a restored rootfs reads
  // current state anyway.
  //
  // I gated it in the first version of this change and an existing test caught
  // it. Pinned so the next reader does not repeat the reach.
  expect(runtimeRefusal('/sbx_A/restore-from-backup', 'cell')).toBeNull();
  expect(requiredCapability('/sbx_A/restore-from-backup')).toBeNull();
});

test('FENCE: every sandbox.start enqueue carries runtime and orgId', async () => {
  // A cell's credential is DERIVED PER HOST, so a start that omits these leaves
  // the guest holding whichever host's credential was baked into its stop-snap.
  // The new host's gateway then 403s every storage request, for the life of the
  // sandbox, with a symptom that reads as permissions rather than placement.
  //
  // I fixed two of these and missed three — including migration.ts, which is THE
  // cross-host path. Counting them is the only way not to miss the next one.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const missing: string[] = [];
  for (const rel of ['api/sandboxes.ts', 'migration.ts']) {
    const src = readFileSync(join(import.meta.dir, rel), 'utf8');
    let i = src.indexOf(`op: 'sandbox.start'`);
    while (i >= 0) {
      const line = src.slice(0, i).split('\n').length;
      // The payload follows within a few lines of the op.
      const window = src.slice(i, i + 500);
      if (!/\bruntime:/.test(window) || !/\borgId:/.test(window)) {
        missing.push(`${rel}:${line}`);
      }
      i = src.indexOf(`op: 'sandbox.start'`, i + 1);
    }
  }
  expect(missing,
    `these sandbox.start enqueues omit runtime/orgId, so a cell started there loses storage silently`)
    .toEqual([]);
});

// A background process is a command, and an authorized_keys write is a file
// write and a standing shell. Neither was in GATED_ROUTES, so on a cell POST
// /:id/processes ran any command as root inside the runner, where celld's
// operator token is in its environment, and /ssh-keys wrote into its /root.
test('a cell is refused background processes and SSH keys, a microVM is not', () => {
  for (const p of ['/sbx_A/processes', '/sbx_A/processes/p_0123456789abcdef',
                   '/sbx_A/processes/p_0123456789abcdef/logs', '/sbx_A/processes/p_0123456789abcdef/stream',
                   '/sbx_A/processes/p_0123456789abcdef/signal', '/sbx_A/processes/p_0123456789abcdef/resize']) {
    expect(runtimeRefusal(p, 'cell')?.body.capability, p).toBe('exec');
    expect(runtimeRefusal(p, 'microvm'), p).toBeNull();
  }
  expect(runtimeRefusal('/sbx_A/ssh-keys', 'cell')?.body.capability).toBe('files');
  expect(runtimeRefusal('/sbx_A/ssh-keys', 'microvm')).toBeNull();
});

// FENCE: every /:id route of the router this gate guards is either gated or
// named here as a control-plane route, with the reason it means the same for
// every runtime. A new route that acts on the guest fails this test until
// someone decides which it is. /processes and /ssh-keys slipped past because
// the table was a list of routes someone remembered.
const CONTROL_PLANE_ROUTES: Record<string, string> = {
  '/:id': 'the row: read, rename, delete',
  '/:id/agent': 'the guest agent version the host reported',
  '/:id/agent/upgrade': 'installs the platform\'s own agent binary, never caller content',
  '/:id/backup': 'an S3 tarball nobody can download; restore is in place',
  '/:id/children': 'rows',
  '/:id/egress-policy': 'host-side network policy',
  '/:id/env': 'the env the host injects; managed storage keys still win',
  '/:id/events': 'rows',
  '/:id/expose': 'edge exposure; celld\'s internal ports are refused by celldInternalPortRefusal',
  '/:id/expose/:port': 'edge exposure',
  '/:id/expose/revoke': 'edge exposure',
  '/:id/keys': 'API keys confined to this sandbox: api_keys rows, nothing reaches the guest (sandboxKeys.ts)',
  '/:id/keys/:keyId': 'revokes one of those keys',
  '/:id/kortix-relay/binding': 'read-only host-owned binding; the service refuses every non-microvm runtime',
  '/:id/kortix-relay/verify': 'read-only comparison of that binding; never guest execution or activation',
  '/:id/logs': 'a platform-chosen file, read through the agent (sandboxLogs.ts)',
  '/:id/metrics': 'host counters',
  '/:id/runner/finish': 'rows and a delete; its clean stop in the guest is an in-process POST /:id/exec (runners/apiRunner.ts runnerFinish) through this router, which gates it',
  '/:id/migrate': 'placement',
  '/:id/move': 'placement',
  '/:id/network': 'host-side network policy',
  '/:id/network/blocked': 'host-side denial buffer of the network policy, read by the host-agent',
  '/:id/pause': 'lifecycle',
  '/:id/recreate': 'lifecycle: boots the managed runner again',
  '/:id/restart': 'lifecycle',
  '/:id/restore-from-backup': 'in place, same id (see the test above)',
  '/:id/resume': 'lifecycle',
  '/:id/secrets': 'egress-proxy bindings, injected outside the guest',
  '/:id/secrets/:alias': 'egress-proxy bindings',
  '/:id/start': 'lifecycle',
  '/:id/stop': 'lifecycle',
  '/:id/usage': 'billing rows',
};

test('FENCE: every /:id route is gated or a named control-plane route', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  // The files composed into sandboxesRoute, whose .use('/:id/*') runs this gate.
  const files = ['sandboxes.ts', 'sandboxAgent.ts', 'sandboxSecrets.ts'];
  const routes = new Set<string>();
  for (const f of files) {
    const src = readFileSync(join(import.meta.dir, 'api', f), 'utf8');
    for (const m of src.matchAll(/\.(?:get|post|put|patch|delete|all)\('(\/:id[^']*)'/g)) routes.add(m[1]);
  }
  expect(routes.size, 'the route scan found nothing; the pattern no longer matches the router').toBeGreaterThan(30);
  const unclassified: string[] = [];
  for (const r of routes) {
    const concrete = r.replace(/^\/:id/, '/sbx_A').replace(/:handle/g, 'p_0123456789abcdef').replace(/:[A-Za-z]+/g, 'x');
    if (requiredCapability(concrete)) continue;
    if (!(r in CONTROL_PLANE_ROUTES)) unclassified.push(r);
  }
  expect(unclassified, 'gate these in GATED_ROUTES, or add them to CONTROL_PLANE_ROUTES with the reason').toEqual([]);
  // And the list holds no route that has since become gated or gone.
  for (const r of Object.keys(CONTROL_PLANE_ROUTES)) {
    expect(routes.has(r), `${r} is listed but no longer routed`).toBe(true);
    expect(requiredCapability(r.replace(/^\/:id/, '/sbx_A').replace(/:[A-Za-z]+/g, 'x')), `${r} is listed and gated`).toBeNull();
  }
});

test('a cell takes no SSH keys at create; a microVM does', () => {
  const keys = ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x'];
  const r = createCapabilityRefusal('cell', { sshKeys: keys });
  expect(r?.status).toBe(400);
  expect(r?.body.capability).toBe('files');
  expect(createCapabilityRefusal('cell', { sshKeys: [] })).toBeNull();
  expect(createCapabilityRefusal('microvm', { sshKeys: keys })).toBeNull();
  expect(createCapabilityRefusal(undefined, { sshKeys: keys })).toBeNull();
});
