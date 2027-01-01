// Run against an isolated loopback rig with GV_API and GV_KEY_FILE.
// Every acknowledged write has an independent path and a deterministic value.
// A final read of every path catches lost writes even after multiple cutovers.
import http from 'k6/http';
import exec from 'k6/execution';
import { check, fail, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const api = __ENV.GV_API;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(api)) throw Error('Use a loopback test rig');
const headers = { Authorization: 'Bearer ' + open(__ENV.GV_KEY_FILE).trim() };
const writers = Number(__ENV.WRITERS || 8);
const rounds = Number(__ENV.ROUNDS || 20);
const moves = Number(__ENV.MOVES || 8);
const retries = new Counter('write_retries');
const commits = new Counter('acknowledged');
const verified = new Counter('verified');
const flips = new Counter('flips');
const errors = new Counter('errors');
const run = (vus, iterations, exec) => ({ executor: 'per-vu-iterations', vus, iterations, exec, maxDuration: '10m' });
export const options = {
  scenarios: { writes: run(writers, rounds, 'write'), conversions: run(1, moves, 'convert') },
  setupTimeout: '2m', teardownTimeout: '10m',
  thresholds: {
    errors: ['count==0'], flips: ['count==' + moves],
    acknowledged: ['count==' + writers * rounds], verified: ['count==' + writers * rounds],
  },
};
function request(method, path, body, op, binary = false) {
  return http.request(method, api + '/v1/volumes' + path, binary ? body : JSON.stringify(body), {
    headers: { ...headers, 'Content-Type': binary ? 'application/octet-stream' : 'application/json' },
    tags: { name: op }, redirects: 0, timeout: '90s',
  });
}
function stop(message) { errors.add(1); fail(message); }
export function setup() {
  errors.add(0);
  const name = 'k6-convert-' + Date.now();
  const r = request('POST', '', { name, type: 'sharedfs' }, 'create');
  if (r.status !== 201) stop('create ' + r.status);
  return { vol: '/' + r.json('id') };
}
function file(vol, id) { return vol + '/files/content?path=/w-' + id; }
function value(id) { return String(id).padStart(10, '0') + 'x'.repeat(4086); }
export function write({ vol }) {
  const id = exec.scenario.iterationInTest;
  const path = file(vol, id);
  for (let attempt = 0; attempt < 12; attempt++) {
    const r = request('PUT', path, value(id), 'put', true);
    if ([200, 201].includes(r.status)) { commits.add(1); return; }
    if (![409, 429, 503].includes(r.status)) stop('PUT ' + r.status);
    retries.add(1);
    sleep(Math.min(2, 0.05 * 2 ** attempt) + Math.random() * 0.1);
  }
  stop('write retries exhausted');
}
export function convert({ vol }) {
  const to = __ITER % 2 ? 'shared' : 'block';
  const path = vol + '/convert';
  const r = request('POST', path, { to }, 'start');
  if (r.status !== 202) stop('start ' + r.status + ' ' + r.json('code'));
  for (let i = 0; i < 900; i++) {
    sleep(0.1);
    const status = request('GET', path, undefined, 'poll');
    if (status.status !== 200) stop('poll ' + status.status);
    const s = status.json();
    if (s.state === 'running') continue;
    if (s.result !== 'converted' || s.type !== (to === 'shared' ? 'sharedfs' : 'block')) {
      stop('conversion ' + s.result + ' ' + s.step + ' ' + s.detail);
    }
    flips.add(1);
    return;
  }
  stop('conversion timed out');
}
export function teardown({ vol }) {
  for (let id = 0; id < writers * rounds; id++) {
    const r = request('GET', file(vol, id), undefined, 'verify');
    if (check(r, { 'exact bytes': x => x.status === 200 && x.body === value(id) })) verified.add(1);
    else { errors.add(1); console.error('verify ' + id + ' status ' + r.status + ' bytes ' + (r.body || '').length); }
  }
  if (__ENV.KEEP === '1') return;
  const r = request('DELETE', vol, undefined, 'delete');
  if (r.status !== 204) stop('cleanup ' + r.status);
}
