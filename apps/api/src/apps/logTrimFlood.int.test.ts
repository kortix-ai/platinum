// An app that was quiet and then prints without end, on a small disk, under the real schedule and its real timings. Its
// VM is a container; the app takes note itself of how much of the disk its log has, five times a second, and of every
// write that failed. No database: the list of VMs is stood in for.
//
// Its log is in memory, 380 MiB in all and never more than DISK_MIB at once.
//
// Needs Docker. In CI it fails without; elsewhere it skips. Takes about 45 s.
// Run: bun test src/apps/logTrimFlood.int.test.ts
import { afterAll, expect, mock, test } from 'bun:test';
import { APP_LOG } from '../sandboxLogs';

const IMAGE = 'mirror.gcr.io/library/debian:trixie-slim', MIB = 1024 * 1024, C = `log-flood-${process.pid}`;
const DISK_MIB = 184, MIB_PER_S = 10, FLOOD_S = 30;
const sh = async (cmd: string[]) => {
  const p = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exit_code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: true, exit_code, stdout, stderr };
};
const vm = (script: string) => sh(['docker', 'exec', C, 'sh', '-c', script]);
async function missing(): Promise<string | null> {
  if (!Bun.which('docker')) return 'no docker';
  for (let left = 3; (await sh(['docker', 'image', 'inspect', IMAGE])).exit_code; left--) {
    if (!left) return `cannot pull ${IMAGE}`;
    await sh(['docker', 'pull', '-q', IMAGE]);
  }
  return null;
}
const why = await missing();
if (why && process.env.CI) throw new Error(`app log files: ${why}`);

mock.module('../db/client', () => ({ db: { execute: async () => [{ id: 'sbx_flood', app: 'app_flood', startedAt: '1' }] }, sql: {}, url: '' }));
const agent = { ...(await import('../invmAgent')) };
mock.module('../invmAgent', () => ({ ...agent, upkeepInvm: async (_: string, op: { op: string; path: string; cmd: string[] }) => {
  if (op.op === 'exec') return sh(['docker', 'exec', C, ...op.cmd]);
  const r = await sh(['docker', 'exec', C, 'stat', '-L', '-c', '%s', op.path]);
  return r.exit_code ? { ok: false } : { ok: true, size: Number(r.stdout) };
} }));
const { K, __setConfigValueForTest } = await import('../config');
const { startAppLogTrim } = await import('./logTrim');
let leads = true;
afterAll(async () => { leads = false; __setConfigValueForTest(K.APPS_ENABLED, undefined); if (!why) await sh(['docker', 'rm', '-f', C]); });

// 80 MiB at once, which is more than a log may have. That they are given back says when a look at the file was: the
// flood begins 3 s after, as far from the next one as it can be.
const APP = `sub nap { select undef, undef, undef, $_[0] }
sub now { open my $f, '<', '/proc/uptime'; (split ' ', <$f>)[0] }
my ($n, $failed, $peak) = (0, 0, 0);
sub mib { my $b = join '', map { sprintf "%099d\\n", $n++ } 1 .. 10486; my $w = syswrite STDOUT, $b; $failed++ if !defined $w || $w != length $b }
sub disk { (stat "${APP_LOG}")[12] / 2048 }
sub note { open my $f, '>', "/tmp/$_[0]"; print $f $_[1] }
mib() for 1 .. 80; note('ready', '');
nap(.1) while disk() > 64;
nap(3);
my $t0 = now(); my $i = 0;
while ((my $s = now() - $t0) < ${FLOOD_S}) {
  while ($i < $s * ${MIB_PER_S}) { mib(); $i++; }
  my $d = disk(); $peak = $d if $d > $peak; nap(.02);
}
note('said.new', "$peak $failed $i $n"); rename '/tmp/said.new', '/tmp/said'; sleep 600;`;

(why ? test.skip : test)('an app that floods from one moment to the next fills no disk, and none of its writes fails', async () => {
  // A little longer than this can take, and then it is gone by itself: a test that was killed ends nothing.
  expect((await sh(['docker', 'run', '-d', '--rm', '--name', C, '--network', 'none', '--tmpfs', `/var/log:size=${DISK_MIB}m`, IMAGE, 'sleep', '150'])).exit_code).toBe(0);
  await sh(['docker', 'exec', '-d', C, 'sh', '-c', `exec perl -e '${APP.replaceAll("'", "'\\''")}' >${APP_LOG}`]);
  for (let left = 200; (await vm('test -e /tmp/ready')).exit_code; await Bun.sleep(100)) if (!left--) throw new Error('the app never wrote');
  __setConfigValueForTest(K.APPS_ENABLED, true);
  startAppLogTrim(() => leads);
  let said = '';
  for (const until = Date.now() + 100_000; !said && Date.now() < until;) { await Bun.sleep(500); said = (await vm('cat /tmp/said 2>/dev/null')).stdout; }
  const [peak, failed, printed, lines] = said.split(' ').map(Number);
  console.log(`[app log flood] ${printed} MiB in ${FLOOD_S} s on a disk of ${DISK_MIB} MiB: at most ${Math.round(peak!)} MiB of it used, ${failed} writes failed`);
  expect(failed).toBe(0);
  expect(printed).toBeGreaterThan(MIB_PER_S * FLOOD_S * 0.8);
  expect(peak).toBeLessThan(32 + 10.8 * MIB_PER_S); // what a trim keeps, 10 s of the flood, and what one takes
  expect((await vm(`tail -n 1 ${APP_LOG}`)).stdout).toBe(`${String(lines! - 1).padStart(99, '0')}\n`);
  expect(Number((await vm(`stat -c %s ${APP_LOG}`)).stdout)).toBe(lines! * 100);
}, 130_000);
