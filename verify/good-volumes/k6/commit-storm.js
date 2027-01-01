// Commit storm on ONE volume (design doc, k6 table): N writers spread over the
// hosts, each committing every 5 s. Pass bar: no lost commits, merge p99 < 3 s.
//
// "No lost commit" without shared state between VUs: writer <vu> adds a new
// file /w/<vu>/i<iter> per iteration and never deletes one. A later commit from
// the same mount carries only its own delta, so a side commit dropped by a merge
// loses its file for good. The last acknowledged iteration is written to
// /w/<vu>/acked by a final commit; teardown then requires i0..i<acked> at head.
//   k6/run.sh commit-storm       (GV_STORM_WRITERS=100 GV_STORM_MINUTES=10)
import { sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';
import { createSandbox, createVolume, deleteVolume, exec, json, ok, req, TEMPLATES, waitRunning } from './common.js';

const WRITERS = Number(__ENV.GV_STORM_WRITERS || 100);
const MIN = Number(__ENV.GV_STORM_MINUTES || 10);
const EVERY = Number(__ENV.GV_STORM_EVERY_S || 5);
const commitMs = new Trend('vol_commit_ms', true);
const merged = new Counter('vol_commit_merged');
const failed = new Counter('vol_commit_failed');

export const options = {
  scenarios: { storm: { executor: 'per-vu-iterations', vus: WRITERS, iterations: 1, maxDuration: `${MIN + 10}m` } },
  thresholds: { vol_commit_ms: ['p(99)<3000'], vol_commit_failed: ['count==0'], checks: ['rate==1'] },
  setupTimeout: '20m', teardownTimeout: '10m',
};

export function setup() {
  const v = createVolume(`k6-storm-${Date.now().toString(36)}`);
  const sbx = [];
  for (let i = 0; i < WRITERS; i++) sbx.push(createSandbox(TEMPLATES[i % TEMPLATES.length], { '/data': { volume: v.name } }));
  for (const id of sbx) if (!waitRunning(id, 300)) throw new Error(`sandbox ${id} never ran`);
  return { vol: v.id, sbx };
}

export default function (data) {
  const me = __VU - 1, id = data.sbx[me];
  const end = Date.now() + MIN * 60_000;
  let iter = 0, acked = -1;
  while (Date.now() < end) {
    exec(id, `mkdir -p /data/w/${me} /data/shared && echo ${iter} > /data/w/${me}/i${iter} && echo ${me}:${iter} > /data/shared/k${iter % 10}`);
    const t = Date.now();
    const r = req('POST', `/v1/sandboxes/${id}/volumes/%2Fdata/commit`, { wait: true }, { op: 'commit' }, { timeout: '120s' });
    commitMs.add(Date.now() - t);
    if (ok(r, 'commit', [200])) {
      const b = json(r);
      if (b && (b.outcome === 'merged' || b.outcome === 'queued')) merged.add(1);
      acked = iter;
    } else failed.add(1);
    iter++;
    sleep(EVERY);
  }
  // Final commit so /w/<me>/acked carries the last acknowledged iteration.
  exec(id, `echo ${acked} > /data/w/${me}/acked`);
  ok(req('POST', `/v1/sandboxes/${id}/volumes/%2Fdata/commit`, { wait: true }, { op: 'commit_final' }, { timeout: '120s' }), 'final commit', [200]);
}

export function teardown(data) {
  sleep(10); // let the merge queue drain
  let lost = 0;
  for (let me = 0; me < data.sbx.length; me++) {
    const a = req('GET', `/v1/volumes/${data.vol}/files/content?path=/w/${me}/acked`, undefined, { op: 'verify' });
    const l = json(req('GET', `/v1/volumes/${data.vol}/files?path=/w/${me}&limit=10000`, undefined, { op: 'verify' }));
    const have = new Set(((l && l.entries) || []).map((e) => e.path));
    const acked = a.status === 200 ? Number(String(a.body).trim()) : -2;
    const missing = [];
    for (let i = 0; i <= acked; i++) if (!have.has(`/w/${me}/i${i}`)) missing.push(i);
    if (acked < -1 || missing.length) { lost++; console.error(`writer ${me}: acked=${acked} missing iterations ${missing.slice(0, 10)}`); }
  }
  console.log(`commit storm: ${data.sbx.length} writers, ${lost} with a lost acknowledged commit`);
  for (const id of data.sbx) req('DELETE', `/v1/sandboxes/${id}`, undefined, { op: 'cleanup' });
  if (!__ENV.GV_KEEP) { sleep(30); deleteVolume(data.vol); }
  if (lost) throw new Error(`${lost} writer(s) lost an acknowledged commit`);
}
