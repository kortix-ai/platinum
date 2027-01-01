// Real-world drive-mode run on the rig, left running for the dashboard.
// Four named sandboxes over both hosts share a "team-docs" drive volume (and
// two of them an "agent-memory" one), work on it concurrently through a set
// of everyday collisions, and then keep writing gently so it can be watched
// live. Every step checks convergence (all sandboxes and the volume hold the
// same tree) and that no write was lost.
//
//   bun verify/good-volumes/e2e/live-demo.ts            # set up and run
//   LIVE_MINUTES=30 bun verify/good-volumes/e2e/live-demo.ts
import { createHash } from 'node:crypto';
import { Api } from './lib/api';
import { loadRig } from './lib/rig';

const rig = loadRig();
const api = new Api(rig.cp, rig.apiKey);
const LIVE_MIN = Number(process.env.LIVE_MINUTES ?? 20);
const D = '/docs', M = '/memory';
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sleep = (ms: number) => Bun.sleep(ms);
const findings: string[] = [];
const note = (s: string) => { findings.push(s); log('▶', s); };

type Box = { name: string; id: string; host: string };
async function sh(b: Box, script: string, allowFail = false) {
  const r = await api.exec(b.id, ['bash', '-lc', script], 120_000);
  if (!allowFail && r.exit_code !== 0) throw new Error(`${b.name}: exit ${r.exit_code}: ${r.stderr || r.error}`);
  return r.stdout.trim();
}
const write = (b: Box, p: string, text: string) => sh(b, `mkdir -p "$(dirname ${q(p)})" && printf '%s' ${q(text)} > ${q(p)}`);

async function openVolume(name: string, mode: 'drive' | 'git') {
  const existing = await api.getVolume(name).catch(() => null);
  if (existing) {
    // the last run's mounts let go a little after their sandboxes are deleted
    for (let i = 0; i < 60; i++) {
      const gone = await api.deleteVolume(existing.id, true).then(() => true).catch(() => false);
      if (gone) break;
      await sleep(3000);
    }
  }
  return api.createVolume(name, mode);
}

async function box(name: string, host: number, volumes: Record<string, { volume: string }>): Promise<Box> {
  const s = await api.http.json<any>('POST', '/v1/sandboxes', { body: { name, template: rig.hosts[host % rig.hosts.length].template, cpu: 2, ram_mb: 1024, volumes, auto_stop_minutes: LIVE_MIN + 30 }, timeoutMs: 180_000 });
  for (let i = 0; i < 120; i++) {
    const g = await api.getSandbox(s.id);
    if (g.state === 'running') break;
    if (['failed', 'failed-start', 'deleted'].includes(g.state)) throw new Error(`${name}: ${g.state}`);
    await sleep(1000);
  }
  return { name, id: s.id, host: rig.hosts[host % rig.hosts.length].alias };
}

/** path -> sha of every file under dir, as each sandbox and the volume see it. */
async function trees(boxes: Box[], dir: string, volName: string) {
  const out: Record<string, Record<string, string>> = {};
  for (const b of boxes) {
    const raw = await sh(b, `cd ${dir} && find . -type f ! -name '.pt-*' | sort | while read -r f; do printf '%s %s\\n' "$(sha256sum "$f" | cut -c1-12)" "\${f#./}"; done`);
    out[b.name] = Object.fromEntries(raw.split('\n').filter(Boolean).map((l) => { const i = l.indexOf(' '); return [l.slice(i + 1), l.slice(0, i)]; }));
  }
  const vol: Record<string, string> = {};
  for (const e of (await api.lsAll(volName, '/')).filter((x) => x.type === 'file' && !x.path.split('/').pop()!.startsWith('.pt-'))) {
    const body = await api.read(volName, e.path).then((r) => r.body).catch(() => null);
    vol[e.path.slice(1)] = body ? createHash('sha256').update(new Uint8Array(body)).digest('hex').slice(0, 12) : 'gone';
  }
  out['volume'] = vol;
  return out;
}
const same = (t: Record<string, Record<string, string>>) => new Set(Object.values(t).map((x) => JSON.stringify(x))).size === 1;

async function converge(step: string, boxes: Box[], dir: string, vol: string, timeoutMs = 60_000) {
  const t0 = Date.now();
  let t = await trees(boxes, dir, vol);
  while (!same(t) && Date.now() - t0 < timeoutMs) { await sleep(2000); t = await trees(boxes, dir, vol); }
  const ok = same(t);
  const files = Object.keys(t.volume);
  note(`${step}: ${ok ? `converged in ${((Date.now() - t0) / 1000).toFixed(1)} s` : 'DID NOT CONVERGE'} · ${files.length} files` +
    (files.some((f) => f.includes('(conflict')) ? ` · conflict copies: ${files.filter((f) => f.includes('(conflict')).join(', ')}` : ''));
  if (!ok) for (const [k, v] of Object.entries(t)) log(`   ${k}: ${JSON.stringify(v)}`);
  return t;
}

async function contents(b: Box, dir: string) {
  return sh(b, `cd ${dir} && for f in $(find . -type f | sort); do echo "== $f"; cat "$f"; echo; done`);
}

// ─────────────────────────────────────────────────────────────────────────
log(`rig ${rig.cp}; live phase ${LIVE_MIN} min`);
{ // a previous run's sandboxes hold the volumes
  const r: any = await api.http.json('GET', '/v1/sandboxes', { query: { limit: 200, paginated: 'true' } });
  const old = (Array.isArray(r) ? r : r.rows ?? []).filter((s: any) => ['alice', 'bob', 'carol', 'dave'].includes(s.name));
  await Promise.all(old.map((s: any) => api.deleteSandbox(s.id).catch(() => {})));
  if (old.length) { log(`removed ${old.length} sandboxes from the last run`); await sleep(15_000); }
}
const docs = await openVolume('team-docs', 'drive');
const memory = await openVolume('agent-memory', 'drive');
const seed: Record<string, string> = {
  '/README.md': '# Team docs\nShared by every agent sandbox. Edit freely.\n',
  '/docs/product-spec.md': '# Product spec\n\n## Goals\n- Fast sandboxes\n- Volumes that just work\n',
  '/docs/roadmap.md': '# Roadmap\n\n- Q3: drive mode\n- Q4: text auto-merge\n',
  '/docs/meeting-notes.md': '# Meeting notes\n\n## 2026-09-28\n- kickoff\n',
  '/data/customers.csv': 'id,name,plan\n1,Acme,pro\n2,Globex,free\n',
  '/status.md': 'status: idle\n',
};
for (const [p, t] of Object.entries(seed)) await api.write(docs.id, p, t);
note(`seeded team-docs with ${Object.keys(seed).length} docs via the file API`);

const [alice, bob, carol, dave] = await Promise.all([
  box('alice', 0, { [D]: { volume: 'team-docs' }, [M]: { volume: 'agent-memory' } }),
  box('bob', 1, { [D]: { volume: 'team-docs' }, [M]: { volume: 'agent-memory' } }),
  box('carol', 0, { [D]: { volume: 'team-docs' } }),
  box('dave', 1, { [D]: { volume: 'team-docs' } }),
]);
const all = [alice, bob, carol, dave];
note(`sandboxes: ${all.map((b) => `${b.name}@${b.host}`).join(', ')}`);
await converge('0 initial mount', all, D, 'team-docs');

// 1. different files at the same time
await Promise.all([
  write(alice, `${D}/docs/product-spec.md`, seed['/docs/product-spec.md'] + '- Conflict-free edits (alice)\n'),
  write(bob, `${D}/docs/roadmap.md`, seed['/docs/roadmap.md'] + '- Q1: per-user drives (bob)\n'),
  write(carol, `${D}/docs/ideas-carol.md`, '# Carol ideas\n- agent memory per user\n'),
  sh(dave, `printf '3,Initech,pro\\n' >> ${D}/data/customers.csv`),
]);
await Promise.all(all.map((b) => sh(b, 'sync')));
await converge('1 four sandboxes edit four different files', all, D, 'team-docs');

// 2. two sandboxes, same file, same moment
await Promise.all([
  write(alice, `${D}/docs/meeting-notes.md`, seed['/docs/meeting-notes.md'] + '- alice: ship drive mode\n'),
  write(bob, `${D}/docs/meeting-notes.md`, seed['/docs/meeting-notes.md'] + '- bob: add auto-merge next\n'),
]);
await Promise.all([sh(alice, 'sync'), sh(bob, 'sync')]);
const t2 = await converge('2 alice and bob rewrite meeting-notes.md at once', all, D, 'team-docs');
note(`   meeting notes as dave sees them:\n${await sh(dave, `cd ${D}/docs && for f in meeting*; do echo "--- $f"; cat "$f"; done`)}`);

// 3. edit vs delete
await Promise.all([
  sh(carol, `rm ${D}/docs/roadmap.md && sync`),
  sh(dave, `printf -- '- Q2: billing (dave)\\n' >> ${D}/docs/roadmap.md && sync`),
]);
await converge('3 carol deletes roadmap.md while dave edits it', all, D, 'team-docs');
note(`   roadmap.md exists: ${await sh(alice, `test -e ${D}/docs/roadmap.md && echo yes || echo no`)}`);

// 4. rename while someone edits the old name
await Promise.all([
  sh(alice, `mv ${D}/docs/ideas-carol.md ${D}/docs/ideas.md && sync`),
  sh(carol, `printf -- '- shared prompts library\\n' >> ${D}/docs/ideas-carol.md && sync`),
]);
await converge('4 alice renames ideas-carol.md while carol edits it', all, D, 'team-docs');
note(`   ideas files: ${await sh(bob, `ls ${D}/docs | grep -i idea | tr '\\n' ' '`)}`);

// 5. file vs folder
await Promise.all([
  sh(bob, `printf 'q3 summary\\n' > ${D}/reports && sync`),
  sh(dave, `mkdir -p ${D}/reports && printf 'q3 detail\\n' > ${D}/reports/q3.md && sync`),
]);
await converge('5 bob creates reports as a file, dave as a folder', all, D, 'team-docs');
note(`   reports: ${await sh(carol, `ls -la ${D} | grep -i report | awk '{print $1, $NF}' | tr '\\n' ';'`)}`);

// 6. everyone hammers shared files for 60 s; every write carries a unique token
// Appends go to files nobody rewrites whole; status.md is the one every
// writer overwrites, so an append to it could rightly be replaced.
const HOT = ['docs/product-spec.md', 'data/customers.csv', 'docs/meeting-notes.md'];
const tokens: { tok: string; kind: 'append' | 'new' | 'overwrite'; at: number; who: string }[] = [];
const hammer = async (b: Box) => {
  const end = Date.now() + 60_000;
  let n = 0;
  while (Date.now() < end) {
    const tok = `${b.name}-${n++}`;
    const r = Math.random();
    const kind = r < 0.5 ? 'append' : r < 0.8 ? 'new' : 'overwrite';
    const ok = kind === 'append' ? (await sh(b, `printf '%s\\n' ${q(tok)} >> ${D}/${HOT[Math.floor(Math.random() * HOT.length)]}`, true), true)
      : kind === 'new' ? await write(b, `${D}/work/${b.name}/${tok}.md`, `note ${tok}\n`).then(() => true, () => false)
      : await write(b, `${D}/status.md`, `status: ${tok}\n`).then(() => true, () => false);
    if (ok) tokens.push({ tok, kind, at: Date.now(), who: b.name });
    if (Math.random() < 0.3) await sh(b, 'sync', true);
    await sleep(300 + Math.random() * 1500);
  }
};
log('6 hammering for 60 s…');
await Promise.all(all.map(hammer));
await Promise.all(all.map((b) => sh(b, 'sync')));
const t6 = await converge('6 four sandboxes hammer shared files for 60 s', all, D, 'team-docs', 120_000);
const blob = (await Promise.all(Object.keys(t6.volume).map((p) => api.readText('team-docs', '/' + p)))).join('\n');
// An overwrite of status.md is meant to be replaced by a later one; only the
// last per writer has to survive. Appends and new files must all survive.
const lastOverwrite = new Map<string, string>();
for (const t of tokens) if (t.kind === 'overwrite') lastOverwrite.set(t.who, t.tok);
const must = tokens.filter((t) => t.kind !== 'overwrite');
const lost = must.filter((t) => !blob.includes(t.tok));
const byKind = (k: string) => tokens.filter((t) => t.kind === k).length;
note(`   ${tokens.length} writes (${byKind('append')} appends to shared files, ${byKind('new')} new files, ${byKind('overwrite')} overwrites of status.md)`);
note(`   appends + new files lost: ${lost.length}${lost.length ? ' (' + lost.slice(0, 10).map((t) => `${t.tok}:${t.kind}`).join(', ') + ')' : ''}; conflict copies: ${Object.keys(t6.volume).filter((f) => f.includes('(conflict')).length}`);
note(`   each writer's last status.md overwrite kept: ${[...lastOverwrite.values()].filter((t) => blob.includes(t)).length} of ${lastOverwrite.size} (the rest were overwritten later by another writer, as intended)`);

// agent memory on its own volume
await Promise.all([
  write(alice, `${M}/alice/preferences.md`, '# Alice memory\n- prefers short answers\n'),
  write(bob, `${M}/bob/preferences.md`, '# Bob memory\n- writes Go\n'),
]);
await Promise.all([sh(alice, 'sync'), sh(bob, 'sync')]);
await converge('7 agent-memory: two agents each keep their own notes', [alice, bob], M, 'agent-memory');

// 8. live: gentle activity to watch in the dashboard
note(`8 live for ${LIVE_MIN} min: each sandbox appends to its journal every ~10 s and updates status.md now and then`);
await Promise.all(all.map((b) => api.startProcess(b.id,
  `end=$(( $(date +%s) + ${LIVE_MIN * 60} )); i=0; while [ $(date +%s) -lt $end ]; do i=$((i+1)); mkdir -p ${D}/journal; ` +
  `echo "$(date -u +%H:%M:%S) ${b.name} step $i" >> ${D}/journal/${b.name}.log; ` +
  `if [ $((i % 6)) -eq 0 ]; then echo "status: ${b.name} step $i at $(date -u +%H:%M:%S)" > ${D}/status.md; fi; sleep 10; done`)));

console.log('\n==== findings ====\n' + findings.join('\n'));
console.log(`\nsandboxes (left running): ${all.map((b) => `${b.name}=${b.id}`).join(' ')}`);
