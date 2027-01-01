// An app's log file on its VM's disk: trimmed while the app writes to it, never
// at the price of a line or of a byte's position. The apps are the rig's, over a
// real Postgres; their VMs are containers, asked with `docker exec` for what the
// guest agent is asked for.
//
// Needs Docker. In CI it fails without; elsewhere it skips.
// Run: DATABASE_URL=<a migrated test database> bun test src/apps/logTrim.int.test.ts
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, setSystemTime, spyOn, test } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import type { ReadinessProxyRow } from '../invmAgent';
import { APP_LOG } from '../sandboxLogs';
import { Rig } from './testRig';

setDefaultTimeout(120_000);
const DEBIAN = 'mirror.gcr.io/library/debian:trixie-slim', ALPINE = 'mirror.gcr.io/library/alpine:3.23';
const MIB = 1024 * 1024;

const sh = async (cmd: string[]) => {
  const p = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exit_code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: true, exit_code, stdout, stderr };
};
async function missing(): Promise<string | null> {
  if (!Bun.which('docker')) return 'no docker';
  for (const image of [DEBIAN, ALPINE]) {
    for (let left = 3; (await sh(['docker', 'image', 'inspect', image])).exit_code; left--) {
      if (!left) return `cannot pull ${image}`;
      await sh(['docker', 'pull', '-q', image]);
    }
  }
  return null;
}
const why = DB_READY ? await missing() : null;
if (why && process.env.CI) throw new Error(`app log files: ${why}`);
const vmTest = why ? (name: string, _fn: () => Promise<void>) => test.skip(`SKIP: ${why}: ${name}`, () => {}) : dbTest;

// The guest agent, by VM: a container, or one that answers as the test says.
type Said = { ok: boolean; size?: number; exit_code?: number };
const containers = new Map<string, string>(), stats = new Map<string, () => Promise<Said>>();
let asked: string[] = [], punches: string[] = [];
/** Where each VM asked was said to be. */
let hosts: [string, ReadinessProxyRow | undefined][] = [];
/** What happens in the VM just before a line of the command. */
let meanwhile: { line: string; run: string } | null = null;
const agent = { ...(await import('../invmAgent')) };
mock.module('../invmAgent', () => ({ ...agent,
  upkeepInvm: async (id: string, op: { op: string; path: string; cmd: string[] }, _ms: number, host?: ReadinessProxyRow): Promise<Said> => {
    hosts.push([id, host]);
    if (op.op === 'exec') {
      punches.push(id);
      const cmd = op.cmd.map((a) => (meanwhile ? a.replace(meanwhile.line, () => `${meanwhile!.run}\n${meanwhile!.line}`) : a));
      return containers.has(id) ? sh(['docker', 'exec', containers.get(id)!, ...cmd]) : { ok: true, exit_code: 0 };
    }
    asked.push(id);
    const said = stats.get(id);
    if (said) return said();
    const r = await sh(['docker', 'exec', containers.get(id)!, 'stat', '-L', '-c', '%s', op.path]);
    return r.exit_code ? { ok: false } : { ok: true, size: Number(r.stdout) };
  },
  execInvm: (id: string, cmd: string[]) => sh(['docker', 'exec', containers.get(id)!, ...cmd]),
}));
// The regions this control plane has: null = all.
let mine: string[] | null = null;
const regions = { ...(await import('../regions')) };
mock.module('../regions', () => ({ ...regions, myDatacenters: () => mine }));

const pg = intPg(4);
const rig = new Rig(pg);
const { LOG_TRIM, logTrimTick, underWay } = await import('./logTrim');
/** A tick, and every look and trim it leads to. */
const pass = async (isLeader?: () => boolean) => { await logTrimTick(isLeader); while (underWay.size) await Promise.all(underWay); };

beforeAll(async () => {
  if (!DB_READY || why) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  // Every pass looks at every VM, however long `docker exec` took.
  Object.assign(LOG_TRIM, { rest: 0, maxBytes: 16 * MIB, keepBytes: 8 * MIB });
});
afterEach(async () => {
  // First of all: the app of a test that is over writes on for as long as its container is there.
  if (containers.size) await sh(['docker', 'rm', '-f', ...containers.values()]);
  containers.clear();
  for (const id of made.splice(0)) { await rig.call('DELETE', `/${id}`); await rig.settled(id); }
});
afterAll(async () => {
  if (DB_READY && !why) await rig.down();
  await pg.end();
});

const made: string[] = [];
const live = async () => {
  const a = await rig.create('web:1', 'x'), d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  await rig.settled(a.id);
  made.push(a.id);
  return { app: a.id, id: d.sandbox_id as string };
};

// Lines of 100 bytes that count up from 0, about 40 MB/s, through one file held open. /hold pauses it. After 1 GB, many
// times what a test waits for, it writes no more: nobody trims the log of a test that was killed.
const APP = `n=0; while :; do while [ -e /hold ]; do touch /held; sleep .05; done; rm -f /held
if [ $n -ge 10000000 ]; then sleep .05; continue; fi
awk -v s=$n 'BEGIN { for (i = s; i < s + 40000; i++) printf "%099d\\n", i }'; n=$((n + 40000)); sleep .05; done`;

let ran = 0;
class Vm {
  constructor(readonly app: string, readonly id: string, readonly c: string) {}
  static async live(image: string): Promise<Vm> {
    const { app, id } = await live(), c = `log-trim-${process.pid}-${ran++}`;
    containers.set(id, c);
    // A little longer than a test can take, and then it is gone by itself: a test that was killed ends nothing.
    expect((await sh(['docker', 'run', '-d', '--rm', '--name', c, '--network', 'none', image, 'sleep', '150'])).exit_code).toBe(0);
    return new Vm(app, id, c);
  }
  async in(script: string): Promise<string> {
    const r = await sh(['docker', 'exec', this.c, 'sh', '-c', script]);
    if (r.exit_code) throw new Error(`${script}: ${r.stderr}`);
    return r.stdout.trim();
  }
  /** As the VM's init starts it (infra/scripts/template-from-docker.sh), or an app that opens the file itself. */
  boot(redirect: '>' | '>>') { return sh(['docker', 'exec', '-d', this.c, 'sh', '-c', `exec ${redirect}${APP_LOG}; ${APP}`]); }
  /** Everything in the container but its `sleep`, and the VM's start with it. */
  async stop() {
    await sh(['docker', 'restart', '-t', '0', this.c]);
    await pg`UPDATE sandboxes SET started_at = now() WHERE id = ${this.id}`;
  }
  /**
   * What is in a file, and whether all of it is on disk. Not how many blocks that takes: a disk whose free room is in
   * pieces adds one of its own after the file was written.
   */
  async content(path: string) {
    const [sum, size, blocks] = (await this.in(`sha256sum <${path} | cut -c 1-64; stat -L -c '%s %b' ${path}`)).split(/\s+/);
    return { sum, whole: Number(blocks) * 512 >= Number(size) };
  }
  async size() { const [size, blocks] = (await this.in(`stat -c '%s %b' ${APP_LOG}`)).split(' ').map(Number); return { size: size!, disk: blocks! * 512 }; }
  async grown(to: number) { await rig.until(`the log to reach ${to}`, async () => (await this.size()).size >= to, 60_000); }
  hold() { return this.in('touch /hold; while [ ! -e /held ]; do sleep .05; done'); }
  /**
   * What is on disk is whole: every line from the first after the hole to the last there is, each where its number says.
   * awk reads the hole as part of the first, broken line. Answers how many lines there are.
   */
  async whole(): Promise<number> {
    const { size } = await this.size(), last = size / 100 - 1;
    const kept = await this.in(`tr -d '\\000' <${APP_LOG} | awk 'NR == 2 { w = $1 + 0 } NR > 1 { if ($1 + 0 != w) { print "at line " NR ": " $1 " for " w; exit 1 } w++; n++ } END { print n, w - 1 }'`);
    const [lines, end] = kept.split(' ').map(Number);
    expect(end).toBe(last);
    const mid = last - Math.floor(lines! / 2);
    expect(Number(await this.in(`tail -c +${mid * 100 + 1} ${APP_LOG} | head -c 100`))).toBe(mid);
    return lines!;
  }
  logs = async (n: number) => (await rig.call('GET', `/${this.app}/logs?lines=${n}`)).body;
}

for (const redirect of ['>', '>>'] as const) {
  vmTest(`two trims and a cold boot under an app writing through ${redirect}: no line lost, none moved`, async () => {
    const vm = await Vm.live(DEBIAN);
    const activity = async () => (await pg`SELECT last_activity_at FROM sandboxes WHERE id = ${vm.id}`)[0]!.last_activity_at;
    const before = await activity();
    await vm.boot(redirect);
    let past = 0;
    const trimmed = async (at: number) => {
      await vm.grown(at);
      punches = [];
      await pass();
      expect(punches).toEqual([vm.id]);
      await vm.hold();
      const { size, disk } = await vm.size();
      expect(size).toBeGreaterThan(at);
      // What is kept, and what the app wrote while it was trimmed and until it paused.
      expect(disk).toBeLessThan(size - at + LOG_TRIM.keepBytes + 8 * MIB);
      expect(await vm.whole()).toBeGreaterThan(LOG_TRIM.keepBytes / 100 - 2);
      expect(size).toBeGreaterThan(past);
      past = size;
      const { logs, exit_code } = await vm.logs(3);
      expect([logs.split('\n').map(Number), exit_code]).toEqual([[size / 100 - 3, size / 100 - 2, size / 100 - 1, 0], 0]);
      await vm.in('rm -f /hold');
    };
    await trimmed(20 * MIB);
    await trimmed(48 * MIB);

    await vm.stop();
    if (redirect === '>>') await vm.in(`: >${APP_LOG}`); // the VM's init opens it with > at every boot
    await vm.in('rm -f /held; touch /hold');
    await vm.boot(redirect);
    await vm.hold();
    await vm.in('rm /hold; while [ -e /held ]; do sleep .01; done'); // a few MiB, and it pauses again
    await vm.hold();
    punches = [];
    await pass();
    expect(punches).toEqual([vm.id]); // asked which file it is now
    const fresh = await vm.size();
    expect(fresh.disk).toBeGreaterThanOrEqual(fresh.size); // the hole of the file before is not this one's
    expect((await vm.logs(2000)).logs.split('\n')).toHaveLength(2001);
    await vm.in('rm -f /hold');
    past = 0;
    await trimmed(20 * MIB);
    expect(await activity()).toEqual(before);
  });
}

// Alpine as it comes: a template made of it gets util-linux, whose `fallocate` can.
vmTest('an image that cannot punch holes: its file stays as it is, and it is not asked again at every look', async () => {
  const vm = await Vm.live(ALPINE);
  await vm.boot('>');
  await vm.grown(20 * MIB);
  punches = [];
  await pass(); await pass();
  expect(punches).toEqual([vm.id]);
  await vm.hold();
  const { size, disk } = await vm.size();
  expect(disk).toBeGreaterThanOrEqual(size);
  expect(await vm.whole()).toBe(size / 100 - 1);
  expect((await vm.logs(1)).logs).toBe(`${String(size / 100 - 1).padStart(99, '0')}\n`);
});

vmTest('a link in its place, or a file with another name as well, is left alone', async () => {
  for (const put of [`ln -sf /data ${APP_LOG}`, `ln -f /data ${APP_LOG}`]) {
    const vm = await Vm.live(DEBIAN);
    await vm.in(`head -c ${20 * MIB} /dev/urandom >/data; ${put}`);
    const { sum } = await vm.content('/data');
    punches = [];
    await pass(); await pass();
    expect(punches).toEqual([vm.id]);
    expect(await vm.content('/data')).toEqual({ sum, whole: true });
  }
});

// The owner rotates the log while it is trimmed: just before one of the command's lines, 20 MiB is moved away and
// another file is in its place: one too short to be due for a trim, or a link to one of the owner's that is long enough.
for (const line of ['exec 3<', 'f=/proc', '[ "$(stat', '[ "$n"']) {
  for (const put of ['mv', 'ln -s']) {
    vmTest(`a log rotated before \`${line}\`, by ${put}: the file in its place keeps every byte`, async () => {
      const vm = await Vm.live(DEBIAN);
      await vm.in(`head -c ${20 * MIB} /dev/urandom >${APP_LOG}; head -c ${(put === 'mv' ? 10 : 24) * MIB} /dev/urandom >/new`);
      const { sum } = await vm.content('/new');
      punches = [];
      meanwhile = { line, run: `mv ${APP_LOG} /old; ${put} /new ${APP_LOG}` };
      try { await pass(); } finally { meanwhile = null; }
      expect(punches).toEqual([vm.id]);
      await vm.in('test -e /old');
      expect(await vm.content(APP_LOG)).toEqual({ sum, whole: true });
    });
  }
}

vmTest('a log replaced on the same boot by a longer one: what was trimmed of the one before says nothing of it', async () => {
  const vm = await Vm.live(DEBIAN);
  await vm.in(`head -c ${20 * MIB} /dev/urandom >${APP_LOG}`);
  await pass();
  expect((await vm.size()).disk).toBeLessThan(9 * MIB);
  // Longer than the one before, and by less than a trim is due for.
  await vm.in(`head -c ${26 * MIB} /dev/urandom >/new; tail -c ${LOG_TRIM.keepBytes} /new | sha256sum >/kept; mv /new ${APP_LOG}`);
  await pass();
  const { size, disk } = await vm.size();
  expect(size).toBe(26 * MIB);
  expect(disk).toBeLessThan(9 * MIB);
  expect(await vm.in(`tail -c ${LOG_TRIM.keepBytes} ${APP_LOG} | sha256sum`)).toBe(await vm.in('cat /kept'));
});

vmTest('an app that moves or deletes its log and writes on is counted and named, until its VM starts again', async () => {
  const [rotates, moves, deletes, well] = [await Vm.live(DEBIAN), await Vm.live(DEBIAN), await Vm.live(DEBIAN), await Vm.live(DEBIAN)];
  const said = spyOn(console, 'log');
  const line = async () => {
    said.mockClear();
    setSystemTime(Date.now() + 3600_000);
    await pass();
    return said.mock.calls.flat().find((l) => String(l).startsWith('[apps] logs: ')) as string;
  };
  try {
    await pass(); await pass();
    expect(await line()).toContain(', 0 had their log moved or deleted'); // none has one yet
    for (const v of [rotates, moves, deletes, well]) await v.in(`echo one >${APP_LOG}`);
    await pass(); await pass();
    expect(await line()).toContain(', 0 had their log moved or deleted');
    await rotates.in(`mv ${APP_LOG} /old; : >${APP_LOG}`); // a shorter one shows at the next look
    await pass();
    expect(await line()).toContain(', 1 had their log moved or deleted');
    await moves.in(`mv ${APP_LOG} /old; seq 1 100 >${APP_LOG}`); // a longer one at the next check
    await deletes.in(`rm ${APP_LOG}`);
    await well.in(`: >${APP_LOG}`); // started over, and still the one the app writes to
    await pass();
    setSystemTime(Date.now() + LOG_TRIM.checkMs);
    await pass();
    const named = await line();
    expect(named).toContain(', 3 had their log moved or deleted');
    for (const [v, is] of [[rotates, true], [moves, true], [deletes, true], [well, false]] as const) expect(named.includes(v.id)).toBe(is);
    for (const v of [rotates, moves, deletes]) { await v.stop(); await v.in(`echo one >${APP_LOG}`); }
    await pass(); await pass();
    expect(await line()).toContain(', 0 had their log moved or deleted');
  } finally { said.mockRestore(); setSystemTime(); }
});

vmTest('only the VMs of this control plane\'s regions are asked', async () => {
  const [here, elsewhere, unsaid] = [await live(), await live(), await live()];
  for (const [vm, region] of [[here, 'fra-1'], [elsewhere, 'ash-1'], [unsaid, null]] as const) {
    stats.set(vm.id, async () => ({ ok: true, size: 1 }));
    await pg`UPDATE sandboxes SET region = ${region} WHERE id = ${vm.id}`;
  }
  mine = ['fra-1'];
  try { asked = []; hosts = []; await pass(); } finally { mine = null; }
  expect(asked.sort()).toEqual([here.id, unsaid.id].sort());
  const [host] = await pg`SELECT public_ip, internal_ip, region, proxy_via FROM hosts WHERE id = ${rig.host}`;
  expect(hosts).toHaveLength(4); // a look and an opening of each; none has to look up where its VM is
  for (const [, at] of hosts) expect([at, typeof at?.host_alive]).toMatchObject([host, 'boolean']);
});

vmTest('a VM that hangs is asked less often, one that lies is asked for no more, and one that is not running is not asked', async () => {
  const [hangs, lies, asleep, well] = [await live(), await live(), await live(), await live()];
  stats.set(hangs.id, async () => { await Bun.sleep(300); throw new Error('timeout'); });
  stats.set(lies.id, async () => ({ ok: true, size: 'a lot' as unknown as number }));
  stats.set(asleep.id, async () => ({ ok: true, size: 0 }));
  stats.set(well.id, async () => ({ ok: true, size: 100 }));
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${asleep.id}`;
  asked = []; punches = [];
  LOG_TRIM.rest = 20;
  await pass(() => false);
  expect(asked).toEqual([]); // another control plane leads
  for (let i = 0; i < 4; i++) { await pass(); await Bun.sleep(100); }
  const times = (v: { id: string }) => asked.filter((id) => id === v.id).length;
  expect([hangs, asleep, lies, well].map(times)).toEqual([2, 0, 4, 4]); // to fail once can happen to any
  expect(punches).not.toContain(lies.id);
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${asleep.id}`)[0]!.state).toBe('stopped');
  // Absurdly long, and longer at every look: one command a look, no more.
  let n = 1;
  punches = [];
  stats.set(lies.id, async () => ({ ok: true, size: 1e12 * n++ }));
  for (let i = 0; i < 2; i++) await pass();
  expect(punches.filter((id) => id === lies.id)).toHaveLength(2);
  LOG_TRIM.rest = 0;
});

vmTest('each hour one line says how much the apps printed', async () => {
  const [much, little] = [await live(), await live()];
  let n = 1;
  stats.set(much.id, async () => ({ ok: true, size: 100 * MIB * n++ }));
  stats.set(little.id, async () => ({ ok: true, size: 5 }));
  const said = spyOn(console, 'log');
  try {
    await pass();
    setSystemTime(Date.now() + 3600_000);
    await pass(); // what was printed before goes into this one
    said.mockClear(); n = 1;
    await pass(); await pass(); await pass();
    setSystemTime(Date.now() + 3600_000);
    await pass();
    const lines = said.mock.calls.flat().filter((l) => String(l).startsWith('[apps] logs: '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`300 MiB printed in the last hour (most: ${much.app} 300)`);
  } finally { said.mockRestore(); setSystemTime(); }
});
