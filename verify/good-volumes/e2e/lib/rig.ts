// Rig discovery: the CP URL, credentials and host map, read from the rig's own
// files. Nothing here is hard-coded to one machine; every value can be
// overridden by env so the same harness runs from the Mac or the load box.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const GV_DIR = join(import.meta.dir, '..', '..');
export const STATE_DIR = join(GV_DIR, '.state');

export type RigHost = { alias: string; id: string; internal_ip: string; public_ip: string; template: string };

export type Rig = {
  cp: string;
  apiKey: string;
  adminToken: string;
  orgId: string;
  template: string;         // unpinned template (scheduler picks the host)
  hosts: RigHost[];         // host-pinned templates, from seed.sh
  s3: { endpoint: string; region: string; bucket: string; prefix: string; accessKey: string; secretKey: string };
};

function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export function loadRig(): Rig {
  const f = parseEnvFile(join(GV_DIR, '.rig.env'));
  const pick = (k: string, d = '') => process.env[k] ?? f[k] ?? d;
  const hostsPath = join(STATE_DIR, 'hosts.json');
  let hosts: RigHost[] = existsSync(hostsPath) ? JSON.parse(readFileSync(hostsPath, 'utf8')) : [];
  // GV_ONLY_HOST=h2 puts every host slot on that one host (the slot count is
  // kept, so multi-host scenarios still run, just without crossing hosts).
  const only = process.env.GV_ONLY_HOST;
  if (only) {
    const h = hosts.find((x) => x.alias === only || x.id === only);
    if (!h) throw new Error(`GV_ONLY_HOST=${only}: no such host in ${hostsPath}`);
    hosts = hosts.map(() => h);
  }
  const port = pick('PORT', '3092');
  const rig: Rig = {
    cp: pick('GV_CP', `http://localhost:${port}`).replace(/\/+$/, ''),
    apiKey: pick('GV_API_KEY'),
    adminToken: pick('ADMIN_TOKEN'),
    orgId: pick('GV_ORG_ID'),
    template: pick('GV_TEMPLATE_NAME', 'gv-base'),
    hosts,
    s3: {
      endpoint: pick('PT_S3_ENDPOINT'), region: pick('PT_S3_REGION'), bucket: pick('PT_S3_BUCKET'),
      prefix: pick('PT_S3_PREFIX').replace(/\/+$/, ''), accessKey: pick('PT_S3_ACCESS_KEY'), secretKey: pick('PT_S3_SECRET_KEY'),
    },
  };
  if (!rig.apiKey) throw new Error('no API key: run verify/good-volumes/seed.sh (or set GV_API_KEY)');
  return rig;
}
