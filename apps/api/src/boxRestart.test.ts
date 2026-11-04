// The decisions of a box restart and the auto-heal (boxRestart.ts), as pure
// functions: when a silent guest is healed, what a restart does next, and what
// it says happened to the data.
import { describe, expect, test } from 'bun:test';
import { dataStatement, healDecision, isFreezeTrouble, publicRestartFields, recordTime, restartStep, type HealInput, type RestartRecord } from './boxRestart';

const NOW = Date.parse('2026-11-04T04:00:00Z');
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

const hung = (silentS: number, over: Partial<HealInput> = {}): HealInput => ({
  state: 'running',
  experience: 'box',
  rootVolume: true,
  startedAt: new Date(NOW - 3600_000),
  agent: { ready: false, at: ago(20), misses: Math.max(2, Math.round(silentS / 30)), unreadySince: ago(silentS) },
  restart: null,
  heals: [],
  mountErrors: [],
  busy: false,
  ...over,
});

describe('healDecision', () => {
  test('a PTXP box whose guest has been silent past the threshold while its host reports is healed', () => {
    const d = healDecision(hung(301), NOW);
    expect(d).toEqual({ heal: true, hungSince: ago(301), storm: false });
  });

  test('before the threshold it waits, and says how long', () => {
    const d = healDecision(hung(120), NOW);
    expect(d).toEqual({ heal: false, why: 'waiting', inS: 180 });
  });

  test('a write storm drains by itself (11-04: 9 min): the heal waits 15 min then', () => {
    const storm = { mountErrors: ["guest_writing_hard: the guest's own sync timed out (it writes faster than its device takes it)"] };
    expect(healDecision(hung(600, storm), NOW)).toMatchObject({ heal: false, why: 'waiting' });
    expect(healDecision(hung(901, storm), NOW)).toMatchObject({ heal: true, storm: true });
  });

  test("a hung guest's failed freezes are not a storm: it heals at 5 min (prod e2e 11-04: 1025 s before)", () => {
    const frozen = { mountErrors: ['the guest could not be frozen: an earlier thaw never answered', 'freeze: read unix vsock.sock: i/o timeout'] };
    expect(healDecision(hung(301, frozen), NOW)).toMatchObject({ heal: true, storm: false });
  });

  test('an answering guest, a single miss, or a host that stopped reporting is never healed', () => {
    expect(healDecision(hung(600, { agent: { ready: true, at: ago(10), misses: 0 } }), NOW)).toMatchObject({ why: 'answering' });
    expect(healDecision(hung(600, { agent: { ready: false, at: ago(10), misses: 1 } }), NOW)).toMatchObject({ why: 'answering' });
    // The host went quiet: its heartbeat (and so the guest's sample) is stale — a host problem.
    expect(healDecision(hung(600, { agent: { ready: false, at: ago(400), misses: 20, unreadySince: ago(1000) } }), NOW)).toMatchObject({ why: 'host_silent' });
  });

  test('only PTXP boxes on a root volume, running, out of boot, with nothing else in flight', () => {
    expect(healDecision(hung(600, { experience: null }), NOW)).toMatchObject({ why: 'not_eligible' });
    expect(healDecision(hung(600, { rootVolume: false }), NOW)).toMatchObject({ why: 'not_eligible' });
    expect(healDecision(hung(600, { state: 'stopping' }), NOW)).toMatchObject({ why: 'not_eligible' });
    expect(healDecision(hung(600, { startedAt: new Date(NOW - 60_000) }), NOW)).toMatchObject({ why: 'booting' });
    expect(healDecision(hung(600, { busy: true }), NOW)).toMatchObject({ why: 'busy' });
    const going: RestartRecord = { id: 'rst_1', reason: 'user', phase: 'stopping', requested_at: ago(30), move: false, hung: true, hung_since: null, host_from: 'h1', attempts: 0 };
    expect(healDecision(hung(600, { restart: going }), NOW)).toMatchObject({ why: 'restarting' });
  });

  test('bounded: one heal per 30 min, three per day, then never (no flapping)', () => {
    expect(healDecision(hung(600, { heals: [ago(20 * 60)] }), NOW)).toMatchObject({ why: 'budget' });
    expect(healDecision(hung(600, { heals: [ago(40 * 60)] }), NOW)).toMatchObject({ heal: true });
    expect(healDecision(hung(600, { heals: [ago(3600), ago(7200), ago(10800)] }), NOW)).toMatchObject({ why: 'budget' });
    // A day later the budget is back.
    expect(healDecision(hung(600, { heals: [ago(25 * 3600), ago(26 * 3600), ago(27 * 3600)] }), NOW)).toMatchObject({ heal: true });
  });

  test('without unreadySince (a CP before the field) the silence is read from the miss count', () => {
    const d = healDecision(hung(0, { agent: { ready: false, at: ago(10), misses: 12 } }), NOW);
    expect(d).toMatchObject({ heal: true, hungSince: new Date(NOW - 10_000 - 12 * 30_000).toISOString() });
  });
});

describe('isFreezeTrouble', () => {
  test('names a write storm (the guest writes faster than its device), not a hung guest\'s failed freezes or storage errors', () => {
    // A hung agent or kernel fails every freeze and thaw: that is the 5 min heal, not the storm wait.
    expect(isFreezeTrouble('the guest could not be frozen: vsock i/o timeout')).toBe(false);
    expect(isFreezeTrouble('an earlier thaw of this volume may still be queued in the guest')).toBe(false);
    expect(isFreezeTrouble("guest_writing_hard: the guest's own sync timed out (it writes faster than its device takes it)")).toBe(true);
    expect(isFreezeTrouble('guest still writing hard (sync timed out after 30s); committed 12 s late')).toBe(true);
    expect(isFreezeTrouble('S3 PUT failed: 503 slow down')).toBe(false);
    expect(isFreezeTrouble(null)).toBe(false);
  });
});

const rec = (over: Partial<RestartRecord> = {}): RestartRecord => ({
  id: 'rst_1', reason: 'user', phase: 'stopping', requested_at: ago(30), move: false, hung: true, hung_since: ago(600), host_from: 'h1', attempts: 0, ...over,
});

describe('restartStep', () => {
  test('stopping: waits for the stop, then starts', () => {
    expect(restartStep(rec(), 'stopping', NOW)).toEqual({ do: 'wait' });
    expect(restartStep(rec(), 'stopped', NOW)).toEqual({ do: 'start' });
    // The heartbeat reaped it meanwhile: started all the same.
    expect(restartStep(rec(), 'failed-start', NOW)).toEqual({ do: 'start' });
  });

  test('a stop the host refused is asked once more, then the restart fails', () => {
    expect(restartStep(rec(), 'running', NOW)).toEqual({ do: 'restop' });
    expect(restartStep(rec({ attempts: 1 }), 'running', NOW)).toMatchObject({ do: 'fail' });
  });

  test('starting: waits through the boot, is done when running, retries a start that did not take', () => {
    const s = rec({ phase: 'starting', attempts: 1 });
    expect(restartStep(s, 'provisioning', NOW)).toEqual({ do: 'wait' });
    expect(restartStep(s, 'running', NOW)).toEqual({ do: 'done' });
    // The start was refused while the disk still saved: asked again next tick.
    expect(restartStep(s, 'stopped', NOW)).toEqual({ do: 'start' });
    expect(restartStep(rec({ phase: 'starting', attempts: 6 }), 'stopped', NOW)).toMatchObject({ do: 'fail' });
  });

  test('a restart past its deadline, or of a deleted machine, fails', () => {
    expect(restartStep(rec({ requested_at: ago(3600) }), 'stopping', NOW)).toMatchObject({ do: 'fail' });
    expect(restartStep(rec(), 'deleted', NOW)).toMatchObject({ do: 'fail' });
  });

  test('a hung guest whose stop has not finished after STOP_FENCE_S is fenced, never waited on for the whole deadline', () => {
    const r = rec({ hung: true, requested_at: ago(181) });
    expect(restartStep(r, 'stopping', NOW)).toMatchObject({ do: 'fence' });
    // Before the fence time: still the host's stop.
    expect(restartStep(rec({ hung: true, requested_at: ago(60) }), 'stopping', NOW)).toEqual({ do: 'wait' });
    // An answering guest's stop is the host's to finish: no fence.
    expect(restartStep(rec({ hung: false, requested_at: ago(181) }), 'stopping', NOW)).toEqual({ do: 'wait' });
  });

  test('a host that stopped reporting is fenced even for an answering guest', () => {
    expect(restartStep(rec({ hung: false, requested_at: ago(181) }), 'stopping', NOW, { down: true }))
      .toMatchObject({ do: 'fence', why: 'its host stopped reporting' });
    // Already stopped: started, whatever the host does.
    expect(restartStep(rec({ requested_at: ago(181) }), 'stopped', NOW, { down: true })).toEqual({ do: 'start' });
  });

  test('a finished restart does nothing', () => {
    expect(restartStep(rec({ phase: 'done' }), 'running', NOW)).toEqual({ do: 'wait' });
    expect(restartStep(rec({ phase: 'failed' }), 'stopped', NOW)).toEqual({ do: 'wait' });
  });
});

describe('dataStatement', () => {
  test('a hung guest: crash-consistent, says since when it stopped answering', () => {
    const d = dataStatement({ hung: true, hung_since: '2026-11-04T03:49:10Z' }, [{ error: null, lastCommitAt: ago(5) }]);
    expect(d.data).toBe('crash_consistent');
    expect(d.note).toBe('everything written to disk is kept; running programs, and writes still in its memory (it stopped answering at 03:49 UTC), are gone');
  });

  test('an answering guest: nothing on disk lost', () => {
    expect(dataStatement({ hung: false, hung_since: null }, [{ error: null, lastCommitAt: ago(5) }])).toEqual({ data: 'saved', saved_at: null, note: 'nothing on disk was lost; running programs were restarted' });
  });

  test('a mount whose unsaved writes were lost says so, with the last save kept', () => {
    const d = dataStatement({ hung: true, hung_since: null }, [
      { error: null, lastCommitAt: ago(5) },
      { error: 'lost: the host no longer holds them; changes not saved by then are gone', lastCommitAt: '2026-11-04T03:48:30Z' },
    ]);
    expect(d).toEqual({ data: 'lost', saved_at: '2026-11-04T03:48:30.000Z', note: 'changes after 03:48:30 UTC could not be saved; the disk is as it was then' });
  });
});

describe('recordTime', () => {
  test('ISO and the Postgres text form read the same; an unreadable time is long past, so the restart fails within its bound', () => {
    expect(recordTime('2026-11-04T17:32:00.920Z')).toBe(Date.parse('2026-11-04T17:32:00.920Z'));
    expect(recordTime('2026-11-04 17:32:00.920538+00')).toBe(Date.parse('2026-11-04T17:32:00.920538+00:00'));
    expect(recordTime('garbage')).toBe(0);
    expect(restartStep(rec({ requested_at: 'garbage' }), 'stopping', NOW)).toMatchObject({ do: 'fail' });
  });
});

describe('dataStatement after a fence or a lost host', () => {
  test('a loss recorded on the record (the mount error is gone after the repoint) is reported with its last save', () => {
    const d = dataStatement({ hung: true, hung_since: null, losses: [{ mount_path: '/', saved_at: '2026-11-04T03:47:00.000Z' }, { mount_path: '/work', saved_at: '2026-11-04T03:47:40.000Z' }] },
      [{ error: null, lastCommitAt: ago(1) }]);
    expect(d).toMatchObject({ data: 'lost', saved_at: '2026-11-04T03:47:00.000Z' });
  });

  test("the host's own word that its stop was crash-consistent is the statement, even when the CP thought the guest answered", () => {
    expect(dataStatement({ hung: false, hung_since: null, host_saved: 'crash_consistent' }, []).data).toBe('crash_consistent');
  });
});

describe('publicRestartFields', () => {
  test('a running PTXP box whose guest is silent shows since when and when it heals', () => {
    const f = publicRestartFields({ state: 'running', metadata: { 'pt.experience': 'box', agent: { ready: false, misses: 4, at: ago(10), unreadySince: ago(120) } } });
    expect(f.agent_unready_since).toBe(ago(120));
    expect(f.heal_after_s).toBe(300);
    expect(f.heal_after_storm_s).toBe(900);
    expect(f.restart).toBeNull();
  });

  test('an answering box, or a stopped one, shows nothing', () => {
    expect(publicRestartFields({ state: 'running', metadata: { agent: { ready: true, misses: 0 } } }).agent_unready_since).toBeNull();
    expect(publicRestartFields({ state: 'stopped', metadata: { agent: { ready: false, misses: 9 } } }).agent_unready_since).toBeNull();
    expect(publicRestartFields({ state: 'running', metadata: { agent: { ready: false, misses: 9 } } }).heal_after_s).toBeNull();
  });
});
