// Mount storm (design doc, k6 table; contract s.15 item 12): N running
// sandboxes attach ONE large volume at the same instant. Pass bar: mount ready
// (attach answered + first ls/stat/cat in the guest) p99 < 4 s.
// The volume size is the org tier's cap: a 50 GiB volume needs a t1+ org.
//   k6/run.sh mount-storm        (GV_MOUNT_SANDBOXES=50)
import { Trend } from 'k6/metrics';
import { createSandbox, createVolume, deleteVolume, exec, ok, req, TEMPLATES, waitRunning, write } from './common.js';

const N = Number(__ENV.GV_MOUNT_SANDBOXES || 50);
const ready = new Trend('vol_mount_ready_ms', true);
const attach = new Trend('vol_attach_ms', true);

export const options = {
  scenarios: { storm: { executor: 'per-vu-iterations', vus: N, iterations: 1, maxDuration: '10m' } },
  thresholds: { vol_mount_ready_ms: ['p(99)<4000', 'p(50)<1500'], checks: ['rate==1'] },
  setupTimeout: '20m', teardownTimeout: '10m',
};

export function setup() {
  const v = createVolume(`k6-mount-${Date.now().toString(36)}`);
  // A few files at known places so the first read faults in real blocks.
  for (let i = 0; i < 20; i++) write(v.id, `/models/part-${i}.bin`, 'y'.repeat(256 * 1024), { op: 'seed' });
  const sbx = [];
  for (let i = 0; i < N; i++) sbx.push(createSandbox(TEMPLATES[i % TEMPLATES.length]));
  for (const id of sbx) if (!waitRunning(id, 300)) throw new Error(`sandbox ${id} never ran`);
  return { vol: v, sbx };
}

export default function (data) {
  const id = data.sbx[__VU - 1];
  const t = Date.now();
  const r = req('POST', `/v1/sandboxes/${id}/volumes/%2Fdata`, { volume: data.vol.name, read_only: true }, { op: 'attach' }, { timeout: '60s' });
  attach.add(Date.now() - t);
  ok(r, 'attach', [201]);
  const probe = exec(id, 'ls /data/models >/dev/null && stat /data/models/part-7.bin >/dev/null && cat /data/models/part-7.bin | wc -c', { op: 'probe' });
  ready.add(Date.now() - t);
  ok({ status: probe.ok && probe.stdout.trim() === String(256 * 1024) ? 200 : 500 }, 'first read', [200]);
}

export function teardown(data) {
  for (const id of data.sbx) req('DELETE', `/v1/sandboxes/${id}`, undefined, { op: 'cleanup' });
  if (!__ENV.GV_KEEP) deleteVolume(data.vol.id);
}
