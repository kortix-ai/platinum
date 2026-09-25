// API mix (design doc, k6 table): list, info, ls, get, put against a small set
// of volumes, ramping 50 -> 500 VUs over 10 min. Pass bar: p99 inside the
// Numbers targets per op and zero errors.
//   k6/run.sh api-mix            (GV_MIX_PEAK=500 GV_MIX_MINUTES=10 by default)
// Knee search: GV_MIX_VUS=<n> holds n VUs for GV_MIX_HOLD (default 60s) with
// no thresholds, one run per step; GV_MIX_VOLUME_IDS=<id,id,...> reuses
// seeded volumes (and keeps them) instead of seeding 3000 files per step;
// GV_KEEP=1 keeps the volumes a run seeded (their ids are logged).
// GV_MIX_READONLY=1 turns the put share into gets, to load the read path alone.
import { sleep } from 'k6';
import { createVolume, deleteVolume, ok, req, write } from './common.js';

const PEAK = Number(__ENV.GV_MIX_PEAK || 500);
const MIN = Number(__ENV.GV_MIX_MINUTES || 10);
const VOLS = Number(__ENV.GV_MIX_VOLUMES || 3);
const FILES = 1000;

const READONLY = !!__ENV.GV_MIX_READONLY;
const STEP_VUS = Number(__ENV.GV_MIX_VUS || 0);
const REUSE = (__ENV.GV_MIX_VOLUME_IDS || '').split(',').filter(Boolean);

export const options = STEP_VUS ? {
  scenarios: { mix: { executor: 'constant-vus', vus: STEP_VUS, duration: __ENV.GV_MIX_HOLD || '60s' } },
  setupTimeout: '10m',
} : {
  scenarios: {
    mix: {
      executor: 'ramping-vus', startVUs: 50,
      stages: [{ duration: `${Math.round(MIN * 0.2)}m`, target: Math.round(PEAK * 0.3) }, { duration: `${Math.round(MIN * 0.6)}m`, target: PEAK }, { duration: `${Math.max(1, Math.round(MIN * 0.2))}m`, target: 50 }],
      gracefulRampDown: '30s',
    },
  },
  thresholds: {
    http_req_failed: ['rate==0'],
    'http_req_duration{op:list}': ['p(99)<250'],
    'http_req_duration{op:info}': ['p(99)<150'],
    'http_req_duration{op:ls}': ['p(99)<250'],
    'http_req_duration{op:get}': ['p(99)<150'],
    'http_req_duration{op:put}': ['p(99)<1000'],
  },
  setupTimeout: '10m',
};

export function setup() {
  if (REUSE.length) return { vols: REUSE, keep: true };
  const tag = Date.now().toString(36);
  const vols = [];
  for (let i = 0; i < VOLS; i++) {
    const v = createVolume(`k6-mix-${tag}-${i}`);
    // 1000 small files in one directory via the upload protocol would need
    // client-side sha256 of every block; one write per file keeps setup simple.
    for (let f = 0; f < FILES; f++) write(v.id, `/d/f${f}.txt`, `file ${f} of ${v.id}\n`, { op: 'seed' });
    vols.push(v.id);
  }
  console.log(`seeded volumes: ${vols.join(',')}`);
  return { vols, keep: !!__ENV.GV_KEEP };
}

export default function (data) {
  const v = data.vols[Math.floor(Math.random() * data.vols.length)];
  const f = Math.floor(Math.random() * FILES);
  const roll = Math.random();
  if (roll < 0.1) ok(req('GET', '/v1/volumes?limit=50', undefined, { op: 'list' }), 'list', [200]);
  else if (roll < 0.25) ok(req('GET', `/v1/volumes/${v}`, undefined, { op: 'info' }), 'info', [200]);
  else if (roll < 0.45) ok(req('GET', `/v1/volumes/${v}/files?path=/d&limit=1000`, undefined, { op: 'ls' }), 'ls', [200]);
  else if (roll < 0.9) ok(req('GET', `/v1/volumes/${v}/files/content?path=/d/f${f}.txt`, undefined, { op: 'get' }), 'get', [200]);
  else if (READONLY) ok(req('GET', `/v1/volumes/${v}/files/content?path=/d/f${f}.txt`, undefined, { op: 'get' }), 'get', [200]);
  else ok(write(v, `/w/${__VU}-${__ITER % 50}.txt`, 'x'.repeat(1024)), 'put', [201]);
  sleep(Math.random() * 0.5);
}

export function teardown(data) {
  if (data.keep) return;
  for (const v of data.vols) deleteVolume(v);
}
