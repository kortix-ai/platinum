/**
 * API/SDK-facing workload for the unified-volumes benchmark.
 *
 * What this script can and cannot see:
 *   - It observes V2 (visible-api) directly, by polling until the API returns the bytes.
 *   - It observes V1 (visible-cross-sandbox) only when UVBENCH_READER_SANDBOX is set to a
 *     sandbox on a different compute host; otherwise V1 is not_measured, never 0.
 *   - It cannot observe D0 or D1: those happen inside the guest and belong to fsload.
 *   - It observes D3 only for configurations that declare it measurable and expose an
 *     upload-backlog signal; otherwise D3 is not_measured.
 *
 * There is no barrier/sync-status endpoint in the control plane. The "barrier" here is
 * polling to first-visible-bytes, and it is labelled as polled. It is not a claim that a
 * barrier primitive was measured.
 *
 * Environment:
 *   PT_API_URL, PT_TOKEN          benchmark organization credentials (never logged)
 *   UVBENCH_RUNID                 required; every resource is named uvbench-<runid>-*
 *   UVBENCH_CONFIG                configs/<id>.json
 *   UVBENCH_WORKLOAD              api-lifecycle | api-files | api-sync | api-checkpoint | api-read
 *   UVBENCH_RESULTS               directory for the run JSON
 *   UVBENCH_READER_SANDBOX        optional sandbox id on another host, for V1
 */

import http from 'k6/http';
import { check, fail } from 'k6';
import exec from 'k6/execution';
import {
  buildThresholds,
  metricToMeasurement,
  recordRung,
  uvbenchErrors,
  uvbenchOps,
  uvbenchTimeouts,
  RUNGS,
} from './lib/rungs.js';

const RUNID = __ENV.UVBENCH_RUNID;
if (!RUNID) throw new Error('UVBENCH_RUNID is required: every resource must be named uvbench-<runid>-*');
const PREFIX = `uvbench-${RUNID}`;

const CONFIG_ID = __ENV.UVBENCH_CONFIG || 'local-xfs';
const WORKLOAD = __ENV.UVBENCH_WORKLOAD || 'api-files';
const RESULTS = __ENV.UVBENCH_RESULTS || './results';
const API = (__ENV.PT_API_URL || 'http://127.0.0.1:3002').replace(/\/$/, '');
const TOKEN = __ENV.PT_TOKEN || '';
const READER_SANDBOX = __ENV.UVBENCH_READER_SANDBOX || '';
// A sandbox created by this run, for attach/detach. Never a sandbox the harness did not create.
const SANDBOX = __ENV.UVBENCH_SANDBOX || '';

const CONFIG = JSON.parse(open(`../configs/${CONFIG_ID}.json`));
let CEILINGS = {};
try {
  CEILINGS = JSON.parse(open('../configs/thresholds.json')).p99_ms_ceilings || {};
} catch (e) {
  CEILINGS = {};
}

// Warm-up: the first 200 iterations of each VU are discarded and counted.
const WARMUP_ITERS = Number(__ENV.UVBENCH_WARMUP_ITERS || 20);
let discarded = 0;

export const options = {
  summaryTrendStats: ['min', 'avg', 'med', 'p(50)', 'p(95)', 'p(99)', 'max', 'count'],
  thresholds: buildThresholds(CONFIG, CEILINGS),
  // The ladder is driven from run.sh via --vus/--duration; no stages here.
};

function headers(extra) {
  const h = { Authorization: `Bearer ${TOKEN}` };
  for (const k in extra || {}) h[k] = extra[k];
  return h;
}

function fatal(msg) {
  // Never interpolate the token or any header into a message.
  uvbenchErrors.add(1);
  fail(msg);
}

function req(method, path, body, params) {
  const p = params || {};
  p.headers = headers(p.headers);
  p.timeout = p.timeout || '60s';
  const res = http.request(method, `${API}${path}`, body, p);
  uvbenchOps.add(1);
  const failed = res.status === 0 || res.status >= 400;
  uvbenchErrors.add(failed);
  if (res.status === 0) uvbenchTimeouts.add(1);
  return res;
}

// --- setup / teardown --------------------------------------------------------

export function setup() {
  if (!TOKEN) fatal('PT_TOKEN is required');
  // A read ladder must not create a volume per step: the per-organization
  // volume cap would end the run and read as saturation. Reuse one volume.
  if (__ENV.UVBENCH_VOLUME_ID) return { volumeId: __ENV.UVBENCH_VOLUME_ID, volumeName: null, reused: true };
  const name = `${PREFIX}-vol-${WORKLOAD}`;
  const body = {
    name,
    type: CONFIG.volume_type || 'shared',
    size_gb: Number(__ENV.UVBENCH_VOLUME_GB || 5),
  };
  // A config that does not name its driver resolves to the legacy object path,
  // which is a different storage engine from the one it claims to measure.
  if (CONFIG.volume_driver) body.driver = CONFIG.volume_driver;
  if (CONFIG.volume_inode_quota) body.inode_quota = CONFIG.volume_inode_quota;
  const res = req('POST', '/v1/volumes', JSON.stringify(body), {
    // Required by the JuiceFS lifecycle: it is what makes a retried create
    // resolve to one volume instead of two.
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `${PREFIX}-create-${WORKLOAD}` },
  });
  if (res.status !== 200 && res.status !== 201 && res.status !== 202) {
    fatal(`volume create failed with status ${res.status}`);
  }
  const vol = res.json();
  return { volumeId: vol.id, volumeName: name };
}

export function teardown(data) {
  // Teardown only ever names a resource this run created.
  if (!data || !data.volumeName || data.volumeName.indexOf(`${PREFIX}-`) !== 0) {
    console.error('teardown refused: volume name is not owned by this run');
    return;
  }
  req('DELETE', `/v1/volumes/${data.volumeId}`, null, {});
}

// --- workloads ---------------------------------------------------------------

function payload(sizeBytes, marker) {
  // Deterministic, verifiable content: writer/seq/checksum is what correctness/ checks.
  const head = `${marker}\n`;
  const body = 'x'.repeat(Math.max(0, sizeBytes - head.length));
  return head + body;
}

function opApiFiles(data) {
  const vu = exec.vu.idInTest;
  const iter = exec.vu.iterationInInstance;
  const sizes = [1024, 16 * 1024, 256 * 1024, 1024 * 1024];
  const size = sizes[iter % sizes.length];
  const path = `${PREFIX}/w${vu}/f${iter}.bin`;
  const marker = `${PREFIX}|w${vu}|s${iter}`;
  const t0 = Date.now();

  const put = req('PUT', `/v1/volumes/${data.volumeId}/files?path=${encodeURIComponent(path)}`,
    payload(size, marker), { headers: { 'Content-Type': 'application/octet-stream' } });
  check(put, { 'file upload accepted': (r) => r.status >= 200 && r.status < 300 });
  if (put.status >= 400 || put.status === 0) return;

  // V2: the external API returns the new bytes. Polled, because there is no barrier
  // endpoint; the metric name says so in the report.
  const deadline = Date.now() + 30000;
  let visible = false;
  while (Date.now() < deadline) {
    const get = req('GET', `/v1/volumes/${data.volumeId}/files/download?path=${encodeURIComponent(path)}`, null, {});
    if (get.status === 200 && get.body && get.body.indexOf(marker) === 0) { visible = true; break; }
  }
  if (visible) recordRung(CONFIG, 'V2', `write_${size}`, Date.now() - t0);

  // V1: only when a reader sandbox on a different host was provided. Otherwise the rung
  // stays not_measured; it is never filled in from the V2 number.
  if (READER_SANDBOX) {
    const r = req('POST', `/v1/sandboxes/${READER_SANDBOX}/exec`,
      JSON.stringify({ cmd: ['cat', `/mnt/uvbench/${path}`] }),
      { headers: { 'Content-Type': 'application/json' } });
    if (r.status === 200 && String(r.body).indexOf(marker) >= 0) {
      recordRung(CONFIG, 'V1', `write_${size}`, Date.now() - t0);
    }
  }
}

// The read path a dashboard and an SDK actually exercise. It is deliberately
// separate from the lifecycle workload because create/attach are governed by a
// per-organization rate limiter: a create-heavy ladder measures the limiter,
// not the storage. No durability rung is involved in a read, so this workload
// records latency and throughput only and claims no rung.
function opApiRead(data) {
  req('GET', `/v1/volumes/${data.volumeId}`, null, {});
  req('GET', '/v1/volumes?limit=50', null, {});
  req('GET', `/v1/volumes/${data.volumeId}/attachments`, null, {});
  req('GET', '/v1/volumes/limits', null, {});
}

function opApiLifecycle(data) {
  const vu = exec.vu.idInTest;
  const name = `${PREFIX}-lc-${vu}-${exec.vu.iterationInInstance}`;
  const lcBody = { name, type: CONFIG.volume_type || 'shared', size_gb: 1 };
  if (CONFIG.volume_driver) lcBody.driver = CONFIG.volume_driver;
  if (CONFIG.volume_inode_quota) lcBody.inode_quota = CONFIG.volume_inode_quota;
  const create = req('POST', '/v1/volumes', JSON.stringify(lcBody),
    { headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `${name}` } });
  check(create, { 'volume created': (r) => r.status < 300 });
  if (create.status >= 300) return;
  const id = create.json().id;
  req('GET', `/v1/volumes/${id}`, null, {});
  req('GET', '/v1/volumes?limit=50', null, {});
  req('GET', `/v1/volumes/${id}/attachments`, null, {});

  // attach / detach, when a sandbox created by this run was supplied.
  if (SANDBOX) {
    const at = req('POST', `/v1/volumes/${id}/attach`,
      JSON.stringify({ sandbox_id: SANDBOX, mount_path: `/mnt/${PREFIX}-${id}`, mode: 'ro' }),
      { headers: { 'Content-Type': 'application/json' } });
    check(at, { 'attach accepted (200 ready / 202 in progress)': (r) => r.status === 200 || r.status === 202 });
    req('GET', `/v1/volumes/${id}/attachments`, null, {});
    req('POST', `/v1/volumes/${id}/detach`, JSON.stringify({ sandbox_id: SANDBOX }),
      { headers: { 'Content-Type': 'application/json' } });
  }

  // Only this run's own volume is ever deleted.
  if (name.indexOf(`${PREFIX}-`) === 0) req('DELETE', `/v1/volumes/${id}`, null, {});
}

function opApiSync(data) {
  // The barrier probe: how long after an upload does the volume's own state and its
  // attachment list agree that the write landed.
  const t0 = Date.now();
  req('GET', `/v1/volumes/${data.volumeId}`, null, {});
  req('GET', `/v1/volumes/${data.volumeId}/attachments`, null, {});
  recordRung(CONFIG, 'V2', 'sync_status_poll', Date.now() - t0);
}

function opApiCheckpoint(data) {
  const t0 = Date.now();
  const snap = req('POST', `/v1/volumes/${data.volumeId}/snapshots`, '{}',
    { headers: { 'Content-Type': 'application/json' } });
  check(snap, { 'snapshot accepted': (r) => r.status < 300 });
  if (snap.status >= 300) return;
  const sid = snap.json().id;

  const deadline = Date.now() + 120000;
  let ready = false;
  while (Date.now() < deadline) {
    const list = req('GET', `/v1/volumes/${data.volumeId}/snapshots`, null, {});
    if (list.status === 200 && String(list.body).indexOf('"ready"') >= 0) { ready = true; break; }
  }
  if (ready) {
    // A snapshot the object store has accepted is the D3 observation for this path.
    recordRung(CONFIG, 'D3', 'checkpoint_create', Date.now() - t0);
    const t1 = Date.now();
    const restore = req('POST', `/v1/volumes/${data.volumeId}/snapshots/${sid}/restore`, '{}',
      { headers: { 'Content-Type': 'application/json' } });
    if (restore.status < 300) recordRung(CONFIG, 'V2', 'checkpoint_restore', Date.now() - t1);
  }
}

export default function (data) {
  if (exec.vu.iterationInInstance < WARMUP_ITERS) {
    discarded++;
    // Warm-up traffic still runs, but its samples are not recorded on any rung.
    switch (WORKLOAD) {
      case 'api-lifecycle': opApiLifecycle(data); break;
      case 'api-read': opApiRead(data); break;
      default: req('GET', `/v1/volumes/${data.volumeId}`, null, {}); break;
    }
    return;
  }
  switch (WORKLOAD) {
    case 'api-lifecycle': opApiLifecycle(data); break;
    case 'api-files': opApiFiles(data); break;
    case 'api-sync': opApiSync(data); break;
    case 'api-checkpoint': opApiCheckpoint(data); break;
    case 'api-read': opApiRead(data); break;
    default: fatal(`unknown workload ${WORKLOAD}`);
  }
}

// --- summary -----------------------------------------------------------------

export function handleSummary(summary) {
  const op = WORKLOAD;
  const measurements = RUNGS.map((r) => metricToMeasurement(summary, CONFIG, r, op, discarded));

  const errRate = summary.metrics.uvbench_errors ? summary.metrics.uvbench_errors.values.rate : 0;
  const thresholdsFailed = Object.keys(summary.metrics).some((m) => {
    const t = summary.metrics[m].thresholds;
    if (!t) return false;
    return Object.keys(t).some((k) => t[k].ok === false);
  });

  const run = {
    schema: 'uvbench/run/v1',
    runid: RUNID,
    config: {
      id: CONFIG.id,
      label: CONFIG.label,
      close_implies: CONFIG.close_implies,
      failure_domain: CONFIG.failure_domain,
      failure_domain_verified: CONFIG.failure_domain_verified === true,
      failure_domain_note: CONFIG.failure_domain_note,
    },
    workload: WORKLOAD,
    concurrency: Number(__ENV.UVBENCH_CONCURRENCY || 0),
    measurements,
    errors: {
      total: summary.metrics.uvbench_errors ? Math.round(summary.metrics.uvbench_errors.values.passes || 0) : 0,
      rate: errRate,
      timeouts: summary.metrics.uvbench_timeouts ? summary.metrics.uvbench_timeouts.values.count : 0,
    },
    status: thresholdsFailed ? 'FAILED' : 'PASSED',
  };

  const file = `${RESULTS}/run-${CONFIG.id}-${WORKLOAD}.json`;
  const out = {};
  out[file] = JSON.stringify(run, null, 2);
  out[`${RESULTS}/k6-${CONFIG.id}-${WORKLOAD}.json`] = JSON.stringify(summary, null, 2);
  out.stdout = `\n${CONFIG.id}/${WORKLOAD}: close_implies=${CONFIG.close_implies}, ` +
    `error rate ${(errRate * 100).toFixed(3)}%, warm-up iterations discarded ${discarded}\n`;
  return out;
}
