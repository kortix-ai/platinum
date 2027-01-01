// The release command over the real routes and a real Postgres (apps/testRig.ts
// says what stands in for a host and a guest). Run: bun test src/apps/releaseCmd.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { url as dbUrl } from '../db/client';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let worker: typeof import('./worker');
let TUNING: typeof import('./worker').TUNING;
let freshPace: () => void;
const TUNED = { releaseVmEndMaxMs: 300_000,  perProcess: 4, pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000, keepLogs: 50 };

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  worker = await import('./worker');
  ({ TUNING } = worker);
  // Every deploy here is one org's; the API paces an org past 30 builds (api/templates.ts BUILD_START_PACE).
  freshPace = (await import('../rateLimit')).__resetBucketsForTest;
  Object.assign(TUNING, TUNED);
});
afterEach(() => {
  rig.builds.clear(); rig.answers.clear(); rig.releaseCmds.clear(); rig.ran = []; rig.holdBoots = false; rig.holdDeletes = false;
  if (!DB_READY) return;
  freshPace();
  Object.assign(TUNING, TUNED);
  worker.__setAppsPauseForTests(null);
  worker.__setAppsPlatformForTests({ runReleaseCmd: (id, cmd) => rig.runReleaseCmd(id, cmd) });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const MIGRATE = ['sh', '-c', 'npm run migrate'];
const statuses = (d: any) => d.steps.map((s: any) => [s.name, s.status]);
const step = (d: any, name: string) => d.steps.find((s: any) => s.name === name).status;
const logOf = async (appId: string, d: string) => (await rig.call('GET', `/${appId}/deployments/${d}/logs?cursor=0`)).body.text as string;
const vm = async (id: string) => (await pg`SELECT id, template_id, deleted_at, metadata, exposed_ports, env_vars, expires_at, created_at FROM sandboxes WHERE id = ${id}`)[0]!;
/** Why a release ended, as the API tells it: also for an app that is deleted. */
async function toldOf(id: string): Promise<string> {
  const [{ db }, { appDeployments }, { deploymentView }, { eq }] = await Promise.all([import('../db/client'), import('./schema'), import('./deploys'), import('drizzle-orm')]);
  const v = deploymentView((await db.select().from(appDeployments).where(eq(appDeployments.id, id)))[0]!);
  expect(v.errorMessage).toBe(v.error!.message);
  return v.errorMessage!;
}
/** For each release VM this app ever made: is it gone? */
const releaseVmsGone = async (appId: string) =>
  (await pg`SELECT deleted_at FROM sandboxes WHERE metadata->>'app_id' = ${appId} AND metadata ? 'app_release_cmd'`).map((v) => v.deleted_at !== null);
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };
/** Do this once, when the release of any app reaches `point`. */
function at(point: string, act: (d: any) => Promise<unknown>): void {
  let done = false;
  worker.__setAppsPauseForTests(async (p, d) => { if (p === point && !done) { done = true; await act(d); } });
}

describe('a release command', () => {
  dbTest('runs once in a VM of its own, unexposed and without the app, before the release boots; its VM is deleted', async () => {
    rig.releaseCmds.set(MIGRATE.join(' '), { out: 'applied 3 migrations\n' });
    const a = await rig.createWithCmd('web:rc-ok', 'rc-ok', MIGRATE, { runtime_env: { RELEASE: { value: 'rc-ok' }, PT_APP_CMD: { value: 'node server.js' } } });
    const d = await rig.ended(a.d);
    expect(d.status).toBe('live');
    expect(statuses(d)).toEqual([['build', 'done'], ['release', 'done'], ['boot', 'done'], ['health', 'done'], ['switch', 'done']]);
    expect(rig.ran.map((r) => r.cmd)).toEqual([MIGRATE]);
    expect(d.release_sandbox_id).toBeNull();

    const r = await vm(rig.ran[0]!.sandboxId);
    expect(r.id).not.toBe(d.sandbox_id);
    expect(r.deleted_at).not.toBeNull();
    expect(r.expires_at).not.toBeNull();
    expect(r.metadata).toMatchObject({ app_id: a.id, app_release_cmd: true });
    expect(d.release_sent_at).not.toBeNull();
    expect(r.exposed_ports ?? []).toEqual([]);
    // Not even an app that sets PT_APP_CMD itself starts beside its migration; its own VM is left as asked.
    expect(r.env_vars).toMatchObject({ RELEASE: 'rc-ok', PORT: '8080', PT_APP_CMD: 'true' });
    const own = await vm(d.sandbox_id);
    expect(own.env_vars).toMatchObject({ PT_APP_CMD: 'node server.js' });
    expect(r.template_id).toBe(d.template_id);
    expect(own.created_at.getTime()).toBeGreaterThan(r.created_at.getTime());

    expect(await logOf(a.id, a.d)).toContain('[release] $ sh -c \'npm run migrate\'\napplied 3 migrations\n[release] exited 0\n');
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${d.sandbox_id}` });
    await remove(a.id);
  });

  dbTest('that fails ends the release, and what is live keeps serving; it is no part of what is built', async () => {
    const a = await rig.create('web:rc-bad', 'rc-bad');
    const v1 = await rig.ended(a.d);
    expect(step(v1, 'release')).toBe('skipped');
    expect(rig.ran).toEqual([]);

    rig.releaseCmds.set('*', { exit: 1, out: 'error: relation "users" already exists\n' });
    await pg`UPDATE apps SET release_cmd = ${pg.json(MIGRATE)} WHERE id = ${a.id}`;
    const d = await rig.ended(await rig.deploy(a.id, 'web:rc-bad'));
    expect(d.status).toBe('failed');
    expect(d.error).toMatchObject({ code: 'release_failed', step: 'release', message: 'the release command exited 1' });
    expect(statuses(d)).toEqual([['build', 'done'], ['release', 'failed'], ['boot', 'skipped'], ['health', 'skipped'], ['switch', 'skipped']]);
    expect([d.build_key, d.sandbox_id]).toEqual([v1.build_key, null]);
    expect(await logOf(a.id, d.id)).toContain('error: relation "users" already exists\n[release] exited 1\n');

    const app = await rig.app(a.id);
    expect([app.current_deployment_id, app.current_sandbox_id]).toEqual([v1.id, v1.sandbox_id]);
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${v1.sandbox_id}` });
    await rig.settled(a.id);
    expect(await releaseVmsGone(a.id)).toEqual([true]);
    expect((await rig.release(d.id)).release_sandbox_id).toBeNull();
    await remove(a.id);
  });

  dbTest('says nothing secret, in its log or its error, whatever it prints', async () => {
    const secret = 'hunter2-Zq9';
    const said = `connecting to postgres://app:p4ssw0rd@db:5432/x and https://me:tok3n@git.test/r with ${secret} pin q7Z`;
    const env = { runtime_env: { RELEASE: { value: 'rc-secret' }, TOKEN: { value: secret, secret: true }, PIN: { value: 'q7Z', secret: true } }, build_env: { NPM: { value: 'npm_build_secret', secret: true } } };
    // Each stream on its own: one that was cut inside a secret ends in the beginning of it, whatever comes after.
    for (const plan of [{ exit: 1, out: `${said} npm_build_secret\n` }, { exit: 1, err: `${said} npm_build_secret ${secret.slice(0, 8)}`, out: `half a secret: ${secret.slice(0, 8)}` }, { throws: `${said} npm_build_secret` }]) {
      rig.releaseCmds.set('*', plan);
      const a = await rig.createWithCmd('web:rc-secret', 'rc-secret', ['migrate', '--token', secret], env);
      const d = await rig.ended(a.d);
      expect(d.error.code).toBe('release_failed');
      const kept = `${await logOf(a.id, a.d)}${JSON.stringify(d.error)}${d.error_message}`;
      expect(kept).toContain('connecting to postgres://[REDACTED]@db:5432/x and https://[REDACTED]@git.test/r with [REDACTED]');
      for (const s of [secret, 'p4ssw0rd', 'tok3n', 'npm_build_secret', 'q7Z', secret.slice(0, 8)]) expect(kept).not.toContain(s);
      await remove(a.id);
    }
  });

  dbTest('that is not answered fails the release, with a bounded error that says it may have run, and is not run again', async () => {
    rig.releaseCmds.set('*', { throws: `the guest did not answer ${'é'.repeat(2000)}` });
    const a = await rig.createWithCmd('web:rc-throw', 'rc-throw', MIGRATE);
    const d = await rig.ended(a.d);
    expect(d.error).toMatchObject({ code: 'release_failed', step: 'release' });
    expect(d.error.message).toStartWith('whether the release command finished is not known: the guest did not answer é');
    expect(Buffer.byteLength(d.error.message)).toBeLessThanOrEqual(500);
    expect(d.error.message).not.toContain('\ufffd');
    expect(rig.ran).toHaveLength(1);
    await rig.settled(a.id);
    expect(await releaseVmsGone(a.id)).toEqual([true]);
    await remove(a.id);
  });

  dbTest('runs once a release, however many VMs the app has or is given, and before any of them is made', async () => {
    const { monitorPass } = await import('./monitor');
    const rows = async (id: string) => [...await pg`SELECT v.sandbox_id, v.state, v.deployment_id, s.created_at FROM app_vms v LEFT JOIN sandboxes s ON s.id = v.sandbox_id AND s.deleted_at IS NULL WHERE v.app_id = ${id} ORDER BY v.id`];
    const three = (id: string, but?: string) => rig.until('three VMs', async () => { const v = await rows(id); return v.length === 3 && v.every((r) => r.state === 'serving' && r.created_at && r.sandbox_id !== but) && v; });
    const a = await rig.createWithCmd('web:rc-many', 'rc-many', MIGRATE);
    await rig.ended(a.d);
    await pg`UPDATE apps SET replicas = 3 WHERE id = ${a.id}`;
    await monitorPass();
    const first = await three(a.id);
    expect(rig.ran).toHaveLength(1); // two more VMs, no other run

    // One lost and made again, all restarted, stopped and started: the same release, already released.
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${first[0]!.sandbox_id}`;
    await monitorPass();
    await three(a.id, first[0]!.sandbox_id);
    for (const op of ['stop', 'start', 'restart']) expect((await rig.call('POST', `/${a.id}/${op}`)).status).toBeLessThan(300);
    await rig.until('all well', async () => { await monitorPass(); return (await pg`SELECT 1 FROM app_vms WHERE app_id = ${a.id} AND health = 'healthy' AND restart IS NULL`).length === 3; });
    expect([rig.ran.length, (await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id}`).length]).toEqual([1, 1]);

    // A release of three: one run, in a VM that is none of the three, with none of them laid out until it is over.
    let during: any[] = [];
    let go: () => void = () => {};
    rig.releaseCmds.set('*', { until: new Promise<void>((r) => { go = r; }) });
    const id = await rig.deploy(a.id, 'web:rc-many');
    await rig.until('the command to run', async () => rig.ran.length === 2);
    await Bun.sleep(300);
    during = (await rows(a.id)).filter((r) => r.deployment_id === id);
    go();
    const d = await rig.ended(id);
    expect([d.status, during]).toEqual(['live', []]);
    const now = await three(a.id);
    const cmd = rig.ran[1]!.sandboxId;
    expect(now.map((r) => r.sandbox_id)).not.toContain(cmd);
    const made = (await vm(cmd)).created_at.getTime();
    for (const r of now) expect(r.created_at.getTime()).toBeGreaterThan(made);
    expect(rig.ran).toHaveLength(2);

    // It fails: the three that serve stay, and none of the new release is ever made.
    rig.releaseCmds.set('*', { exit: 1 });
    const bad = await rig.ended(await rig.deploy(a.id, 'web:rc-many'));
    expect([bad.status, bad.error.code, bad.sandbox_id]).toEqual(['failed', 'release_failed', null]);
    await rig.settled(a.id);
    expect((await three(a.id)).map((r) => r.sandbox_id)).toEqual(now.map((r) => r.sandbox_id));
    expect(await pg`SELECT 1 FROM app_vms WHERE deployment_id = ${bad.id}`).toHaveLength(0);
    await remove(a.id);
  });

  // The app's VM next to the command's: both write the same volume.
  dbTest('the release boots only once the command\'s VM has ended on its host, however often its delete fails; the command runs once', async () => {
    const { platform } = await import('./platform');
    let refused = 0;
    const beside: unknown[] = [];
    worker.__setAppsPlatformForTests({
      runReleaseCmd: (id, cmd) => { rig.holdDeletes = true; return rig.runReleaseCmd(id, cmd); },
      deleteVm: async (d, id) => {
        if (rig.ran.some((r) => r.sandboxId === id) && refused++ < 3) throw new Error('the host is away');
        return platform.deleteVm(d, id);
      },
      createVm: async (app, d, cfg, v) => {
        beside.push((await pg`SELECT state FROM sandboxes WHERE id = ${rig.ran[0]!.sandboxId}`)[0]!.state);
        return platform.createVm(app, d, cfg, v);
      },
    });
    const a = await rig.createWithCmd('web:rc-left', 'rc-left', MIGRATE);
    await rig.until('its delete to be taken', async () => (await releaseVmsGone(a.id))[0]);
    await Bun.sleep(TUNED.pollMs * 6);
    // Deleted, as the API sees it; its host is still at it.
    expect(await rig.release(a.d)).toMatchObject({ status: 'booting', sandbox_id: null, release_sandbox_id: rig.ran[0]!.sandboxId });
    rig.holdDeletes = false;
    const d = await rig.ended(a.d);
    expect([d.status, d.release_sandbox_id, refused, rig.ran.length, beside]).toEqual(['live', null, 4, 1, ['deleted']]);
    await remove(a.id);
  });

  dbTest('a command\'s VM that cannot be ended fails the release in time; the command is not run again, and what is live keeps serving', async () => {
    const { platform } = await import('./platform');
    const a = await rig.create('web:rc-stuck', 'rc-stuck');
    const v1 = await rig.ended(a.d); await rig.settled(a.id);
    await pg`UPDATE apps SET release_cmd = ${pg.json(MIGRATE)} WHERE id = ${a.id}`;
    TUNING.releaseVmEndMaxMs = 500;
    let away = true, created = 0;
    worker.__setAppsPlatformForTests({
      runReleaseCmd: (id, cmd) => rig.runReleaseCmd(id, cmd),
      deleteVm: async (d, id) => { if (away && rig.ran.some((r) => r.sandboxId === id)) throw new Error('the host is away'); return platform.deleteVm(d, id); },
      createVm: (...args) => { created++; return platform.createVm(...args); },
    });
    const d = await rig.ended(await rig.deploy(a.id, 'web:rc-stuck2'));
    expect([d.status, step(d, 'release'), d.error.code, d.error.step, d.sandbox_id, created, rig.ran.length]).toEqual(['failed', 'done', 'boot_failed', 'boot', null, 0, 1]);
    expect(d.error.message).toBe('the release command finished, but its VM could not be ended: the host is away');
    expect((await rig.call('GET', `/${a.id}/deployments/${d.id}`)).body.release_cmd_may_have_run).toBe(true);
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${v1.sandbox_id}` });
    away = false;
    await pg`UPDATE app_deployments SET run_at = now() WHERE id = ${d.id}`; // not in the seconds it would wait
    await rig.settled(a.id);
    expect(await releaseVmsGone(a.id)).toEqual([true]);
    await remove(a.id);
  });

  dbTest('a release that failed after its command was sent says that it may have run: where it is shown, and in the answer to a deploy that waits', async () => {
    const a = await rig.createWithCmd('web:rc-said', 'rc-said', MIGRATE);
    await rig.ended(a.d);
    const shown = async (d: string) => [(await rig.call('GET', `/${a.id}/deployments/${d}`)).body.release_cmd_may_have_run, (await rig.call('GET', `/${a.id}/deployments`)).body.find((x: any) => x.id === d).release_cmd_may_have_run];
    expect(await shown(a.d)).toEqual([undefined, undefined]);
    for (const plan of [{ throws: 'socket hang up' }, { exit: 1 }]) {
      rig.releaseCmds.set('*', plan);
      const r = await rig.call('POST', `/${a.id}/deploy?wait_for_state=live`);
      expect([r.status, r.body.status, r.body.release_cmd_may_have_run]).toEqual([502, 'failed', true]);
      expect(await shown(r.body.id)).toEqual([true, true]);
    }
    // One that never got as far: a build that failed.
    rig.builds.set('docker.io/library/web:rc-said-bad', { fail: 'no' });
    const never = await rig.call('POST', `/${a.id}/deploy?wait_for_state=live`, { source: { kind: 'image', image: 'web:rc-said-bad' } });
    expect([never.status, never.body.release_cmd_may_have_run]).toEqual([502, undefined]);
    await remove(a.id);
  });

  // The guest agent stood in for at its own socket; the calls, their framing and their limits are the real ones (invmAgent.ts).
  dbTest('as the guest really runs it: sent once, asked for until it ends, and how it ended is known through a cut connection and any output', async () => {
    const { platform, CMD } = await import('./platform'), { arrivesMs } = CMD;
    CMD.arrivesMs = 0;
    const { createServer } = await import('node:net');
    const root = mkdtempSync(join(tmpdir(), 'rcg-')), was = process.env.PT_VM_DATA_ROOT;
    process.env.PT_VM_DATA_ROOT = root;
    const frame = (reply: object) => { const body = Buffer.from(JSON.stringify(reply)), n = Buffer.alloc(4); n.writeUInt32BE(body.length); return Buffer.concat([n, body]); };
    /** Answers each call as `says` does; null cuts the connection. */
    const guest = async (id: string, says: (req: any) => object | null) => {
      mkdirSync(join(root, id));
      const srv = createServer((s) => {
        let shook = false, got = Buffer.alloc(0);
        s.on('error', () => {});
        s.on('data', (more) => {
          if (!shook) { shook = true; s.write('OK 1024\n'); return; }
          got = Buffer.concat([got, more as Buffer]);
          if (got.length < 4 || got.length < 4 + got.readUInt32BE(0)) return;
          const reply = says(JSON.parse(got.subarray(4).toString()));
          if (reply) s.end(frame(reply)); else s.destroy();
        });
      });
      await new Promise<void>((r) => srv.listen(join(root, id, 'vsock.sock'), r));
      return srv;
    };
    const started = { ok: true, handle: 'p_1', pid: 7 }, running = { ok: true, running: true, drained: false };
    const over = (exit_code: number, out: string, o: object = {}) => ({ ok: true, running: false, drained: true, exit_code, stdout: Buffer.from(out).toString('base64'), ...o });
    const a = await rig.create('web:rc-real', 'rc-real');
    try {
      await rig.ended(a.d);
      await pg`UPDATE apps SET release_cmd = ${pg.json(MIGRATE)} WHERE id = ${a.id}`;
      for (const [start, looks, message, said, has] of [
        [started, [running, running, over(0, 'applied 3\n')], null, 'applied 3\n[release] exited 0'],
        [started, [running, over(4, 'no\n')], 'the release command exited 4', 'no\n[release] exited 4'],
        // It printed more than the guest keeps.
        [started, [over(0, `half a line\n${'x'.repeat(200_000)}\nlast\n`, { stdout_dropped: 900 })], null, 'last\n[release] exited 0'],
        [started, [null, null, running, null, over(0, 'after all\n')], null, 'after all\n[release] exited 0'],
        [started, [over(-1, 'half way\n', { timed_out: true })], 'not known: it was still running after 300 s', 'half way\n[release] outcome unknown'],
        [started, [{ ok: false, error: 'unknown handle' }], 'not known: its VM started again while it ran', '[release] outcome unknown'],
        [null, [], 'whether the release command finished is not known: ', '[release] outcome unknown: '],
        // It was started, and the answer that says so was lost: its VM has it under its name, beside another.
        [null, [running, over(0, 'applied 4\n')], null, 'applied 4\n[release] exited 0', true],
        [{ ok: false, exit_code: 127, error: 'fork/exec /bin/sh: no such file or directory' }, [], 'the release command could not be started: fork/exec /bin/sh', '[release] could not be started'],
        [{ ok: false, error: 'unknown op: proc_start' }, [], 'the release command could not be started: the app\'s image is from before', '[release] could not be started'],
      ] as [object | null, (object | null)[], string | null, string, boolean?][]) {
        const servers: import('node:net').Server[] = [], sent: any[] = [], named: (string | null)[] = [];
        worker.__setAppsPlatformForTests({ runReleaseCmd: async (id, cmd, ms, run) => {
          let n = 0;
          servers.push(await guest(id, (req) => {
            if (req.op === 'proc_start') { sent.push(req); return start; }
            if (req.op === 'proc_list') return { ok: true, procs: [{ handle: 'p_0', cmd: ['/bin/sh', '-c', 'x'] }, ...(has ? [{ handle: 'p_1', cmd: sent[0].cmd }] : [])] };
            return looks[Math.min(n++, looks.length - 1)]!;
          }));
          return platform.runReleaseCmd(id, cmd, ms, { ...run, started: async (p) => { await run.started(p); named.push((await pg`SELECT release_process FROM app_deployments WHERE release_sandbox_id = ${id}`)[0]!.release_process); } });
        } });
        const d = await rig.ended(await rig.deploy(a.id, 'web:rc-real'));
        servers.forEach((s) => s.close());
        expect([message, sent.length, d.status, message === null ? d.error : d.error.message.includes(message) || d.error.message]).toEqual([message, 1, message === null ? 'live' : 'failed', message === null ? null : true]);
        expect([sent[0].timeout_ms, sent[0].cmd.slice(-3), ...sent[0].cmd.slice(2, 4)]).toEqual([300_000, MIGRATE, 'exec "$@" 2>&1 < /dev/null', `pt-release-${d.id}`]);
        expect(named).toEqual((start && 'handle' in start) || has ? ['p_1'] : []);
        const log = await logOf(a.id, d.id);
        expect([said, log.slice(-300).includes(said) || log.slice(-300)]).toEqual([said, true]);
        expect(Buffer.byteLength(log.slice(log.indexOf('\n[release] $')))).toBeLessThanOrEqual(64 * 1024);
      }
    } finally {
      CMD.arrivesMs = arrivesMs;
      if (was === undefined) delete process.env.PT_VM_DATA_ROOT; else process.env.PT_VM_DATA_ROOT = was;
      rmSync(root, { recursive: true, force: true });
    }
    await remove(a.id);
  });

  dbTest('holds up no other deploy, however many of them run', async () => {
    TUNING.perProcess = 1;
    let finish!: () => void;
    rig.releaseCmds.set('*', { until: new Promise<void>((r) => { finish = r; }) });
    try {
      const long = [await rig.createWithCmd('web:rc-long', 'rc-long1', MIGRATE), await rig.createWithCmd('web:rc-long', 'rc-long2', MIGRATE)];
      await rig.until('both commands to run', async () => rig.ran.length === 2);
      const other = await rig.create('web:rc-other', 'rc-other');
      expect((await rig.ended(other.d)).status).toBe('live');
      expect((await Promise.all(long.map((a) => rig.release(a.d)))).map((d) => step(d, 'release'))).toEqual(['running', 'running']);
      finish();
      for (const a of long) expect((await rig.ended(a.d)).status).toBe('live');
      for (const a of [...long, other]) await remove(a.id);
    } finally { finish(); }
  });

  for (const [how, exit] of [['fails', 1], ['works', 0]] as const) {
    dbTest(`that ${how} while the database refuses the first write of it: its outcome and its output are kept, once`, async () => {
      const out = 'x'.repeat(70_000);
      rig.releaseCmds.set('*', { exit, out });
      // Once: a sequence is not taken back with the write it refused.
      await pg.unsafe(`CREATE SEQUENCE rc_refused; CREATE FUNCTION rc_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF OLD.steps @> '[{"name":"release","status":"running"}]' AND NOT NEW.steps @> '[{"name":"release","status":"running"}]' AND nextval('rc_refused') = 1
          THEN RAISE EXCEPTION 'the disk is full'; END IF;
        RETURN NEW; END $$;
        CREATE TRIGGER rc_refuse BEFORE UPDATE ON app_deployments FOR EACH ROW EXECUTE FUNCTION rc_refuse()`);
      try {
        const a = await rig.createWithCmd('web:rc-write', 'rc-write', MIGRATE);
        const d = await rig.ended(a.d, 30_000);
        expect(rig.ran).toHaveLength(1);
        expect([d.status, step(d, 'release'), d.error?.message ?? null]).toEqual(exit ? ['failed', 'failed', 'the release command exited 1'] : ['live', 'done', null]);
        const log = await logOf(a.id, a.d);
        expect(log.match(/\[release\] \$/g)).toHaveLength(1);
        expect(Buffer.byteLength(log.slice(log.indexOf('\n[release] $')))).toBeLessThanOrEqual(64 * 1024);
        await remove(a.id);
      } finally { await pg.unsafe('DROP TRIGGER rc_refuse ON app_deployments; DROP FUNCTION rc_refuse; DROP SEQUENCE rc_refused'); }
    });
  }

  dbTest('an old release goes only once its release VM has', async () => {
    const a = await rig.create('web:rc-old-row', 'rc-old-row');
    await rig.ended(a.d); await rig.settled(a.id);
    const insert = (seq: number, vm: string | null) => pg`
      INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, vm_retired_at, template_deleted_at, release_sandbox_id, created_at, finished_at)
      VALUES (${`dpl_rc_${a.id}_${seq}`}, ${a.id}, ${rig.org}, ${seq}, '{"kind":"image","image":"web:1"}', 'failed', now(), now(), ${vm}, now() - interval '1 year', now() - interval '1 year')`;
    await insert(2, null); await insert(3, 'sbx_still_there'); await insert(4, null);
    const { pruneOldDeployments } = worker;
    await pruneOldDeployments(1e6); await pruneOldDeployments(1e6);
    expect((await pg`SELECT seq FROM app_deployments WHERE app_id = ${a.id} ORDER BY seq`).map((r) => r.seq)).toEqual([1, 3, 4]);
    await pg`DELETE FROM app_deployments WHERE app_id = ${a.id} AND id LIKE 'dpl_rc_%'`;
    await remove(a.id);
  });

  dbTest('failed releases drop old logs too', async () => {
    TUNING.keepLogs = 1;
    rig.releaseCmds.set('*', { exit: 1 });
    const a = await rig.createWithCmd('web:rc-logs', 'rc-logs', MIGRATE);
    await rig.ended(a.d); await rig.settled(a.id);
    const second = await rig.deploy(a.id, 'web:rc-logs');
    await rig.ended(second); await rig.settled(a.id);
    const kept = await pg`SELECT l.deployment_id FROM app_deployment_logs l JOIN app_deployments d ON d.id = l.deployment_id WHERE d.app_id = ${a.id}`;
    expect(kept.map((r) => r.deployment_id)).toEqual([second]);
    await remove(a.id);
  });
});

// ── a release nobody wants any more ───────────────────────────────────────

describe('a cancel or a delete', () => {
  // Each says whether the command may have run.
  const cancel = async (a: { id: string; d: string }) => {
    const r = await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
    expect(r.status).toBe(202);
    return !!r.body.release_cmd_may_have_run;
  };
  const drop = async (a: { id: string }) => {
    const r = await rig.call('DELETE', `/${a.id}`);
    expect(r.body).toMatchObject({ id: a.id, state: 'deleted' });
    return !!r.body.release_cmd_may_have_run;
  };
  // What a control plane that died half way through the delete leaves: the app is marked, its release is not yet.
  const deleteHalf = async (a: { id: string }) => { await pg`UPDATE apps SET deleted_at = now(), state = 'stopped' WHERE id = ${a.id}`; return null; };

  dbTest('while its VM boots: the VM is deleted, the command never runs', async () => {
    rig.holdBoots = true;
    const a = await rig.createWithCmd('web:rc-cancel', 'rc-cancel', MIGRATE);
    const held = await rig.until('the release VM', async () => { const d = await rig.release(a.d); return d.release_sandbox_id && d; });
    expect([held.status, step(held, 'release')]).toEqual(['booting', 'running']);
    await cancel(a);
    rig.holdBoots = false;
    await rig.settled(a.id, 30_000);
    expect(await rig.release(a.d)).toMatchObject({ status: 'cancelled', release_sandbox_id: null });
    expect(await releaseVmsGone(a.id)).toEqual([true]);
    expect(rig.ran).toEqual([]);
    await remove(a.id);
  });

  for (const [what, stop] of [['a cancel', cancel], ['a delete', drop], ['a delete that died half way', deleteHalf]] as const) {
    dbTest(`${what} before the run is taken: it never runs, and nobody is told it may have`, async () => {
      let a!: { id: string; d: string }, said: boolean | null = null;
      at('release:ready', async (d) => { said = await stop(a = { id: d.appId, d: d.id }); });
      const made = await rig.createWithCmd('web:rc-before', 'rc-before', MIGRATE);
      const d = await rig.ended(made.d);
      await rig.settled(made.id, 30_000);
      expect([d.status, rig.ran.length, !!said]).toEqual(['cancelled', 0, false]);
      expect(await toldOf(d.id)).not.toContain('may have run');
      expect(await rig.release(a.d)).toMatchObject({ release_sandbox_id: null });
      expect(await releaseVmsGone(a.id)).toEqual([true]);
      await remove(a.id);
    });

    dbTest(`${what} after the run is taken, before it is sent: the answer says it may have run, and it is not sent`, async () => {
      let said: boolean | null = null;
      at('release:taken', async (d) => { said = await stop({ id: d.appId, d: d.id }); });
      const a = await rig.createWithCmd('web:rc-taken', 'rc-taken', MIGRATE);
      const d = await rig.ended(a.d);
      await rig.settled(a.id, 30_000);
      expect([d.status, rig.ran.length, said ?? true]).toEqual(['cancelled', 0, true]);
      expect(d.error.code).toBe('cancelled');
      expect(await toldOf(d.id)).toContain('its release command had been sent, and may have run');
      expect(await releaseVmsGone(a.id)).toEqual([true]);
      await remove(a.id);
    });

    dbTest(`${what} while the command runs: the answer says so, its VM goes at once, and the release is never marked done`, async () => {
      let finish!: () => void;
      rig.releaseCmds.set('*', { until: new Promise<void>((r) => { finish = r; }) });
      const a = await rig.createWithCmd('web:rc-during', 'rc-during', MIGRATE);
      await rig.until('the command to run', async () => rig.ran.length === 1);
      expect(await stop(a) ?? true).toBe(true);
      // The command has still not ended.
      await rig.until('its VM to go', async () => (await releaseVmsGone(a.id)).every(Boolean));
      finish();
      await rig.settled(a.id, 30_000);
      const d = await rig.release(a.d);
      expect([d.status, step(d, 'release'), d.release_sandbox_id, d.sandbox_id]).toEqual(['cancelled', 'skipped', null, null]);
      expect(await toldOf(d.id)).toContain('may have run');
      await remove(a.id);
    });
  }

  /** A deploy whose command runs and does not end, cancelled, on a host that does not say that the VM is gone. */
  const cancelledMidway = async (name: string): Promise<{ id: string; d: string; vm: string }> => {
    rig.releaseCmds.set('*', { until: new Promise(() => {}) });
    const a = await rig.createWithCmd(`web:${name}`, name, MIGRATE);
    await rig.until('the command to run', async () => rig.ran.length === 1);
    rig.holdDeletes = true;
    await cancel(a);
    await rig.until('its VM to be deleted', async () => (await releaseVmsGone(a.id))[0]);
    rig.releaseCmds.clear();
    return { ...a, vm: rig.ran[0]!.sandboxId };
  };

  dbTest('the next deploy waits until the command of a cancelled one can write no more, says so, and can be cancelled', async () => {
    const { reconcileDriftedTombstones } = await import('../reconciler');
    const a = await cancelledMidway('rc-next');
    const next = await rig.deploy(a.id, 'web:rc-next-2');
    const said = async (d: string) => (await rig.call('GET', `/${a.id}/deployments/${d}`)).body.errorMessage;
    expect(await rig.until('it to say why it waits', () => said(next))).toContain('the release command of release 1');
    // The delete fails. The row then says deleted, and the VM can still run.
    await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE sandbox_id = ${a.vm} AND op = 'sandbox.delete'`;
    await reconcileDriftedTombstones();
    expect((await pg`SELECT state FROM sandboxes WHERE id = ${a.vm}`)[0]!.state).toBe('deleted');
    await Bun.sleep(TUNED.pollMs * 8);
    expect([(await rig.release(next)).status, rig.ran.length]).toEqual(['queued', 1]);
    expect((await rig.release(a.d)).release_sandbox_id).toBe(a.vm);
    // It can be cancelled as any other, and the one after it waits as well.
    await cancel({ id: a.id, d: next });
    const third = await rig.deploy(a.id, 'web:rc-next-3');
    await Bun.sleep(TUNED.pollMs * 8);
    expect([(await rig.release(next)).status, (await rig.release(third)).status]).toEqual(['cancelled', 'queued']);
    // One that is over waits for nothing: not the one that was cancelled, and not one whose place a newer one takes.
    expect(await said(next)).toBe('cancelled');
    await rig.until('it to say why it waits', () => said(third));
    const fourth = await rig.deploy(a.id, 'web:rc-next-4');
    expect([(await rig.release(third)).status, await said(third)]).toEqual(['superseded', null]);
    // The second delete works.
    rig.holdDeletes = false;
    expect(await rig.ended(fourth)).toMatchObject({ status: 'live', error_message: null });
    expect(rig.ran.length).toBe(2);
    await rig.settled(a.id);
    expect((await rig.release(a.d)).release_sandbox_id).toBeNull();
    await remove(a.id);
  });

  dbTest('a host that never answers holds the next deploy no longer than the time limit of the command', async () => {
    const a = await cancelledMidway('rc-silent');
    const next = await rig.deploy(a.id, 'web:rc-silent-2');
    const usual = TUNING.releaseCmdMaxMs + TUNING.releaseGraceMs + 1000, own = 20 * 60_000 + TUNING.releaseGraceMs + 1000;
    const sent = (ago: number) => pg`UPDATE app_deployments SET release_sent_at = now() - ${`${ago} milliseconds`}::interval, run_at = now() WHERE id = ${a.d}`;
    // Its own limit where it has one (limits.ts), not the usual one.
    await pg`UPDATE app_deployments SET config = config || '{"release_timeout_minutes":20}' WHERE id = ${a.d}`;
    for (const ago of [0, usual]) {
      await sent(ago);
      await Bun.sleep(TUNED.pollMs * 8);
      expect([ago, (await rig.release(next)).status, (await rig.release(a.d)).release_sandbox_id]).toEqual([ago, 'queued', a.vm]);
    }
    await sent(own);
    await rig.until('it to go on', async () => (await rig.release(next)).status !== 'queued');
    rig.holdDeletes = false;
    expect((await rig.ended(next)).status).toBe('live');
    await remove(a.id);
  });

  dbTest('a worker whose clock is ahead does not end the wait early', async () => {
    const a = await cancelledMidway('rc-clock');
    const real = Date.now, ahead = TUNING.releaseCmdMaxMs + TUNING.releaseGraceMs + 60_000, clock = spyOn(Date, 'now').mockImplementation(() => real() + ahead);
    try {
      const next = await rig.deploy(a.id, 'web:rc-clock-2');
      await Bun.sleep(TUNED.pollMs * 8);
      expect([(await rig.release(next)).status, (await rig.release(a.d)).release_sandbox_id]).toEqual(['queued', a.vm]);
    } finally { clock.mockRestore(); }
    rig.holdDeletes = false;
    await remove(a.id);
  });

  dbTest('a restore, and a release without a command, do not wait for a command; the next one with a command does', async () => {
    const a = await rig.createWithCmd('web:rc-back', 'rc-back', MIGRATE);
    await rig.ended(a.d);
    await rig.ended(await rig.deploy(a.id, 'web:rc-back-2'));
    rig.ran = [];
    rig.releaseCmds.set('*', { until: new Promise(() => {}) });
    const cut = await rig.deploy(a.id, 'web:rc-back-3');
    await rig.until('the command to run', async () => rig.ran.length === 1);
    rig.holdDeletes = true;
    // Ends the one under way, on a host that does not say that its VM is gone.
    const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
    expect((await rig.ended(back.body.deployment.id)).status).toBe('live');
    rig.releaseCmds.clear();
    await pg`UPDATE apps SET release_cmd = NULL WHERE id = ${a.id}`;
    expect((await rig.ended(await rig.deploy(a.id, 'web:rc-back-4'))).status).toBe('live');
    expect([(await rig.release(cut)).release_sandbox_id, rig.ran.length]).toEqual([rig.ran[0]!.sandboxId, 1]);
    await pg`UPDATE apps SET release_cmd = ${pg.json(MIGRATE)} WHERE id = ${a.id}`;
    const next = await rig.deploy(a.id, 'web:rc-back-5');
    await rig.until('it to say why it waits', async () => (await rig.release(next)).error_message);
    rig.holdDeletes = false;
    expect((await rig.ended(next)).status).toBe('live');
    await remove(a.id);
  });

  dbTest('a VM whose delete is refused each time does not keep the release from giving back the rest', async () => {
    const { platform } = await import('./platform');
    let refused = 0;
    worker.__setAppsPlatformForTests({
      runReleaseCmd: (id, cmd) => rig.runReleaseCmd(id, cmd),
      deleteVm: async (d, id) => { if (rig.ran.some((r) => r.sandboxId === id)) { refused++; throw new Error('it has children'); } return platform.deleteVm(d, id); },
    });
    rig.releaseCmds.set('*', { until: new Promise(() => {}) });
    const a = await rig.createWithCmd('web:rc-refused', 'rc-refused', MIGRATE);
    await rig.until('the command to run', async () => rig.ran.length === 1);
    await cancel(a);
    await rig.until('its delete to be refused', async () => refused > 0);
    expect(await rig.release(a.d)).toMatchObject({ release_sandbox_id: rig.ran[0]!.sandboxId, vm_retired_at: null });
    await pg`UPDATE app_deployments SET run_at = now(), release_sent_at = now() - ${`${TUNING.releaseCmdMaxMs + TUNING.releaseGraceMs + 1000} milliseconds`}::interval WHERE id = ${a.d}`;
    await rig.until('the rest to be given back', async () => (await rig.release(a.d)).vm_retired_at);
    expect((await rig.release(a.d)).release_sandbox_id).toBeNull();
    // What the sweep of VMs past their lifetime does.
    await platform.deleteVm({ orgId: rig.org, createdBy: null, config: null }, rig.ran[0]!.sandboxId);
    worker.__setAppsPlatformForTests({ runReleaseCmd: (id, cmd) => rig.runReleaseCmd(id, cmd) });
    await remove(a.id);
  });

  dbTest('a deploy cancelled before its command was sent holds up nobody', async () => {
    rig.holdBoots = true;
    const a = await rig.createWithCmd('web:rc-unsent', 'rc-unsent', MIGRATE);
    await rig.until('its VM', async () => (await rig.release(a.d)).release_sandbox_id);
    rig.holdDeletes = true;
    await cancel(a);
    const next = await rig.deploy(a.id, 'web:rc-unsent-2');
    await rig.until('it to go on', async () => (await rig.release(next)).status !== 'queued');
    rig.holdBoots = false; rig.holdDeletes = false;
    expect((await rig.ended(next)).status).toBe('live');
    await remove(a.id);
  });

  // What it printed says what it changed. Cancelled is cancelled all the same.
  for (const [what, stop] of [['a cancel', cancel], ['a delete', drop], ['a delete that died half way', deleteHalf]] as const) {
    dbTest(`${what} just as the command ends: its output is in the log, once and without secrets, and the release stays ended`, async () => {
      TUNING.pollMs = 1500; // nobody looks before it has answered
      rig.releaseCmds.set('*', { out: `applied 3 of 5 with hunter2-Zq9\n${'x'.repeat(70_000)}\n` });
      worker.__setAppsPlatformForTests({ runReleaseCmd: async (id, cmd) => {
        const r = await rig.runReleaseCmd(id, cmd);
        const d = (await pg`SELECT id, app_id FROM app_deployments WHERE release_sandbox_id = ${id}`)[0]!;
        await stop({ id: d.app_id, d: d.id });
        return r;
      } });
      const a = await rig.createWithCmd('web:rc-late-out', 'rc-late-out', ['migrate', 'hunter2-Zq9'], { runtime_env: { RELEASE: { value: 'rc-late-out' }, TOKEN: { value: 'hunter2-Zq9', secret: true } } });
      const d = await rig.ended(a.d);
      TUNING.pollMs = TUNED.pollMs;
      await rig.settled(a.id, 30_000);
      const after = await rig.release(a.d);
      expect([d.status, after.status, step(after, 'release'), after.sandbox_id, rig.ran.length]).toEqual(['cancelled', 'cancelled', 'skipped', null, 1]);
      const [{ build_log: log }] = await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${a.d}` as any;
      const part = log.slice(log.indexOf('\n[release] $'));
      expect([log.match(/\[release\] exited 0/g)?.length, log.includes('hunter2'), Buffer.byteLength(part) <= 64 * 1024, part.endsWith('xxx\n[release] exited 0\n')]).toEqual([1, false, true, true]);
      expect(await releaseVmsGone(a.id)).toEqual([true]);
      await remove(a.id);
    });
  }

  dbTest('a delete that a deploy got in before knows of that deploy\'s command', async () => {
    TUNING.perProcess = 0; // this test is the worker
    const { lockApp } = await import('./deploys');
    const { db } = await import('../db/client');
    const { sql } = await import('drizzle-orm');
    const a = await rig.createWithCmd('web:rc-between', 'rc-between', MIGRATE);
    await pg`UPDATE app_deployments SET status = 'failed', run_at = NULL WHERE id = ${a.d}`; // nothing under way
    let gone!: ReturnType<typeof rig.call>;
    // A deploy holds the app as it commits; its command is sent before the delete is written.
    await db.transaction(async (tx) => {
      await lockApp(tx as any, a.id);
      await tx.execute(sql`SELECT 1 FROM apps WHERE id = ${a.id} FOR NO KEY UPDATE`);
      gone = rig.call('DELETE', `/${a.id}`);
      await rig.until('the delete to wait', async () => (await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).length);
      await tx.execute(sql`UPDATE app_deployments SET status = 'booting', release_sent_at = now(), run_at = now() WHERE id = ${a.d}`);
    });
    expect((await gone).body).toEqual({ id: a.id, state: 'deleted', release_cmd_may_have_run: true });
    expect((await rig.release(a.d)).status).toBe('cancelled');
    TUNING.perProcess = TUNED.perProcess;
    worker.kickApps();
    await rig.settled(a.id, 30_000);
  });

  dbTest('a delete says the command may have run even when the worker saw the delete first and ended the release', async () => {
    const deploys = await import('./deploys');
    const real = deploys.releaseDeletedApp;
    const a = await rig.createWithCmd('web:rc-first', 'rc-first', MIGRATE);
    rig.releaseCmds.set('*', { until: Bun.sleep(20_000) });
    await rig.until('the command to run', async () => rig.ran.length === 1);
    const slow = spyOn(deploys, 'releaseDeletedApp').mockImplementation(async (...args) => {
      await rig.until('the worker to end it', async () => (await rig.release(a.d)).status === 'cancelled');
      return real(...args);
    });
    try {
      const r = await rig.call('DELETE', `/${a.id}`);
      expect(slow).toHaveBeenCalledTimes(1);
      expect(r.body).toEqual({ id: a.id, state: 'deleted', release_cmd_may_have_run: true });
    } finally { slow.mockRestore(); }
    await rig.settled(a.id, 30_000);
    expect(await releaseVmsGone(a.id)).toEqual([true]);
  });

  dbTest('a stop and a rollback that end a release whose command runs say so', async () => {
    const a = await rig.createWithCmd('web:rc-ends', 'rc-ends', MIGRATE);
    await rig.ended(a.d);
    await rig.ended(await rig.deploy(a.id, 'web:rc-ends2'));
    for (const [op, status] of [['rollback', 202], ['stop', 200]] as const) {
      rig.ran = [];
      rig.releaseCmds.set('*', { until: Bun.sleep(20_000) });
      const d = await rig.deploy(a.id, 'web:rc-ends3');
      await rig.until('the command to run', async () => rig.ran.length === 1);
      const r = await rig.call('POST', `/${a.id}/${op}`);
      expect([op, r.status, r.body.release_cmd_may_have_run]).toEqual([op, status, true]);
      expect(await toldOf(d)).toContain('may have run');
      rig.releaseCmds.clear();
      if (op === 'rollback') await rig.ended(r.body.deployment.id);
    }
    // Nothing was under way: nothing to say.
    expect((await rig.call('POST', `/${a.id}/stop`)).body).not.toHaveProperty('release_cmd_may_have_run');
    await remove(a.id);
  });

  dbTest('a delete says nothing of a command that ran for a release already over', async () => {
    const a = await rig.createWithCmd('web:rc-over', 'rc-over', MIGRATE);
    await rig.ended(a.d);
    expect((await rig.call('DELETE', `/${a.id}`)).body).toEqual({ id: a.id, state: 'deleted' });
    await rig.settled(a.id, 30_000);
  });

  // A worker cut off inside the create of the release VM, which happens only later. The create names the release that owns the VM, so none is made.
  const gate = () => {
    let arrive!: () => void, open!: () => void;
    const reached = new Promise<void>((r) => { arrive = r; }), opened = new Promise<void>((r) => { open = r; });
    return { reached, open, pass: async () => { arrive(); await opened; } };
  };
  // A stalled process does not renew its lease; this one's is taken from it.
  const cutOff = async (d: string) => { await pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ${d}`; worker.kickApps(); };
  const booked = async () => (await pg`SELECT cpu_allocated, ram_allocated_mb FROM hosts WHERE id = ${rig.host}`)[0];

  for (const deleted of [false, true]) {
    dbTest(`a VM whose create comes after its release was cancelled${deleted ? ', cleaned up and deleted' : ' and cleaned up'} is not made`, async () => {
      const { platform } = await import('./platform');
      const create = gate();
      let late: Promise<unknown> | undefined;
      worker.__setAppsPlatformForTests({
        runReleaseCmd: (id, cmd) => rig.runReleaseCmd(id, cmd),
        createReleaseVm: async (...args) => { await create.pass(); return late = platform.createReleaseVm(...args); },
      });
      try {
        // An edited variable runs the image that is live, which stays when this release gives back what it holds.
        const app = await rig.create('web:rc-late', 'rc-late');
        const v1 = await rig.ended(app.d); await rig.settled(app.id);
        await pg`UPDATE apps SET release_cmd = ${pg.json(MIGRATE)} WHERE id = ${app.id}`;
        const a = { id: app.id, d: (await rig.call('PATCH', `/${app.id}`, { runtime_env: { RELEASE: { value: 'rc-late2' } } })).body.deployment.id as string };
        await create.reached;
        await cancel(a);
        await cutOff(a.d);
        await rig.settled(a.id);
        if (deleted) await pg`DELETE FROM app_deployments WHERE id = ${a.d}`;
        const before = await booked();
        create.open();
        await rig.until('the create to be answered', async () => late !== undefined);
        await late!.catch(() => {});
        await rig.settled(a.id);
        expect(await releaseVmsGone(a.id)).toEqual([]);
        expect(await booked()).toEqual(before);
        expect(rig.ran).toEqual([]);
        const row = await rig.release(a.d);
        if (deleted) expect(row).toBeUndefined(); else expect(row).toMatchObject({ status: 'cancelled', release_sandbox_id: null, lease_owner: null });
        expect((await rig.app(a.id)).current_sandbox_id).toBe(v1.sandbox_id);
        await remove(a.id);
      } finally { create.open(); }
    });
  }

  dbTest('a worker that comes late to a release whose command ran makes no VM for it again', async () => {
    const { platform } = await import('./platform');
    const create = gate();
    let calls = 0, late: Promise<unknown> | undefined;
    worker.__setAppsPlatformForTests({
      // The release's own VM waits, so that the release is still booting when the late create comes.
      runReleaseCmd: (id, cmd) => { rig.holdBoots = true; return rig.runReleaseCmd(id, cmd); },
      createReleaseVm: async (...args) => {
        if (calls++) return platform.createReleaseVm(...args);
        await create.pass();
        return late = platform.createReleaseVm(...args);
      },
    });
    try {
      const a = await rig.createWithCmd('web:rc-twice', 'rc-twice', MIGRATE);
      await create.reached;
      await cutOff(a.d);
      await rig.until('its own VM', async () => (await rig.release(a.d)).sandbox_id);
      expect(await rig.release(a.d)).toMatchObject({ status: 'booting', release_sandbox_id: null });
      await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${rig.org}`; // a day later
      create.open();
      await rig.until('the late create to be answered', async () => late !== undefined);
      await late!.catch(() => {});
      expect(await releaseVmsGone(a.id)).toEqual([true]);
      rig.holdBoots = false;
      expect((await rig.ended(a.d)).status).toBe('live');
      expect(rig.ran).toHaveLength(1);
      await remove(a.id);
    } finally { create.open(); }
  });

  dbTest('a delete that finds the release at one step, and the worker moving it to the next, still ends it', async () => {
    TUNING.perProcess = 0; // this test moves it
    const a = await rig.createWithCmd('web:rc-step', 'rc-step', MIGRATE);
    await pg`UPDATE app_deployments SET status = 'building' WHERE id = ${a.d}`;
    let gone!: Promise<unknown>;
    await pg.begin(async (tx) => {
      await tx`UPDATE app_deployments SET status = 'booting' WHERE id = ${a.d}`;
      gone = rig.call('DELETE', `/${a.id}`);
      // It has read the release as building, and waits for this.
      await rig.until('the delete to wait', async () => (await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%app_deployments%'`).length);
    });
    await gone;
    expect((await rig.release(a.d)).status).toBe('cancelled');
    TUNING.perProcess = 4;
    (await import('./worker')).kickApps();
    await rig.settled(a.id, 30_000);
  });

  dbTest('at any moment: a cancel or a delete that does not say the command may have run is never followed by a run', async () => {
    const all = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const a = await rig.createWithCmd('web:rc-race', 'rc-race', ['migrate', String(i)]);
      await rig.until('its release step', async () => step(await rig.release(a.d), 'release') !== 'pending', 30_000);
      await Bun.sleep(i * 12);
      const r = i % 2 ? await rig.call('DELETE', `/${a.id}`) : await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
      return { ...a, i, ended: r.status < 300, said: !!r.body.release_cmd_may_have_run };
    }));
    for (const a of all) await rig.settled(a.id, 30_000);
    const ran = (i: number) => rig.ran.filter((r) => r.cmd[1] === String(i)).length;
    expect(all.filter((a) => a.ended && !a.said && ran(a.i) > 0)).toEqual([]);
    expect(all.filter((a) => ran(a.i) > 1)).toEqual([]);
    for (const a of all) await remove(a.id);
  });
});

// ── going back to code that was released before ───────────────────────────

describe('restoring a release', () => {
  const loseVm = (d: any) => pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${d.sandbox_id}`;
  const loseImage = (d: any) => pg`UPDATE templates SET state = 'failed' WHERE id = ${d.template_id}`;
  const deploysOf = async (appId: string) => (await pg`SELECT count(*)::int AS n FROM app_deployments WHERE app_id = ${appId}`)[0]!.n as number;

  dbTest('the monitor boots a lost VM again from its own image, without the command, whatever was deployed since', async () => {
    const { monitorPass } = await import('./monitor');
    const a = await rig.createWithCmd('web:rc-good', 'rc-p0', MIGRATE);
    const good = await rig.ended(a.d);
    // It would fail now: a recovery must not depend on it.
    rig.releaseCmds.set('*', { exit: 1 });
    expect((await rig.ended(await rig.deploy(a.id, 'web:rc-broken'))).status).toBe('failed');
    await rig.settled(a.id);
    await loseVm(good);
    await monitorPass();
    await rig.until('the recovery', async () => (await rig.app(a.id)).current_seq === 3);
    const back = await rig.ended((await rig.app(a.id)).current_deployment_id);
    expect([back.status, back.source.image, back.template_id, step(back, 'build'), step(back, 'release'), rig.ran.length])
      .toEqual(['live', good.source.image, good.template_id, 'skipped', 'skipped', 2]);
    expect([back.restore_of, back.rollback_of]).toEqual([good.id, null]);
    await remove(a.id);
  });

  // A tag or a branch can have moved: built again it can be code the command never ran for.
  dbTest('with neither its VM nor its image left, a release with a command is not built again: recovery and start say to deploy', async () => {
    const { monitorPass } = await import('./monitor');
    const a = await rig.createWithCmd('web:rc-moved', 'rc-moved', MIGRATE);
    const live = await rig.ended(a.d);
    await rig.settled(a.id);
    await loseVm(live); await loseImage(live);
    rig.built.clear();
    await monitorPass();
    const seen = (await pg`SELECT detail, health FROM app_runtime WHERE app_id = ${a.id}`)[0]!;
    expect(seen.health).toBe('unhealthy');
    expect(seen.detail).toContain('Deploy the app again');
    await rig.call('POST', `/${a.id}/stop`);
    const { stopped_at } = await rig.app(a.id);
    const go = await rig.call('POST', `/${a.id}/start`);
    expect([go.status, go.body.code]).toEqual([409, 'restore_refused']);
    expect(go.body.error).toContain('Deploy the app again');
    // As stopped as it was.
    expect(await rig.app(a.id)).toMatchObject({ stopped_at, state: 'stopped' });
    expect([await deploysOf(a.id), rig.built.size, rig.ran.length]).toEqual([1, 0, 1]);

    // Which is what helps: it builds, and runs the command.
    const next = await rig.ended(await rig.deploy(a.id, 'web:rc-moved'));
    expect([next.status, step(next, 'build'), step(next, 'release'), rig.ran.length]).toEqual(['live', 'done', 'done', 2]);
    await remove(a.id);
  });

  dbTest('nor by a rollback: what serves, and what the app is set to, stay as they are', async () => {
    const a = await rig.createWithCmd('web:rc-old', 'rc-roll', MIGRATE);
    const v1 = await rig.ended(a.d);
    const v2 = await rig.ended(await rig.deploy(a.id, 'web:rc-new'));
    await rig.settled(a.id);
    await loseImage(v1);
    rig.built.clear();
    const was = await rig.app(a.id);
    const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
    expect([back.status, back.body.code]).toEqual([409, 'restore_refused']);
    expect(back.body.error).toContain('Deploy the app again');
    expect(await rig.app(a.id)).toEqual(was);

    // Each waits for the app holding a connection: the one that has it may not need another to look.
    const many = await Promise.all(Array.from({ length: 24 }, () => rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })));
    expect(new Set(many.map((r) => r.body.code))).toEqual(new Set(['restore_refused']));
    expect(await rig.app(a.id)).toEqual(was);

    // The image goes after the rollback was accepted: the worker refuses in its turn.
    await pg`UPDATE templates SET state = 'ready' WHERE id = ${v1.template_id}`;
    TUNING.perProcess = 0;
    const id = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id;
    await loseImage(v1);
    TUNING.perProcess = 4; worker.kickApps();
    const d = await rig.ended(id);
    expect([d.status, d.error.code, d.sandbox_id]).toEqual(['failed', 'release_failed', null]);
    expect(d.error.message).toContain('neither its VM nor its image is left');
    expect([rig.built.size, rig.ran.length]).toEqual([0, 2]);
    expect((await rig.app(a.id)).current_sandbox_id).toBe(v2.sandbox_id);
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${v2.sandbox_id}` });
    await remove(a.id);
  });

  dbTest('a rollback to a VM that still runs needs no image', async () => {
    TUNING.drainMs = 20_000;
    const a = await rig.createWithCmd('web:rc-warm', 'rc-warm', MIGRATE);
    const v1 = await rig.ended(a.d);
    await rig.ended(await rig.deploy(a.id, 'web:rc-warm2'));
    await loseImage(v1);
    const d = await rig.ended((await rig.call('POST', `/${a.id}/rollback`)).body.deployment.id);
    expect([d.status, d.sandbox_id, rig.ran.length]).toEqual(['live', v1.sandbox_id, 2]);
    TUNING.drainMs = TUNED.drainMs;
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id, 30_000);
  });

  dbTest('a rollback after the drain boots the old release without running the command, one from before configs too', async () => {
    const a = await rig.createWithCmd('web:rc-1', 'rc-back', MIGRATE);
    const v1 = await rig.ended(a.d);
    await rig.ended(await rig.deploy(a.id, 'web:rc-2'));
    await rig.settled(a.id);
    expect(rig.ran).toHaveLength(2);
    rig.releaseCmds.set('*', { exit: 1 });

    // The command the app is left with is the restored release's, not the last one set.
    await pg`UPDATE apps SET release_cmd = '["other"]' WHERE id = ${a.id}`;
    const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`)).body.deployment.id);
    expect((await rig.app(a.id)).release_cmd).toEqual(MIGRATE);
    expect([back.status, back.template_id, step(back, 'release'), step(back, 'boot')]).toEqual(['live', v1.template_id, 'skipped', 'done']);
    expect(back.sandbox_id).not.toBe(v1.sandbox_id);
    await rig.settled(a.id);

    // A release recorded before releases kept their config had no command, whatever the app has now.
    rig.releaseCmds.clear();
    await rig.ended(await rig.deploy(a.id, 'web:rc-3'));
    await rig.settled(a.id);
    rig.ran = [];
    await pg`UPDATE app_deployments SET config = NULL WHERE id = ${v1.id}`;
    await pg`UPDATE apps SET release_cmd = ${pg.json(MIGRATE)} WHERE id = ${a.id}`;
    const old = await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_deployment_id: v1.id })).body.deployment.id);
    expect([old.status, step(old, 'release')]).toEqual(['live', 'skipped']);
    expect(rig.ran).toEqual([]);
    const { releaseConfig, configOf } = await import('./deploys');
    const app = { port: 1, healthPath: '/', healthAllowAuth: false, cpu: null, ramMb: null, diskGb: null, region: null, releaseCmd: MIGRATE } as any;
    expect(configOf(app).release_cmd).toEqual(MIGRATE);
    expect(releaseConfig({ config: null } as any, app)).not.toHaveProperty('release_cmd');
    await remove(a.id);
  });

  dbTest('a release that recorded no command had none: going back to it never takes the one the app has now', async () => {
    const a = await rig.create('web:rc-none', 'rc-none');
    const v1 = await rig.ended(a.d);
    expect(v1.config).not.toHaveProperty('release_cmd');
    await pg`UPDATE apps SET release_cmd = ${pg.json(MIGRATE)} WHERE id = ${a.id}`;
    await rig.ended(await rig.deploy(a.id, 'web:rc-some'));
    await rig.settled(a.id);
    expect(rig.ran).toHaveLength(1);

    const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`)).body.deployment.id);
    expect([back.status, step(back, 'release'), 'release_cmd' in back.config]).toEqual(['live', 'skipped', false]);
    expect((await rig.app(a.id)).release_cmd).toBeNull();
    // Nor does a deploy made after it, which restores nothing.
    const next = await rig.ended(await rig.deploy(a.id, 'web:rc-next'));
    expect([next.status, step(next, 'release'), next.restore_of]).toEqual(['live', 'skipped', null]);
    expect(rig.ran).toHaveLength(1);
    await remove(a.id);
  });
});

// ── a control plane that dies ─────────────────────────────────────────────

describe('a control plane of its own', () => {
  const ranFile = () => join(dir, 'ran');
  let dir = '';
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'release-ran-')); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  /** Runs that were recorded outside the control plane that made them. */
  const runs = () => readFileSync(ranFile(), 'utf8').split('\n').filter(Boolean).length;
  const spawn = (point?: string, env: Record<string, string> = {}) => Bun.spawn(['bun', 'src/apps/worker.fixture.ts', ...(point ? [point] : [])], {
    cwd: `${import.meta.dir}/../..`, env: { ...process.env, APPS_FIXTURE_RAN: ranFile(), ...env }, stdout: 'pipe', stderr: 'ignore',
  });
  async function paused(p: ReturnType<typeof spawn>): Promise<void> {
    const reader = (p.stdout as ReadableStream<Uint8Array>).getReader();
    for (let out = ''; !out.includes('PAUSED');) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`the worker ended before it paused: ${out}`);
      out += new TextDecoder().decode(value);
    }
    reader.releaseLock();
  }
  /** One control plane dies at `point`; the release as another one then leaves it. */
  async function killedAt(point: string, check: (a: { id: string; d: string }, d: any) => Promise<void>, meanwhile?: (a: { id: string; d: string }) => Promise<unknown>): Promise<void> {
    TUNING.perProcess = 0; // this process queues; only the children deploy
    writeFileSync(ranFile(), '');
    const first = spawn(point);
    let second: ReturnType<typeof spawn> | undefined;
    try {
      const a = await rig.createWithCmd(`web:${point.replace(':', '-')}`, 'killed', MIGRATE);
      await paused(first);
      first.kill('SIGKILL');
      await first.exited;
      await meanwhile?.(a);
      second = spawn();
      await check(a, await rig.ended(a.d, 30_000));
      await rig.settled(a.id, 30_000);
      // One release VM, though two control planes asked for it, and it is gone.
      expect(await releaseVmsGone(a.id)).toEqual([true]);
      expect((await rig.release(a.d)).release_sandbox_id).toBeNull();
      await remove(a.id);
    } finally { first.kill('SIGKILL'); second?.kill('SIGKILL'); }
  }

  // Nothing the dead one knew is needed to find its VM: not even the create's key, which is kept for a day.
  const ownedAlready = async (a: { d: string }) => {
    const [made] = await pg`SELECT id FROM sandboxes WHERE org_id = ${rig.org} AND metadata ? 'app_release_cmd' AND deleted_at IS NULL`;
    expect((await rig.release(a.d)).release_sandbox_id).toBe(made!.id);
    await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${rig.org}`;
  };
  dbTest('right after its VM was made: the release has the VM already, and another finishes with it', () =>
    killedAt('release:created', async (_a, d) => {
      expect([d.error, d.status, runs()]).toEqual([null, 'live', 1]);
      expect(statuses(d).map((s: any) => s[1])).toEqual(['done', 'done', 'done', 'done', 'done']);
    }, ownedAlready));
  dbTest('right after its VM was made, and its release cancelled: another deletes the VM, and nothing runs', () =>
    killedAt('release:created', async (_a, d) => { expect([d.status, runs()]).toEqual(['cancelled', 0]); },
      async (a) => { await ownedAlready(a); expect((await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`)).status).toBe(202); }));

  // Its VM does not have the command. That it never came there is likely, and not certain: it is not run (again).
  dbTest('after the run was taken, before the command was sent: it is not run, and the release fails and says to look at the database', () =>
    killedAt('release:taken', async (a, d) => {
      expect(d.error).toMatchObject({ code: 'release_failed', step: 'release' });
      expect(d.error.message).toBe('whether the release command finished is not known: its VM does not say that it has it');
      expect(d.error.hint).toBe('It may have run. Look at what it changes, such as your database, before you deploy again: that runs it again.');
      expect((await rig.call('GET', `/${a.id}/deployments/${a.d}`)).body.release_cmd_may_have_run).toBe(true);
      expect(await logOf(a.id, a.d)).toContain('[release] outcome unknown');
      expect(runs()).toBe(0);
    }));

  dbTest('after the command was started, before its name was written down: another finds it in its VM, waits for it and goes live', () =>
    killedAt('release:ran', async (a, d) => {
      expect([d.error, d.status, runs()]).toEqual([null, 'live', 1]);
      expect(await logOf(a.id, a.d)).toContain('found by its name, ended meanwhile\n[release] exited 0');
    }));

  dbTest('while its command runs: another waits for the same run, and the release goes live', () =>
    killedAt('release:named', async (a, d) => {
      expect([d.error, d.status, runs()]).toEqual([null, 'live', 1]);
      expect(await logOf(a.id, a.d)).toContain('p_fixture ended meanwhile\n[release] exited 0');
    }));

  dbTest('after the run was taken, and the VM is gone before another looks: how it ended is still not known, not that it never started', () =>
    killedAt('release:ran', async (_a, d) => {
      expect([d.error.code, d.error.message, runs()]).toEqual(['release_failed', 'whether the release command finished is not known: its VM does not say that it has it', 1]);
    }, (a) => pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now(), host_id = NULL WHERE id = (SELECT release_sandbox_id FROM app_deployments WHERE id = ${a.d})`));

  dbTest('with a region\'s own grants, where the global tables are copies it may only read, a deploy runs its command and goes live', async () => {
    const role = `rc_region_${process.pid}`;
    const regional = new URL(dbUrl);
    regional.username = role; regional.password = 'regional';
    await pg.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'regional'; GRANT USAGE ON SCHEMA public TO ${role};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}; GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    const grants = Bun.spawnSync([process.execPath, 'scripts/regional-grants.ts', 'revoke', role], { cwd: `${import.meta.dir}/../..` });
    expect(grants.exitCode).toBe(0);
    await pg.unsafe(grants.stdout.toString());
    TUNING.perProcess = 0;
    writeFileSync(ranFile(), '');
    let child: ReturnType<typeof spawn> | undefined;
    const as = (await import('postgres')).default(regional.toString(), { max: 1 });
    try {
      // The grants are the real ones: even a row lock of a global table is refused.
      expect(await as`SELECT 1 FROM apps FOR SHARE`.then(() => 'locked', (e) => e.message)).toBe('permission denied for table apps');
      child = spawn(undefined, { DATABASE_URL: regional.toString(), PT_DATABASE_URL_GLOBAL: dbUrl });
      const a = await rig.createWithCmd('web:rc-region', 'rc-region', MIGRATE);
      const d = await rig.ended(a.d, 30_000);
      expect([d.error, d.status, step(d, 'release'), runs()]).toEqual([null, 'live', 'done', 1]);
      await remove(a.id);
    } finally {
      child?.kill('SIGKILL'); await child?.exited;
      await as.end();
      await pg.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });

  dbTest('a worker whose lease went to another before it ran the command does not run it', async () => {
    let first = '';
    at('release:ready', async (d) => {
      first = d.leaseOwner;
      // As if this process had stalled past its lease and another had claimed the row.
      await pg`UPDATE app_deployments SET lease_owner = 'another', lease_expires_at = now() + interval '1 second' WHERE id = ${d.id}`;
    });
    const a = await rig.createWithCmd('web:rc-lease', 'rc-lease', MIGRATE);
    const d = await rig.ended(a.d);
    expect(first).not.toBe('');
    // The one that holds it next runs it, once.
    expect([d.status, rig.ran.length]).toEqual(['live', 1]);
    await remove(a.id);
  });
});
