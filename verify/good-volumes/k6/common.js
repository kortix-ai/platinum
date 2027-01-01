// Shared k6 helpers. Configuration comes from env only, so the same scripts run
// from the Mac or the load box (scw-distracted-carson):
//   GV_CP        control plane base URL (e.g. http://100.90.243.126:3092)
//   GV_API_KEY   an org API key (pt_live_...)
//   GV_TEMPLATES comma-separated templates to place sandboxes with; use the
//                host-pinned gv-base-h1,gv-base-h2,... to spread over hosts
// k6/run.sh fills these from the rig's .rig.env and .state/hosts.json.
import http from 'k6/http';
import { check, fail, sleep } from 'k6';

export const BASE = (__ENV.GV_CP || 'http://localhost:3092').replace(/\/+$/, '');
const KEY = __ENV.GV_API_KEY || fail('GV_API_KEY is required');
export const TEMPLATES = (__ENV.GV_TEMPLATES || 'gv-base').split(',').filter(Boolean);

// The rig templates have a 2 vCPU minimum.
const SBX_CPU = Number(__ENV.GV_SBX_CPU || 2);
const SBX_RAM = Number(__ENV.GV_SBX_RAM_MB || 1024);

const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };
const enc = encodeURIComponent;

export function req(method, path, body, tags = {}, extra = {}) {
  const params = { headers: Object.assign({}, H, extra.headers || {}), tags, timeout: extra.timeout || '120s' };
  const payload = body === undefined ? null : (typeof body === 'string' || body instanceof ArrayBuffer ? body : JSON.stringify(body));
  if (typeof body === 'string' || body instanceof ArrayBuffer) params.headers['Content-Type'] = 'application/octet-stream';
  return http.request(method, `${BASE}${path}`, payload, params);
}

export function ok(res, what, codes = [200, 201, 204]) {
  const good = check(res, { [`${what} ${codes.join('/')}`]: (r) => codes.includes(r.status) });
  if (!good && __ENV.GV_VERBOSE) console.error(`${what}: ${res.status} ${String(res.body).slice(0, 200)}`);
  return good;
}

export function json(res) { try { return res.json(); } catch (_) { return null; } }

export function createVolume(name) {
  const r = req('POST', '/v1/volumes', { name }, { op: 'create' });
  if (r.status !== 201) fail(`create volume ${name}: ${r.status} ${r.body}`);
  return json(r);
}
export function deleteVolume(v) { return req('DELETE', `/v1/volumes/${enc(v)}?missing_ok=true`, undefined, { op: 'delete' }); }
export function write(v, path, data, tags = { op: 'put' }) {
  return req('PUT', `/v1/volumes/${enc(v)}/files/content?path=${enc(path)}&overwrite=true`, data, tags);
}

export function createSandbox(template, volumes) {
  let r;
  // The org caps starts in flight (10 by default): past it the create is
  // refused with rate_limited, and waiting a moment is the documented answer.
  for (let i = 0; i < 60; i++) {
    r = req('POST', '/v1/sandboxes', { template, cpu: SBX_CPU, ram_mb: SBX_RAM, volumes }, { op: 'sbx_create' }, { timeout: '180s' });
    const b = r.status === 429 ? json(r) : null;
    if (!(b && b.code === 'rate_limited')) break;
    sleep(2);
  }
  if (r.status !== 201 && r.status !== 200) fail(`create sandbox on ${template}: ${r.status} ${String(r.body).slice(0, 200)}`);
  return json(r).id;
}

export function waitRunning(id, timeoutS = 120) {
  for (let i = 0; i < timeoutS * 2; i++) {
    const s = json(req('GET', `/v1/sandboxes/${id}`, undefined, { op: 'sbx_get' }));
    if (s && s.state === 'running') return true;
    if (s && ['failed', 'error', 'deleted'].includes(s.state)) return false;
    sleep(0.5);
  }
  return false;
}

export function exec(id, script, tags = { op: 'exec' }) {
  const r = req('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['/bin/sh', '-c', script], timeout_ms: 60000 }, tags, { timeout: '90s' });
  const b = json(r);
  return { status: r.status, ok: !!(b && b.result && b.result.ok && b.result.exit_code === 0), stdout: (b && b.result && b.result.stdout) || '' };
}

export const mountRef = (p) => enc(p);
