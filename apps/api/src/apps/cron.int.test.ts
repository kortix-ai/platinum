// Cron jobs over the real routes and a real Postgres (apps/testRig.ts says what stands in for a host). What the VM does
// with the command is stood in for here. Run: bun test src/apps/cron.int.test.ts
// Volumes need object storage configured (config.ts volumesAvailable); nothing here reaches it.
process.env.PT_S3_BUCKET ||= 'apps-cron-test';
process.env.PT_S3_ENDPOINT ||= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ||= 'test';
process.env.PT_S3_SECRET_KEY ||= 'test';
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, setSystemTime } from 'bun:test';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(90_000);
const pg = intPg(4), rig = new Rig(pg);
let cron: typeof import('./cron');
type End = { lost: string } | { exitCode: number; timedOut: boolean; output: string };
/** What the command of a job does: how it ended, or null while it runs. */
let plan: () => End | null = () => ({ exitCode: 0, timedOut: false, output: 'sent 3 mails\n' });
let sent: { sandboxId: string; cmd: string[]; timeoutMs: number }[] = [];
let names: string[] = [];
/** The commands a VM has under the names they were sent with, for who did not hear so. */
const inVm = new Map<string, string>();
let startCmd: (id: string) => Promise<string> = async () => 'p1';
/** What every delete of a VM is answered, if not done. */
let refuses: string | null = null;
/** The VM's part, as the tests say. */
const standIn = () => cron.__setCronPlatformForTests({
  startCmd: async (sandboxId, cmd, timeoutMs, name) => { sent.push({ sandboxId, cmd, timeoutMs }); names.push(name!); return startCmd(sandboxId); },
  findCmd: async (_, name) => inVm.get(name) ?? null,
  cmdEnd: async () => plan(),
  deleteVm: async (...of) => { if (refuses) throw new Error(refuses); return (await import('./platform')).platform.deleteVm(...of); },
});
const TUNED = { pollMs: 40, closeMs: 30_000, everyMs: 5_000, leaseMs: 60_000, lateMs: 300_000, bootMaxMs: 600_000, graceMs: 120_000, keepRuns: 50, perProcess: 50, perProcessEnding: 25, batch: 50, perPass: 500, putOffMs: 30_000, stuckMs: 600_000, stuckEveryMs: 60_000 };

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  cron = await import('./cron');
  const { TUNING } = await import('./worker');
  (await import('./platform')).CMD.arrivesMs = 400;
  Object.assign(TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500 });
  Object.assign(cron.CRON, TUNED);
  standIn();
});
afterEach(() => {
  plan = () => ({ exitCode: 0, timedOut: false, output: 'sent 3 mails\n' });
  startCmd = async () => 'p1';
  setSystemTime(); sent = []; names = []; inVm.clear(); refuses = null; rig.holdBoots = false; rig.holdDeletes = false;
  if (DB_READY) Object.assign(cron.CRON, TUNED);
});
afterAll(async () => {
  if (DB_READY) { cron.__setCronPlatformForTests(null); await pg`DELETE FROM app_cron_runs WHERE org_id = ${rig.org}`; await pg`DELETE FROM app_crons WHERE org_id = ${rig.org}`; await rig.down(); }
  await pg.end();
});

const CMD = ['node', 'mail.js', 'it is $HOME'];
/** A live app with a job that is due since `ago` ms. */
async function live(extra: Record<string, unknown> = {}): Promise<{ id: string; d: string; vm: string }> {
  const a = await rig.create('nginx:1', 'v1', extra);
  expect((await rig.ended(a.d)).status).toBe('live');
  return { id: a.id, d: a.d, vm: (await rig.app(a.id)).current_sandbox_id };
}
async function job(appId: string, o: { ago?: number; schedule?: string; timeoutS?: number; command?: string[] } = {}): Promise<string> {
  const id = `crn_${ulid()}`;
  await pg`INSERT INTO app_crons (id, app_id, org_id, name, schedule, command, timeout_s, next_run_at)
    VALUES (${id}, ${appId}, ${rig.org}, ${id}, ${o.schedule ?? '0 0 1 1 *'}, ${pg.json(o.command ?? CMD)}, ${o.timeoutS ?? 300}, now() - ${`${o.ago ?? 0} milliseconds`}::interval)`;
  return id;
}
const dueAgain = (id: string, ago = 0) => pg`UPDATE app_crons SET next_run_at = now() - ${`${ago} milliseconds`}::interval WHERE id = ${id}`;
const runs = (id: string): Promise<any[]> => pg`SELECT * FROM app_cron_runs WHERE cron_id = ${id} ORDER BY id`;
const next = async (id: string): Promise<Date | null> => (await pg`SELECT next_run_at FROM app_crons WHERE id = ${id}`)[0]!.next_run_at;
/** Start what is due, and let go of it once its command runs, as a control plane that is replaced does. */
const letGo = async (id: string) => {
  plan = () => null;
  await cron.startDue();
  const driving = cron.driveRuns();
  await rig.until('the command to run', async () => (await runs(id))[0].process === 'p1');
  cron.CRON.closeMs = 0;
  await driving;
  cron.CRON.closeMs = TUNED.closeMs;
};
/** One beat of the leader, to the end of every run it takes. */
const beat = async () => { await cron.startDue(); await cron.driveRuns(); };
const gone = async (vm: string) => (await pg`SELECT deleted_at, state FROM sandboxes WHERE id = ${vm}`)[0]!;
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

describe('a cron job', () => {
  dbTest('runs once in a VM of its own from the live release, which then ends; the app is left alone', async () => {
    const a = await live({ runtime_env: { RELEASE: { value: 'v1' }, TOKEN: { value: 's3cr3t-token-of-the-app', secret: true } } });
    plan = () => ({ exitCode: 0, timedOut: false, output: 'sent 3 mails with s3cr3t-token-of-the-app\n' });
    const id = await job(a.id, { schedule: '0 3 * * *', timeoutS: 40 });
    await beat();
    const [run, more] = await runs(id);
    expect(more).toBeUndefined();
    expect(run).toMatchObject({ status: 'succeeded', exit_code: 0, error: null, output: 'sent 3 mails with [REDACTED]\n', deployment_id: a.d, release: 1, look_at: null, times: 1 });
    expect(sent).toEqual([{ sandboxId: run.sandbox_id, cmd: CMD, timeoutMs: 40_000 }]);
    const [vm] = await pg`SELECT template_id, env_vars, metadata, state, deleted_at, extract(epoch FROM expires_at - created_at)::int AS ttl FROM sandboxes WHERE id = ${run.sandbox_id}`;
    expect(vm).toMatchObject({ template_id: (await rig.release(a.d)).template_id, state: 'deleted', metadata: { app_id: a.id, app_cron: id, platinum_app_id: a.id } });
    // It does not start the app beside the command, and does not outlive a runner that forgot it.
    expect((vm!.env_vars as any).PT_APP_CMD).toBe('true');
    expect(vm!.ttl).toBeGreaterThanOrEqual(935); expect(vm!.ttl).toBeLessThanOrEqual(945);
    expect((await rig.app(a.id)).current_sandbox_id).toBe(a.vm);
    expect((await gone(a.vm)).state).toBe('running');
    // Due again tomorrow at three, not now.
    expect((await next(id))!.getUTCHours()).toBe(3);
    await beat();
    expect((await runs(id)).length).toBe(1);
    await remove(a.id);
  });

  dbTest('says how a command ended that did not succeed', async () => {
    const a = await live();
    const ends: [End, object][] = [
      [{ exitCode: 3, timedOut: false, output: 'no such table\n' }, { status: 'failed', exit_code: 3, output: 'no such table\n', error: null }],
      [{ exitCode: 137, timedOut: true, output: 'still at it' }, { status: 'timed_out', exit_code: null, output: 'still at it', error: 'it was still running after 300 s' }],
      [{ lost: 'no such process' }, { status: 'failed', error: 'its VM started again while it ran: no such process' }],
    ];
    for (const [end, seen] of ends) {
      plan = () => end;
      const id = await job(a.id);
      await beat();
      expect((await runs(id))[0]).toMatchObject({ ...seen, look_at: null });
    }
    // More than is kept: the end of it.
    plan = () => ({ exitCode: 0, timedOut: false, output: `${'x'.repeat(200_000)}the end` });
    const long = await job(a.id);
    await beat();
    const [run] = await runs(long);
    expect(Buffer.byteLength(run.output)).toBe(16 * 1024);
    expect(run.output.endsWith('the end')).toBe(true);
    const { Refused } = await import('./platform');
    // One that could not be started, and one whose VM did not answer as it was sent. Neither is sent again.
    startCmd = async () => { throw new Refused('boot_failed', 'no such file'); };
    const none = await job(a.id);
    await beat();
    expect((await runs(none))[0]).toMatchObject({ status: 'failed', error: 'the command could not be started: no such file' });
    startCmd = async () => { throw new Error('timeout'); };
    const unknown = await job(a.id);
    sent = [];
    await beat(); await beat();
    expect((await runs(unknown))[0].error).toBe('its VM does not say that it got the command. It may have run');
    expect(sent.length).toBe(1);
    await remove(a.id);
  });

  dbTest('never two at once: what is due while one runs, or while its VM has not ended, is skipped and counted', async () => {
    const a = await live();
    const id = await job(a.id, { schedule: '* * * * *' });
    let over = false;
    plan = () => (over ? { exitCode: 0, timedOut: false, output: '' } : null);
    await cron.startDue();
    const running = cron.driveRuns();
    await rig.until('the command to be sent', async () => sent.length === 1);
    for (let i = 0; i < 3; i++) { await dueAgain(id); await cron.startDue(); }
    expect((await runs(id)).map((r) => [r.status, r.error, r.times])).toEqual([['running', null, 1], ['skipped', 'the run before it had not ended', 3]]);
    // It is over, and its host has not said that its VM ended: that one can still write.
    rig.holdDeletes = true;
    over = true;
    await rig.until('the run to be over', async () => (await runs(id))[0].status === 'succeeded');
    await dueAgain(id); await cron.startDue();
    expect((await runs(id)).at(-1)).toMatchObject({ status: 'skipped', error: 'the VM of the run before it had not ended', times: 1 });
    rig.holdDeletes = false;
    await running;
    await dueAgain(id); await beat();
    expect((await runs(id)).map((r) => r.status)).toEqual(['succeeded', 'skipped', 'skipped', 'succeeded']);
    expect(sent.length).toBe(2);
    await remove(a.id);
  });

  dbTest('what came due while nothing here ran is made up for once, or not at all', async () => {
    const a = await live();
    const late = await job(a.id, { schedule: '* * * * *', ago: 4 * 60_000 }), missed = await job(a.id, { schedule: '* * * * *', ago: 60 * 60_000 });
    await beat();
    expect((await runs(late)).map((r) => r.status)).toEqual(['succeeded']);
    expect((await runs(missed)).map((r) => [r.status, r.error])).toEqual([['missed', 'Platinum could not start it in time']]);
    for (const id of [late, missed]) expect((await next(id))!.getTime()).toBeGreaterThan(Date.now());
    await remove(a.id);
  });

  dbTest('a stopped app runs nothing: the run under way ends, and no row says so again and again', async () => {
    const a = await live();
    const id = await job(a.id);
    plan = () => null;
    await cron.startDue();
    const running = cron.driveRuns();
    await rig.until('the command to be sent', async () => sent.length === 1);
    expect((await rig.call('POST', `/${a.id}/stop`)).status).toBeLessThan(300);
    await running;
    const [run] = await runs(id);
    expect(run).toMatchObject({ status: 'cancelled', error: 'the app was stopped', look_at: null });
    expect((await gone(run.sandbox_id)).state).toBe('deleted');
    await dueAgain(id); await beat();
    expect((await runs(id)).length).toBe(1);
    expect((await next(id))!.getTime()).toBeGreaterThan(Date.now());
    await remove(a.id);
  });

  dbTest('an app that is stopped and started again before anybody looks does not let the old run go on; nor does a deleted one', async () => {
    const a = await live();
    const id = await job(a.id);
    await letGo(id);
    expect((await rig.call('POST', `/${a.id}/stop`)).status).toBeLessThan(300);
    expect((await runs(id))[0]).toMatchObject({ status: 'cancelled', error: 'the app was stopped' });
    expect((await runs(id))[0].look_at).not.toBeNull();
    await rig.until('the app to be down', async () => (await gone(a.vm)).state === 'stopped');
    expect((await rig.call('POST', `/${a.id}/start`)).status).toBeLessThan(300);
    await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${id}`;
    await cron.driveRuns();
    const [run] = await runs(id);
    expect(run).toMatchObject({ status: 'cancelled', look_at: null });
    expect((await gone(run.sandbox_id)).state).toBe('deleted');
    const other = await job(a.id);
    await letGo(other);
    await rig.call('DELETE', `/${a.id}`);
    expect((await runs(other))[0]).toMatchObject({ status: 'cancelled', error: 'the app was deleted' });
    await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${other}`;
    await cron.driveRuns();
    expect((await runs(other))[0].look_at).toBeNull();
    await rig.settled(a.id, 30_000);
  });

  dbTest('a run that was about to be admitted as the app was stopped is not: by its schedule, and asked for', async () => {
    const a = await live();
    const due = await job(a.id), asked = await job(a.id);
    await pg`UPDATE app_crons SET next_run_at = NULL WHERE id = ${asked}`;
    const waiting = (n: number) => rig.until(`${n} to wait for the app`, async () => Number((await pg`SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)[0]!.count) >= n);
    const held = await pg.reserve();
    let stop!: Promise<any>, started!: Promise<void>, ran!: Promise<any>;
    try {
      await held`BEGIN`;
      await held`SELECT pg_advisory_xact_lock(hashtext(${`app-deploy:${a.id}`}))`;
      stop = rig.call('POST', `/${a.id}/stop`);
      await waiting(1);
      // Both have read an app that runs.
      started = cron.startDue();
      ran = cron.runNow({ id: asked, appId: a.id, orgId: rig.org, createdBy: null } as any, { orgId: rig.org, role: 'org', apiKeyId: null } as any);
      await Promise.race([waiting(3), Bun.sleep(1_500)]);
      await held`COMMIT`;
    } finally { await held`ROLLBACK`.catch(() => {}); held.release(); }
    await stop; await started;
    expect(await ran).toEqual({ not: 'the app is stopped, or has no live release' });
    expect([...await runs(due), ...await runs(asked)].filter((r) => r.status === 'running')).toEqual([]);
    await cron.startDue();
    expect([(await runs(due)).length, (await runs(asked)).length]).toEqual([0, 0]);
    expect((await next(due))!.getTime()).toBeGreaterThan(Date.now());
    await remove(a.id);
  });

  dbTest('a deleted app takes its jobs along and ends the run under way; so does a deleted job', async () => {
    const a = await live();
    const id = await job(a.id), other = await job(a.id);
    plan = () => null;
    await cron.startDue();
    const running = cron.driveRuns();
    await rig.until('both commands to be sent', async () => sent.length === 2);
    await pg`DELETE FROM app_crons WHERE id = ${other}`;
    await rig.until('the deleted job to end', async () => (await runs(other))[0].look_at === null);
    expect((await runs(other))[0]).toMatchObject({ status: 'cancelled', error: 'the job was deleted' });
    expect((await runs(id))[0].status).toBe('running');
    await remove(a.id);
    await running;
    expect((await runs(id))[0]).toMatchObject({ status: 'cancelled', error: 'the app was deleted', look_at: null });
    expect((await pg`SELECT 1 FROM app_crons WHERE app_id = ${a.id}`).length).toBe(0);
    expect((await pg`SELECT 1 FROM sandboxes WHERE metadata->>'platinum_app_id' = ${a.id} AND deleted_at IS NULL`).length).toBe(0);
    // Nothing leads to their rows any more.
    await cron.sweepRuns();
    expect((await pg`SELECT 1 FROM app_cron_runs WHERE app_id = ${a.id}`).length).toBe(0);
  });

  dbTest('asks for credits as a deploy does, and starts nothing without', async () => {
    const a = await live();
    const id = await job(a.id);
    const { K, setConfig, resetConfig } = await import('../config');
    const [was] = await pg`SELECT balance_micros FROM credit_accounts WHERE org_id = ${rig.org}`;
    const vms = (await rig.vms()).length;
    await setConfig(K.BILLING_ENFORCED, true, 'apps-rig');
    try {
      await pg`UPDATE credit_accounts SET balance_micros = 0 WHERE org_id = ${rig.org}`;
      for (let i = 0; i < 2; i++) { await dueAgain(id); await beat(); }
      expect((await runs(id)).map((r) => [r.status, r.error, r.times])).toEqual([['skipped', 'insufficient credits: add some under Billing', 2]]);
      expect((await rig.vms()).length).toBe(vms);
    } finally {
      await pg`UPDATE credit_accounts SET balance_micros = ${was!.balance_micros} WHERE org_id = ${rig.org}`;
      await resetConfig(K.BILLING_ENFORCED, 'apps-rig');
    }
    await remove(a.id);
  });

  dbTest('a disk that one VM alone can write is not taken from the app', async () => {
    const a = await live();
    const vol = `vol_${ulid()}`;
    await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, fs_type) VALUES (${vol}, ${rig.org}, ${vol.toLowerCase().replace('_', '-')}, 1, 'available', 'vol', 'vold', 'block')`;
    await pg`UPDATE app_deployments SET config = jsonb_set(config, '{volumes}', ${pg.json({ '/data': { volume: vol } })}) WHERE id = ${a.d}`;
    const id = await job(a.id);
    await beat();
    expect((await runs(id)).map((r) => [r.status, r.error])).toEqual([['skipped', `volume ${vol} can be written by one VM only, and the app has it`]]);
    await pg`UPDATE app_deployments SET config = config - 'volumes' WHERE id = ${a.d}`;
    await remove(a.id);
    await pg`DELETE FROM volumes WHERE id = ${vol}`;
  });

  dbTest('another control plane goes on with a run, and one that died as it sent the command never sends it again', async () => {
    const a = await live();
    // Let go of while it runs: the next look finds how it ended.
    const id = await job(a.id);
    await letGo(id);
    const [held] = await runs(id);
    expect(held).toMatchObject({ status: 'running', process: 'p1' });
    plan = () => ({ exitCode: 0, timedOut: false, output: 'done\n' });
    await pg`UPDATE app_cron_runs SET look_at = now() WHERE id = ${held.id}`;
    await cron.driveRuns();
    expect((await runs(id))[0]).toMatchObject({ status: 'succeeded', output: 'done\n', sandbox_id: held.sandbox_id });
    expect(sent.length).toBe(1);
    // Died between saying that it sends it and hearing that it runs.
    const lost = await job(a.id);
    await letGo(lost);
    await pg`UPDATE app_cron_runs SET process = NULL, look_at = now() WHERE cron_id = ${lost}`;
    await cron.driveRuns();
    const [run] = await runs(lost);
    expect(run).toMatchObject({ status: 'failed', error: 'its VM does not say that it got the command. It may have run', look_at: null });
    expect(sent.length).toBe(2);
    expect((await gone(run.sandbox_id)).state).toBe('deleted');
    // The same, and the VM has it: found under its name, and followed to its end.
    const found = await job(a.id);
    await letGo(found);
    inVm.set(names.at(-1)!, 'p7');
    plan = () => ({ exitCode: 0, timedOut: false, output: 'found\n' });
    await pg`UPDATE app_cron_runs SET process = NULL, look_at = now() WHERE cron_id = ${found}`;
    await cron.driveRuns();
    expect((await runs(found))[0]).toMatchObject({ status: 'succeeded', process: 'p7', output: 'found\n' });
    expect(names).toEqual([...new Set(names)]);
    expect(sent.length).toBe(3);
    await remove(a.id);
  });

  dbTest('one VM however often it is asked for, and none for a run that is over', async () => {
    const a = await live();
    const id = await job(a.id);
    await cron.startDue();
    const [{ db }, { appCronRuns, apps, appDeployments }, { eq }, { appOfVm, platform, VmNotWanted }, { releaseConfig }] =
      await Promise.all([import('../db/client'), import('./schema'), import('drizzle-orm'), import('./platform'), import('./deploys')]);
    const [run] = await db.select().from(appCronRuns).where(eq(appCronRuns.cronId, id));
    const [app] = await db.select().from(apps).where(eq(apps.id, a.id)), [d] = await db.select().from(appDeployments).where(eq(appDeployments.id, a.d));
    const keys = async () => (await pg`SELECT count(*)::int AS n FROM sandbox_idempotency_keys WHERE org_id = ${rig.org}`)[0]!.n;
    const keysBefore = await keys(), make = () => platform.createCronVm(app!, d!, releaseConfig(d!, app!), run!);
    // Two at once, as of a control plane that was away and the one that took over; and one after them, as when the answer was lost.
    const asked = await Promise.allSettled([make(), make()]);
    const vm = asked.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))[0]!;
    expect(asked.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []))).toEqual([expect.any(VmNotWanted)]);
    await expect(make()).rejects.toBeInstanceOf(VmNotWanted);
    expect((await pg`SELECT sandbox_id FROM app_cron_runs WHERE id = ${run!.id}`)[0]!.sandbox_id).toBe(vm);
    expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${rig.org} AND metadata->>'app_cron' = ${id}`)[0]!.n).toBe(1);
    // The run itself is the record of it: no row is kept for a key.
    expect(await keys()).toBe(keysBefore);
    // A caller cannot make it another's: what it mounts, and who may wake it, are the app's to say.
    expect(await appOfVm({ id: vm, orgId: rig.org, templateId: d!.templateId })).toBe(a.id);
    const over = { ...run!, id: `crr_${ulid()}` };
    await pg`INSERT INTO app_cron_runs (id, cron_id, app_id, org_id, status, scheduled_at, timeout_s) VALUES (${over.id}, ${'crn_over' + over.id}, ${a.id}, ${rig.org}, 'cancelled', now(), 300)`;
    await expect(platform.createCronVm(app!, d!, releaseConfig(d!, app!), over)).rejects.toBeInstanceOf(VmNotWanted);
    await cron.driveRuns();
    await remove(a.id);
  });

  dbTest('leaves the audit log as it is, however often it runs; what a person does to its VM is written there', async () => {
    const a = await live();
    const id = await job(a.id);
    const { flushAudit } = await import('../audit');
    const log = async () => { await flushAudit(); return (await pg`SELECT id, action, resource_id FROM audit_events WHERE org_id = ${rig.org} ORDER BY id`).map((e) => ({ ...e })); };
    const before = await log();
    for (let i = 0; i < 4; i++) { await dueAgain(id); await beat(); }
    plan = () => ({ exitCode: 1, timedOut: false, output: '' });
    await dueAgain(id); await beat();
    const ran = await runs(id);
    expect(ran.map((r) => [r.status, r.look_at, !!r.sandbox_id])).toEqual([...Array(4).fill(['succeeded', null, true]), ['failed', null, true]]);
    expect(await log()).toEqual(before);
    // By hand: its VM deleted while the command runs.
    await dueAgain(id); await letGo(id);
    const vm = (await runs(id)).at(-1)!.sandbox_id;
    const { sandboxesRoute } = await import('../api/sandboxes'), { loopback } = await import('./loopback');
    expect((await loopback(sandboxesRoute, { orgId: rig.org, apiKeyId: null, role: 'org' } as any, 'DELETE', `/${vm}`)).status).toBeLessThan(300);
    expect((await log()).slice(before.length)).toMatchObject([{ action: 'sandbox.delete', resource_id: vm }]);
    await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${id} AND look_at IS NOT NULL`;
    await cron.driveRuns();
    await remove(a.id);
  });

  dbTest('keeps the newest runs of a job, and none for longer than a month', async () => {
    const a = await live();
    const id = await job(a.id);
    cron.CRON.keepRuns = 3;
    for (let i = 0; i < 5; i++) await pg`INSERT INTO app_cron_runs (id, cron_id, app_id, org_id, status, scheduled_at, timeout_s) VALUES (${`crr_00${i}${id}`}, ${id}, ${a.id}, ${rig.org}, 'succeeded', now(), 300)`;
    await beat();
    expect((await runs(id)).length).toBe(3);
    await pg`UPDATE app_cron_runs SET created_at = now() - interval '31 days' WHERE id IN (SELECT id FROM app_cron_runs WHERE cron_id = ${id} ORDER BY id LIMIT 2)`;
    await cron.sweepRuns();
    expect((await runs(id)).map((r) => r.status)).toEqual(['succeeded']);
    await remove(a.id);
  });

  dbTest('a leader whose clock is behind the database does not start the same time twice', async () => {
    const a = await live();
    const id = await job(a.id, { schedule: '* * * * *' });
    // Due at a full minute by the database, which is half a second away by this process.
    const [{ at }] = await pg`UPDATE app_crons SET next_run_at = date_trunc('minute', now()) WHERE id = ${id} RETURNING next_run_at AS at` as any;
    setSystemTime(new Date(at.getTime() - 500));
    await cron.startDue();
    setSystemTime();
    expect((await next(id))!.getTime()).toBe(at.getTime() + 60_000);
    await cron.driveRuns();
    expect((await runs(id)).map((r) => [r.status, r.scheduled_at.getTime()])).toEqual([['succeeded', at.getTime()]]);
    await remove(a.id);
  });

  dbTest('a leader whose clock is ahead of the database misses nothing that is due now', async () => {
    const a = await live();
    const id = await job(a.id);
    setSystemTime(new Date(Date.now() + 3_600_000));
    await cron.startDue();
    setSystemTime();
    expect((await runs(id)).map((r) => r.status)).toEqual(['running']);
    await cron.driveRuns();
    await remove(a.id);
  });

  dbTest('a run is charged to who asked for it, and one by the schedule to who made the job', async () => {
    const a = await live();
    const id = await job(a.id);
    await pg`UPDATE app_crons SET created_by = 'user_made' WHERE id = ${id}`;
    await beat();
    await cron.runNow({ id, appId: a.id, orgId: rig.org, createdBy: 'user_made' } as any, { orgId: rig.org, role: 'org', apiKeyId: null, userId: 'user_asked' } as any);
    await cron.driveRuns();
    const vms = await pg`SELECT r.created_by, s.created_by AS vm FROM app_cron_runs r JOIN sandboxes s ON s.id = r.sandbox_id WHERE r.cron_id = ${id} ORDER BY r.id`;
    expect(vms.map((v) => [v.created_by, v.vm])).toEqual([['user_made', 'user_made'], ['user_asked', 'user_asked']]);
    await remove(a.id);
  });

  dbTest('a run that is over does not wait for the place of one that still runs', async () => {
    const a = await live();
    const id = await job(a.id), long = await job(a.id);
    // Over, let go of, and its VM not ended yet.
    await pg`UPDATE app_crons SET next_run_at = NULL WHERE id = ${long}`;
    await letGo(id);
    await pg`UPDATE app_cron_runs SET status = 'succeeded', look_at = now() + interval '1 hour' WHERE cron_id = ${id}`;
    cron.CRON.perProcess = 1;
    let over = false;
    plan = () => (over ? { exitCode: 0, timedOut: false, output: '' } : null);
    await dueAgain(long);
    await cron.startDue();
    const holds = cron.driveRuns();
    await rig.until('the long one to have the only place', async () => (await runs(long))[0]?.process === 'p1');
    await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${id}`;
    await cron.driveRuns();
    expect((await runs(id))[0].look_at).toBeNull();
    expect((await runs(long))[0].status).toBe('running');
    over = true;
    await holds;
    await remove(a.id);
  });

  dbTest('long runs share the places: one that has ended is found in the same beat', async () => {
    const a = await live();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) { ids.push(await job(a.id)); await letGo(ids[i]!); }
    const [, , last] = ids;
    const vm = (await runs(last!))[0].sandbox_id;
    cron.__setCronPlatformForTests({ startCmd: async () => 'p1', cmdEnd: async (id) => (id === vm ? { exitCode: 0, timedOut: false, output: '' } : null) });
    try {
      // They run since an hour. The one that has ended is looked at last.
      for (const [i, id] of ids.entries()) await pg`UPDATE app_cron_runs SET created_at = now() - interval '1 hour', timeout_s = 7200, look_at = now() - ${`${10 - i} seconds`}::interval WHERE cron_id = ${id}`;
      cron.CRON.perProcess = 1;
      const from = Date.now();
      await cron.driveRuns();
      expect(Date.now() - from).toBeLessThan(TUNED.closeMs / 2);
      expect((await runs(last!))[0]).toMatchObject({ status: 'succeeded', look_at: null });
      for (const id of ids.slice(0, 2)) expect((await runs(id))[0].status).toBe('running');
    } finally { standIn(); }
    plan = () => ({ exitCode: 0, timedOut: false, output: '' });
    await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ANY(${ids}) AND look_at IS NOT NULL`;
    await cron.driveRuns();
    await remove(a.id);
  });

  dbTest('jobs that cannot be started do not keep the others from it, and are asked again later', async () => {
    const a = await live();
    const bad = [await job(a.id, { ago: 9_000 }), await job(a.id, { ago: 8_000 }), await job(a.id, { ago: 7_000 })], good = await job(a.id, { ago: 1_000 });
    await pg.unsafe(`CREATE OR REPLACE FUNCTION cron_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$;
      CREATE TRIGGER cron_test_refuse BEFORE INSERT ON app_cron_runs FOR EACH ROW WHEN (NEW.cron_id IN (${bad.map((b) => `'${b}'`).join(',')})) EXECUTE FUNCTION cron_test_refuse()`);
    try {
      Object.assign(cron.CRON, { batch: 2, putOffMs: 1_500 });
      await cron.startDue();
      expect((await runs(good)).length).toBe(1);
      for (const b of bad) expect((await runs(b)).length).toBe(0);
    } finally { await pg.unsafe('DROP TRIGGER cron_test_refuse ON app_cron_runs; DROP FUNCTION cron_test_refuse()'); }
    // Not asked again at once, and not forgotten.
    await cron.startDue();
    expect((await runs(bad[0]!)).length).toBe(0);
    await Bun.sleep(1_600);
    await beat();
    for (const b of [...bad, good]) expect((await runs(b)).map((r) => r.status)).toEqual(['succeeded']);
    // One pass starts so many and no more.
    Object.assign(cron.CRON, { perPass: 3 });
    for (const b of [...bad, good]) await dueAgain(b);
    await cron.startDue();
    expect((await Promise.all([...bad, good].map(runs))).filter((r) => r.length === 2).length).toBe(3);
    await beat();
    await remove(a.id);
  });

  dbTest('the sweep takes the jobs of a deleted app that are off, and no others', async () => {
    const a = await live(), b = await live();
    await remove(a.id);
    const left = await job(a.id), kept = await job(b.id);
    await pg`UPDATE app_crons SET next_run_at = NULL WHERE id IN (${left}, ${kept})`;
    await cron.sweepRuns();
    expect((await pg`SELECT id FROM app_crons WHERE id IN (${left}, ${kept})`).map((r) => r.id)).toEqual([kept]);
    await remove(b.id);
  });

  dbTest('the next run waits for the word of the host, however long, also for a VM whose command was never sent', async () => {
    const a = await live(), { reconcileDriftedTombstones } = await import('../reconciler');
    /** A run that is over, whose VM is to be deleted by a host that does not answer. */
    const over = async () => {
      const id = await job(a.id, { timeoutS: 60 });
      rig.holdDeletes = true;
      await cron.startDue();
      cron.CRON.closeMs = 0;
      await cron.driveRuns();
      await rig.until('its VM to be deleted', async () => { await look(id); return (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${(await runs(id))[0].sandbox_id} AND op = 'sandbox.delete'`).length; });
      return id;
    };
    const look = async (id: string) => { await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${id} AND look_at IS NOT NULL`; await cron.driveRuns(); };
    const waits = async (id: string) => { await look(id); await dueAgain(id); await cron.startDue(); return (await runs(id)).at(-1); };

    // Its delete fails. The row says deleted from the next pass of the reconciler on, and its VM can still run.
    const failed = await over(), vm = (await runs(failed))[0].sandbox_id;
    expect((await runs(failed))[0].status).toBe('succeeded');
    await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE sandbox_id = ${vm} AND op = 'sandbox.delete'`;
    await reconcileDriftedTombstones();
    expect((await gone(vm)).state).toBe('deleted');
    expect(await waits(failed)).toMatchObject({ status: 'skipped', error: 'the VM of the run before it had not ended' });
    // The second fails as well, and nobody but the runner would ask again.
    await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE sandbox_id = ${vm} AND op = 'sandbox.delete'`;
    await waits(failed);
    expect((await pg`SELECT status FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.delete' ORDER BY created_at, id`).map((c) => c.status)).toEqual(['failed', 'failed', 'pending']);
    // The third works.
    rig.holdDeletes = false;
    await rig.until('the third delete', async () => (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.delete' AND status = 'done'`).length);
    expect(await waits(failed)).toMatchObject({ status: 'running' });

    // A host that does not answer: what the command left running can still write, so its time limit changes nothing.
    const silent = await over();
    await pg`UPDATE app_cron_runs SET sent_at = now() - interval '1 day' WHERE cron_id = ${silent}`;
    expect(await waits(silent)).toMatchObject({ status: 'skipped' });
    // Once its host is given up no word is to come. Then the limit has to be over.
    cron.__setCronPlatformForTests({ startCmd: async () => 'p1', cmdEnd: async () => plan(), endOfDeleted: async () => 'no word' });
    await pg`UPDATE app_cron_runs SET sent_at = now() - interval '170 seconds' WHERE cron_id = ${silent} AND sent_at IS NOT NULL`;
    expect(await waits(silent)).toMatchObject({ status: 'skipped' });
    await pg`UPDATE app_cron_runs SET sent_at = now() - interval '181 seconds' WHERE cron_id = ${silent} AND sent_at IS NOT NULL`;
    expect(await waits(silent)).toMatchObject({ status: 'running' });
    standIn();

    // Cancelled while its VM starts: no command was sent, and the VM is there all the same. It is asked to go until it has.
    rig.holdBoots = true;
    const never = await job(a.id);
    await cron.startDue();
    await rig.until('its VM to be made', async () => { await look(never); return (await runs(never))[0].sandbox_id; });
    const unsent = (await runs(never))[0].sandbox_id, deletes = async () => (await pg`SELECT status FROM host_commands WHERE sandbox_id = ${unsent} AND op = 'sandbox.delete' ORDER BY created_at, id`).map((c) => c.status);
    await pg`UPDATE app_cron_runs SET status = 'cancelled', finished_at = now() WHERE cron_id = ${never}`;
    expect(await waits(never)).toMatchObject({ status: 'skipped', error: 'the VM of the run before it had not ended' });
    await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE sandbox_id = ${unsent} AND op = 'sandbox.create'`;
    for (let i = 1; i < 3; i++) {
      await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE sandbox_id = ${unsent} AND op = 'sandbox.delete' AND status <> 'failed'`;
      await reconcileDriftedTombstones();
      await waits(never);
      expect(await deletes()).toEqual([...Array(i).fill('failed'), 'pending']);
    }
    expect((await runs(never))[0]).toMatchObject({ status: 'cancelled', sent_at: null });
    expect((await runs(never))[0].look_at).not.toBeNull();
    // Its host is given up: two minutes, as it ran nothing.
    cron.__setCronPlatformForTests({ startCmd: async () => 'p1', cmdEnd: async () => plan(), endOfDeleted: async () => 'no word' });
    await pg`UPDATE app_cron_runs SET finished_at = now() - interval '110 seconds' WHERE cron_id = ${never} AND status = 'cancelled'`;
    expect(await waits(never)).toMatchObject({ status: 'skipped' });
    await pg`UPDATE app_cron_runs SET finished_at = now() - interval '121 seconds' WHERE cron_id = ${never} AND status = 'cancelled'`;
    expect(await waits(never)).toMatchObject({ status: 'running', sent_at: null });
    standIn();

    rig.holdBoots = false; rig.holdDeletes = false;
    Object.assign(cron.CRON, TUNED);
    for (const id of [failed, silent, never]) await look(id);
    await remove(a.id);
  });

  dbTest('the time limit goes by the clock of the database, whatever this process thinks the time is', async () => {
    const a = await live();
    /** One look at the run by a process whose clock is wrong by so many minutes. */
    const look = async (id: string, minutes: number) => {
      await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${id} AND look_at IS NOT NULL`;
      setSystemTime(new Date(Date.now() + minutes * 60_000));
      try { await cron.driveRuns(); } finally { setSystemTime(); }
      return (await runs(id))[0];
    };
    const sentAgo = (id: string, s: number) => pg`UPDATE app_cron_runs SET sent_at = now() - ${`${s} seconds`}::interval WHERE cron_id = ${id}`;

    // A command that runs is not called too long before it is, and is when it is.
    const long = await job(a.id, { timeoutS: 60 });
    await letGo(long);
    cron.CRON.closeMs = -3_600_000; // one look and no more: the clock stands still meanwhile
    expect(await look(long, 8)).toMatchObject({ status: 'running' });
    await sentAgo(long, 181);
    expect(await look(long, -8)).toMatchObject({ status: 'timed_out', error: 'it was still running after 60 s' });

    // A run that is over, whose host is given up: its job is held until then, and no longer.
    plan = () => ({ exitCode: 0, timedOut: false, output: '' });
    rig.holdDeletes = true;
    cron.__setCronPlatformForTests({ startCmd: async () => 'p1', cmdEnd: async () => plan(), endOfDeleted: async () => 'no word' });
    const over = await job(a.id, { timeoutS: 60 });
    await cron.startDue();
    await rig.until('the run to be over', async () => (await look(over, 0)).status === 'succeeded');
    expect((await look(over, 8)).look_at).not.toBeNull();
    await sentAgo(over, 181);
    expect((await look(over, -8)).look_at).toBeNull();

    standIn();
    rig.holdDeletes = false;
    await cron.driveRuns();
    await remove(a.id);
  });

  dbTest('a VM whose delete is refused each time holds the job, is reported, and goes when its lifetime is over', async () => {
    const a = await live(), { reapExpiredSandboxes } = await import('../sandboxTtl');
    const id = await job(a.id, { timeoutS: 60 });
    const look = async () => { await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${id} AND look_at IS NOT NULL`; await cron.driveRuns(); return (await runs(id))[0]; };
    refuses = 'sandbox has children';
    await beat();
    const { sandbox_id: vm } = await look();
    await dueAgain(id); await cron.startDue();
    expect((await runs(id)).map((r) => [r.status, r.error])).toEqual([['succeeded', null], ['skipped', 'the VM of the run before it had not ended']]);
    const mine = async () => { const warn = console.warn, said: string[] = []; console.warn = (m: string) => { said.push(m); }; try { await cron.stuckVms(); } finally { console.warn = warn; } return said.some((m) => m.includes(vm)); };
    expect(await mine()).toBe(false);
    await pg`UPDATE app_cron_runs SET sent_at = now() - interval '1 hour', finished_at = now() - interval '11 minutes' WHERE cron_id = ${id} AND sent_at IS NOT NULL`;
    expect((await look()).look_at).not.toBeNull();
    expect(await mine()).toBe(true);
    await dueAgain(id); await cron.startDue();
    expect((await runs(id)).at(-1)).toMatchObject({ status: 'skipped', times: 2 });
    expect((await gone(vm)).deleted_at).toBeNull();
    refuses = null;
    await pg`UPDATE sandboxes SET expires_at = now() WHERE id = ${vm}`;
    expect((await reapExpiredSandboxes()).deleted).toContain(vm);
    await rig.until('the VM to be gone', async () => (await gone(vm)).state === 'deleted');
    expect((await look()).look_at).toBeNull();
    await dueAgain(id); await beat();
    expect((await runs(id)).at(-1)).toMatchObject({ status: 'succeeded' });
    await remove(a.id);
  });

  dbTest('a run goes as it was admitted: an edit of the job while its VM starts, or turning it off, is for the next one', async () => {
    const a = await live();
    const id = await job(a.id, { timeoutS: 40 });
    rig.holdBoots = true;
    await cron.startDue();
    const driving = cron.driveRuns();
    await rig.until('its VM to be made', async () => (await runs(id))[0].sandbox_id);
    expect((await runs(id))[0].command).toEqual(CMD);
    await pg`UPDATE app_crons SET command = '["rm", "-rf", "/data"]'::jsonb, timeout_s = 3600, next_run_at = NULL WHERE id = ${id}`;
    rig.holdBoots = false;
    await driving;
    expect(sent.map((c) => [c.cmd, c.timeoutMs])).toEqual([[CMD, 40_000]]);
    // Kept no longer than it is needed.
    expect((await runs(id))[0]).toMatchObject({ status: 'succeeded', release: 1, command: null });
    await remove(a.id);
  });

  dbTest('who was away for longer than its lease changes nothing of a run that another has taken', async () => {
    const a = await live();
    try {
      for (const late of [new Error('timeout'), { exitCode: 9, timedOut: false, output: 'the first\n' }]) {
        standIn();
        const id = await job(a.id);
        await letGo(id);
        // Both ask how the command does, and the first hears only after the second has taken the run.
        const hears: ((e: End | Error) => void)[] = [];
        cron.__setCronPlatformForTests({ cmdEnd: async () => {
          const end = await new Promise<End | Error>((ok) => { hears.push(ok); });
          if (end instanceof Error) throw end;
          return end;
        } });
        const takes = async (n: number) => {
          await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${id}`;
          const driving = cron.driveRuns();
          await rig.until(`number ${n} to ask`, async () => hears.length === n);
          return driving;
        };
        const first = takes(1);
        await rig.until('the first to ask', async () => hears.length === 1);
        const second = takes(2);
        await rig.until('the second to ask', async () => hears.length === 2);
        const held = (await runs(id))[0];
        hears[0]!(late);
        await first;
        expect((await runs(id))[0]).toEqual(held);
        expect(held.status).toBe('running');
        hears[1]!({ exitCode: 0, timedOut: false, output: 'the second\n' });
        await second;
        expect((await runs(id))[0]).toMatchObject({ status: 'succeeded', output: 'the second\n', look_at: null });
      }
    } finally { standIn(); }
    await remove(a.id);
  });

  dbTest('a step that takes longer than the lease keeps the run', async () => {
    const a = await live();
    const id = await job(a.id);
    cron.CRON.leaseMs = 600;
    startCmd = async () => { await Bun.sleep(1_500); return 'p1'; };
    await cron.startDue();
    const first = cron.driveRuns();
    await rig.until('the command to be sent', async () => sent.length === 1);
    await Bun.sleep(1_000);
    const second = cron.driveRuns();
    await Promise.all([first, second]);
    expect((await runs(id))[0]).toMatchObject({ status: 'succeeded', claim: 1, process: 'p1', look_at: null });
    await remove(a.id);
  });

  dbTest('what could not be started in time is not started later, and holds nothing up', async () => {
    const a = await live();
    const old = (id: string) => pg`UPDATE app_cron_runs SET created_at = now() - interval '11 minutes', look_at = now() WHERE cron_id = ${id}`;
    const count = async () => (await rig.vms()).length;
    // The control plane was away between the admission and the VM.
    const away = await job(a.id), before = await count();
    await cron.startDue(); await old(away); await cron.driveRuns();
    expect((await runs(away))[0]).toMatchObject({ status: 'failed', error: 'its VM could not start: it took too long', sandbox_id: null, look_at: null });
    expect(await count()).toBe(before);
    // Between the VM and the command.
    const booted = await job(a.id);
    rig.holdBoots = true; cron.CRON.closeMs = 0;
    await cron.startDue(); await cron.driveRuns();
    await rig.until('its VM to be made', async () => (await runs(booted))[0].sandbox_id);
    rig.holdBoots = false;
    await rig.until('its VM to run', async () => (await gone((await runs(booted))[0].sandbox_id)).state === 'running');
    cron.CRON.closeMs = TUNED.closeMs;
    await old(booted); await cron.driveRuns();
    expect((await runs(booted))[0]).toMatchObject({ status: 'failed', sent_at: null, look_at: null });
    expect(sent.length).toBe(0);
    // A VM that cannot be made, for a reason nobody foresaw. What it waited for, if that is known, is said.
    cron.__setCronPlatformForTests({ createCronVm: async () => { throw new Error('a bug'); } });
    const bug = await job(a.id);
    await cron.startDue(); await cron.driveRuns();
    expect((await runs(bug))[0]).toMatchObject({ status: 'running' });
    await old(bug); await cron.driveRuns();
    expect((await runs(bug))[0]).toMatchObject({ status: 'failed', look_at: null });
    const { NotYet } = await import('./platform');
    cron.__setCronPlatformForTests({ createCronVm: async () => { throw new NotYet('no room on any host', 60_000); } });
    const full = await job(a.id);
    await cron.startDue(); await cron.driveRuns();
    expect((await runs(full))[0]).toMatchObject({ status: 'running', error: 'no room on any host' });
    await old(full); await cron.driveRuns();
    expect((await runs(full))[0]).toMatchObject({ status: 'failed', error: 'its VM could not start: no room on any host' });
    standIn();
    await remove(a.id);
  });

  dbTest('an organization that is suspended between the admission and the start of a run is not charged for it', async () => {
    const a = await live(), before = (await rig.vms()).length;
    const id = await job(a.id);
    await cron.startDue();
    await pg`INSERT INTO org_suspensions (org_id, reason, suspended_by, expires_at) VALUES (${rig.org}, 'test', 'test', now() + interval '1 hour')`;
    try { await cron.driveRuns(); } finally { await pg`DELETE FROM org_suspensions WHERE org_id = ${rig.org}`; }
    expect((await runs(id))[0]).toMatchObject({ status: 'skipped', error: 'this organization is suspended', look_at: null });
    expect((await rig.vms()).length).toBe(before);
    await remove(a.id);
  });
});
