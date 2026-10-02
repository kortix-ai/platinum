// Two sandboxes on two hosts append to one file of a drive volume as fast as
// agents writing a shared log would; every line must survive somewhere.
import { Api } from './lib/api';
import { loadRig } from './lib/rig';
const rig = loadRig(); const api = new Api(rig.cp, rig.apiKey);
const name = `append-race-${Date.now().toString(36)}`;
await api.createVolume(name, 'drive');
const mk = async (h: number) => {
  const s = await api.http.json<any>('POST', '/v1/sandboxes', { body: { template: rig.hosts[h].template, cpu: 2, ram_mb: 1024, volumes: { '/d': { volume: name } } }, timeoutMs: 180_000 });
  for (let i = 0; i < 120 && (await api.getSandbox(s.id)).state !== 'running'; i++) await Bun.sleep(1000);
  return s.id as string;
};
const [a, b] = await Promise.all([mk(0), mk(1)]);
const secs = Number(process.env.SECS ?? 30);
const loop = (who: string) => `i=0; end=$(( $(date +%s) + ${secs} )); while [ $(date +%s) -lt $end ]; do i=$((i+1)); echo "${who}-$i" >> /d/log.txt; sleep 0.05; done; echo $i`;
const [na, nb] = await Promise.all([api.exec(a, ['bash', '-c', loop('A')], 120_000), api.exec(b, ['bash', '-c', loop('B')], 120_000)]);
const n = { A: Number(na.stdout.trim()), B: Number(nb.stdout.trim()) };
await Promise.all([api.exec(a, ['sync']), api.exec(b, ['sync'])]);
const all = async (id: string) => (await api.exec(id, ['bash', '-c', 'cat /d/log*.txt /d/log*txt 2>/dev/null | sort -u'])).stdout;
let tA = '', tB = '';
for (let i = 0; i < 40; i++) { await Bun.sleep(3000); tA = await all(a); tB = await all(b); if (tA === tB) break; }
const lines = new Set(tA.split('\n').filter(Boolean));
const missing = (who: 'A' | 'B') => Array.from({ length: n[who] }, (_, i) => `${who}-${i + 1}`).filter((t) => !lines.has(t));
const files = (await api.exec(a, ['bash', '-c', 'ls /d'])).stdout.trim().split('\n');
console.log(JSON.stringify({ written: n, converged: tA === tB, files: files.length, missingA: missing('A').length, missingB: missing('B').length, sampleMissing: [...missing('A'), ...missing('B')].slice(0, 12) }));
await Promise.all([api.deleteSandbox(a), api.deleteSandbox(b)]);
